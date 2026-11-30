import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { playlistTimeline } from '../../../src/main/api/cctv'
import { segmentFileName } from '../../../src/main/download/decryptor'
import { Finalizer } from '../../../src/main/download/finalizer'
import { ffmpegChildEnv, ffmpegPath } from '../../../src/main/download/ffmpeg'

describe('plain TS merge', () => {
  let dir: string
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cctvdl-timing-')) })
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

  it('rejects a missing or empty local segment before FFmpeg can skip it', () => {
    const packets = Buffer.alloc(188 * 3)
    for (const offset of [0, 188, 376]) packets[offset] = 0x47
    fs.writeFileSync(path.join(dir, segmentFileName(0)), packets)
    const timeline = Array.from({ length: 2 }, () => ({ duration: 1, discontinuity: false }))
    const prepare = () => new Finalizer().writeConcatList(dir, 2, timeline)
    expect(prepare).toThrow(/segment_00000001/)
    fs.writeFileSync(path.join(dir, segmentFileName(1)), '')
    expect(prepare).toThrow(/Empty or invalid local segment/)
  })

  it.each(['[hls @ 00000001] Failed to open segment 1 of playlist 0', '[in#0 @ 00000001] Error when loading first segment'])(
    'does not publish a partial MP4 after a successful exit with %s', async warning => {
    const finalizer = new Finalizer(async (_bin, args) => {
      fs.writeFileSync(args.at(-1)!, 'incomplete')
      return { exitCode: 0, stderr: warning }
    })
    const output = path.join(dir, 'joined.mp4')
    await expect(finalizer.merge(path.join(dir, 'period-0.m3u8'), output)).rejects.toThrow(warning)
    expect(fs.readdirSync(dir)).toEqual([])
  })

  it('allows an output filename containing the diagnostic text', async () => {
    const output = path.join(dir, 'Failed to open segment 1.mp4')
    const finalizer = new Finalizer(async (_bin, args) => {
      fs.writeFileSync(args.at(-1)!, 'complete')
      return { exitCode: 0, stderr: `Output #0, mp4, to '${output}'` }
    })
    await expect(finalizer.merge(path.join(dir, 'period-0.m3u8'), output)).resolves.toBe(output)
  })

  it.each([false, true])('preserves variable display intervals without B frames (reencode=%s)', async reencode => {
    const ff = ffmpegPath()
    const file = path.join(dir, segmentFileName(0))
    execFileSync(ff, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=64x48:rate=100',
      '-frames:v', '12', '-vf', "select='eq(mod(n,7),0)+eq(mod(n,7),3)'", '-fps_mode', 'vfr',
      '-bf', '0', '-c:v', 'libx264', '-f', 'mpegts', file])
    const finalizer = new Finalizer()
    const result = await finalizer.merge(finalizer.writeConcatList(dir, 1, [{ duration: 0.42, discontinuity: false }]),
      path.join(dir, 'variable.mp4'), reencode)
    const displayTimes = (input: string) => {
      const { stderr, status } = spawnSync(ff,
        ['-loglevel', 'info', '-i', input, '-vf', 'showinfo', '-f', 'null', '-'], { encoding: 'utf8', env: ffmpegChildEnv(ff) })
      expect(status).toBe(0)
      const times = Array.from(String(stderr).matchAll(/\bn:\s*\d+\s+pts:\s*-?\d+\s+pts_time:([-\d.]+)/g), m => Number(m[1]))
      return times.slice(1).map((t, i) => Math.round(1000 * (t - times[i])))
    }
    const expected = displayTimes(file)
    expect(new Set(expected)).toEqual(new Set([30, 40]))
    expect(displayTimes(result)).toEqual(expected)
  }, 30000)

  it.each([false, true])('retains a continuous clock and a declared reset (reencode=%s)', async reencode => {
    const ff = ffmpegPath()
    execFileSync(ff, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=64x48:rate=50',
      '-f', 'lavfi', '-i', 'sine=sample_rate=48000', '-t', '1', '-c:v', 'libx264',
      '-g', '25', '-sc_threshold', '0', '-bf', '2', '-c:a', 'aac', '-f', 'segment',
      '-segment_time', '0.5', '-segment_format', 'mpegts', path.join(dir, 'part%d.ts')])
    for (let i = 0; i < 4; i++) fs.copyFileSync(path.join(dir, `part${i % 2}.ts`), path.join(dir, segmentFileName(i)))
    const media = '#EXTINF:0.5,\na.ts\n#EXTINF:0.5,\nb.ts\n'
    const timeline = playlistTimeline(media + '#EXT-X-DISCONTINUITY\n' + media)!
    expect(timeline.map(t => t.discontinuity)).toEqual([false, false, true, false])
    const finalizer = new Finalizer()
    const result = await finalizer.merge(finalizer.writeConcatList(dir, 4, timeline), path.join(dir, 'joined.mp4'), reencode)
    // Framehash records the decoded presentation order. At a 1/50 time base
    // every frame, including both sides of all three joins, advances one tick.
    const hash = execFileSync(ff, ['-v', 'error', '-i', result, '-map', '0:v:0', '-fps_mode', 'passthrough',
      '-f', 'framehash', '-'], { encoding: 'utf8' })
    expect(hash).toContain('#tb 0: 1/50')
    const pts = hash.split('\n').filter(s => /^0,/.test(s)).map(s => Number(s.split(',')[2]))
    expect(pts).toHaveLength(100)
    expect(pts.map(p => p - pts[0])).toEqual(Array.from({ length: 100 }, (_, i) => i))
  }, 30000)
})
