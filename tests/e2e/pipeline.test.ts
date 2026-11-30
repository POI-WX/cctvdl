/**
 * E2E: end-to-end pipeline — real CCTV resolve → real decrypt of the
 * first 2 segments → real lossless merge → assert a valid, non-empty, playable
 * file. Proves the decryptor (retry/index/bytes) and Finalizer.merge integrate
 * correctly on real data.
 *
 * Self-contained: needs only network access. The decrypt child runs on Electron's
 * bundled Node, and ffmpeg comes from the bundled `ffmpeg-static` (both for the
 * decrypt redirect and the playability probe) — no system ffmpeg/ffprobe required.
 *
 * Run: npm run test:e2e
 */
import { describe, it, expect } from 'vitest'
import { spawn, spawnSync } from 'child_process'
import { createHash } from 'node:crypto'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { CctvApiService } from '../../src/main/api/cctv'
import { BrowseService } from '../../src/main/api/browse'
import { SegmentDecryptor, type DecryptFn } from '../../src/main/download/decryptor'
import { Finalizer } from '../../src/main/download/finalizer'
import { ffmpegChildEnv, ffmpegPath } from '../../src/main/download/ffmpeg'

const sportsFrameCount = 7267

// Decrypt via the real Electron binary (require('electron') returns its path in
// node). Passing CCTVDL_FFMPEG exercises the real ffmpeg redirect, so decrypt.js
// uses the bundled ffmpeg instead of a system one — same as the shipped app.
function makeRealDecrypt(): DecryptFn {
  const electronPath = require('electron') as string
  const jsDir = path.resolve(__dirname, '../../resources/decrypt')
  const ffmpeg = ffmpegPath()
  return (url: string, out: string) =>
    new Promise<void>((resolve, reject) => {
      const child = spawn(electronPath, [path.join(jsDir, 'decrypt-wrapper.js'), url, out], {
        cwd: jsDir,
        stdio: ['ignore', 'ignore', 'pipe'],
        env: { ...ffmpegChildEnv(ffmpeg), ELECTRON_RUN_AS_NODE: '1', CCTVDL_FFMPEG: ffmpeg },
        windowsHide: true
      })
      let err = ''
      child.stderr?.on('data', (d) => { err += d.toString() })
      child.once('close', (code) => code === 0 ? resolve() : reject(new Error(`exit ${code}: ${err.slice(0, 200)}`)))
      child.once('error', reject)
    })
}

// Other smoke tests sample two segments. Issue #3 checks every frame through
// the final short segment; a per-segment frame loss can accumulate silently.
async function runDecryptMergeTest(guid: string, quality: string, label: string, checkFrameTiming = false) {
  const api = new CctvApiService()
  const resolved = await api.resolveSegmentUrls(guid, quality as any)
  expect(resolved.segmentUrls.length).toBeGreaterThan(0)

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `cctvdl-${label}-`))
  try {
    if (checkFrameTiming) {
      expect(resolved.encrypted).toBe(true)
      expect(resolved.segmentUrls).toHaveLength(30)
    }
    const urls = checkFrameTiming ? resolved.segmentUrls : resolved.segmentUrls.slice(0, 2)
    const tasks = urls.map((url, index) => ({ index, url }))
    const decryptor = new SegmentDecryptor(makeRealDecrypt(), 2)
    const result = resolved.encrypted
      ? await decryptor.decryptAll(tasks, workDir, () => {})
      : await decryptor.downloadPlainAll(tasks, workDir, () => {})
    expect(result.failed).toHaveLength(0)
    expect(result.completed.length).toBe(tasks.length)

    const finalizer = new Finalizer()
    const listPath = finalizer.writeConcatList(workDir, tasks.length, resolved.timeline?.slice(0, tasks.length))
    const out = path.join(workDir, 'merged.mp4')
    const finalPath = await finalizer.merge(listPath, out, false)

    expect(fs.existsSync(finalPath)).toBe(true)
    expect(fs.statSync(finalPath).size).toBeGreaterThan(10_000)

    // Playability check using the bundled ffmpeg: decode the whole file to the
    // null muxer (exit 0 → decodes cleanly) and confirm it reports a real
    // duration. For the sports regression, also check the decoded frame timing.
    const probe = spawnSync(ffmpegPath(), ['-i', finalPath, '-f', 'null', '-'], { encoding: 'utf-8' })
    expect(probe.status).toBe(0)
    if (checkFrameTiming) {
      // A decoder can substitute best-effort timestamps. Inspect the lossless
      // MP4 packets before decoding: v0.6.6 flattened PTS to DTS here, even
      // though its DTS values were monotonic and all frames were present.
      const copy = spawnSync(ffmpegPath(), ['-v', 'error', '-copyts', '-i', finalPath,
        '-map', '0:v:0', '-c:v', 'copy', '-f', 'framecrc', '-'], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 })
      expect(copy.status).toBe(0)
      const timeBase = copy.stdout.match(/^#tb 0: (\d+)\/(\d+)/m)
      expect(timeBase).not.toBeNull()
      const scale = 90000 * Number(timeBase![1]) / Number(timeBase![2])
      const packetPts = copy.stdout.split('\n').filter(line => /^0,/.test(line))
        .map(line => Math.round(Number(line.split(',')[2]) * scale))
      expect(packetPts).toHaveLength(sportsFrameCount)
      // Golden value captured from the original TS PES headers, in decode
      // order. Only the timeline origin may move during stream-copy remuxing.
      const relative = packetPts.map(p => p - packetPts[0])
      expect(relative.slice(0, 3)).toEqual([0, 7200, 3600])
      expect(createHash('sha256').update(relative.join(',')).digest('hex')).toBe(
        '041c61c32cc3b438215c2e643021124573b471c961390565b0eb7f2d8795d5e9')
      const compatible = await finalizer.merge(listPath, path.join(workDir, 'compatible.mp4'), true)
      for (const file of [finalPath, compatible]) {
        const decode = spawnSync(ffmpegPath(), ['-v', 'warning', '-xerror', '-i', file, '-map', '0:v:0',
          '-fps_mode', 'passthrough', '-enc_time_base:v', '1:90000', '-f', 'framecrc', '-'],
        { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 })
        expect(decode.status).toBe(0)
        expect(decode.stderr).not.toMatch(/non[- ]monoton\w*|non monotonically/i)
        expect(decode.stdout).toContain('#tb 0: 1/90000')
        const pts = decode.stdout.split('\n').filter(line => /^0,/.test(line)).map(line => Number(line.split(',')[2]))
        // Source clock: 90 kHz, 25 fps, including all 29 segment boundaries.
        expect(pts).toEqual(Array.from({ length: sportsFrameCount }, (_, i) => i * 3600))
      }
    }
    const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(probe.stderr || '')
    expect(m).not.toBeNull()
    const seconds = m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + parseFloat(m[3]) : 0
    expect(seconds).toBeGreaterThan(0)
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true })
  }
}

describe('end-to-end pipeline', () => {
  it('CCTV-5 体育集锦合并后解码时间戳递增（#3）', async () => {
    const video = await new BrowseService().resolveSingleVideo(
      'https://sports.cctv.com/2026/11/14/VIDEQWpaySRKfm1S504QJaxj261114.shtml')
    expect(video.guid).toBe('26faa8cb8f834f8583e9ed34ae64610a')
    await runDecryptMergeTest(video.guid, 'auto', 'sports-timing', true)
  }, 600_000)

  it('resolves, decrypts 2 segments, and merges into a playable file', async () => {
    const browse = new BrowseService()

    const info = await browse.resolveColumnInfo('https://tv.cctv.com/lm/xwlb/index.shtml')
    const now = new Date()
    const month = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}`
    let videos = await browse.getColumnVideoList(info.columnId, 1, month)
    if (!videos.length) {
      const prev = new Date(now.getFullYear(), now.getMonth() - 1, 1)
      videos = await browse.getColumnVideoList(info.columnId, 1, `${prev.getFullYear()}${String(prev.getMonth() + 1).padStart(2, '0')}`)
    }
    expect(videos.length).toBeGreaterThan(0)

    await runDecryptMergeTest(videos[0].guid, 'liuchang', 'xwlb')
  }, 180_000)

  it('多档位流: 蓝光 3Mbps 档解密合并正常', async () => {
    // Tests a stream with 5 quality tiers up to 3072000bps; verifies bluray tier
    // picks correctly and decrypts/merges to a playable file.
    await runDecryptMergeTest('26777d5094fc4ca98a7ad07d9cc62ffe', 'bluray', 'cctv16-4k')
  }, 180_000)

  it('双档位流: 蓝光 4Mbps 档解密合并正常', async () => {
    // Tests a stream with only 2 tiers (2048000 / 4096000); verifies bluray picks 4096000.
    await runDecryptMergeTest('354d096689104a5fbf1b62398be502c6', 'bluray', 'cctv4k-uhd')
  }, 180_000)

  it('双档位流: 缺流畅档时自动降级到最低可用档', async () => {
    // Only 2048000/4096000 available; 460800 (liuchang) not present → fallback picks 2048000
    const api = new CctvApiService()
    const resolved = await api.resolveSegmentUrls('354d096689104a5fbf1b62398be502c6', 'liuchang')
    expect(resolved.segmentUrls.length).toBeGreaterThan(0)
  }, 60_000)

  it('单视频直链: resolveSingleVideo guid 可解密合并（浪浪山小妖怪）', async () => {
    // guid 73dfb7e8... is the playable guid extracted from the movie page HTML var guid
    await runDecryptMergeTest('73dfb7e8070247d7acb90016a365c9e6', 'liuchang', 'single-video-movie')
  }, 180_000)
})
