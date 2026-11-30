import { spawn as cpSpawn } from 'child_process'
import fs from 'fs'
import path from 'path'
import { segmentFileName } from './decryptor'
import { ffmpegChildEnv, ffmpegPath } from './ffmpeg'
import type { SegmentTiming } from '../api/cctv'

function localHlsPeriods(workDir: string, timeline: SegmentTiming[]): string {
  // Let the HLS demuxer follow timestamps across neighbouring TS files.
  // Only a declared clock reset starts a new concat input; treating every
  // file as an independent input can add an audio-frame gap at every join.
  const periods: string[] = []
  let start = 0
  for (let end = 1; end <= timeline.length; end++) {
    if (end < timeline.length && !timeline[end].discontinuity) continue
    const name = `period-${start}.m3u8`
    const entries = timeline.slice(start, end)
    const target = entries.reduce((max, e) => Math.max(max, Math.ceil(e.duration)), 1)
    const lines = ['#EXTM3U', '#EXT-X-VERSION:3', `#EXT-X-TARGETDURATION:${target}`]
    entries.forEach((e, i) => {
      const name = segmentFileName(start + i)
      const stat = fs.statSync(path.join(workDir, name))
      if (!stat.isFile() || !stat.size) throw new Error(`Empty or invalid local segment: ${name}`)
      lines.push(`#EXTINF:${e.duration},`, name)
    })
    fs.writeFileSync(path.join(workDir, name), [...lines, '#EXT-X-ENDLIST', ''].join('\n'))
    periods.push(`file '${name}'`, `duration ${entries.reduce((sum, e) => sum + e.duration, 0)}`)
    start = end
  }
  if (periods.length === 2) return path.join(workDir, 'period-0.m3u8')
  const filename = path.join(workDir, 'periods.ffconcat')
  fs.writeFileSync(filename, periods.join('\n'))
  return filename
}

function inputArgs(listPath: string): string[] {
  const input = listPath.endsWith('.m3u8')
    ? ['-protocol_whitelist', 'file', '-f', 'hls', '-i', listPath]
    : ['-f', 'concat', '-safe', '0', '-i', listPath]
  // MP4 edit lists account for B-frame preroll and AAC encoder delay. Shifting
  // all timestamps positive would expose encoder padding ahead of the video.
  const legacyConcat = path.extname(listPath) === '.txt'
  return [...input, '-avoid_negative_ts', legacyConcat ? 'make_zero' : 'disabled']
}

export type SpawnFn = (bin: string, args: string[], signal?: AbortSignal) => Promise<{ exitCode: number; stderr: string }>

function defaultSpawn(bin: string, args: string[], signal?: AbortSignal): Promise<{ exitCode: number; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = cpSpawn(bin, args, {
      env: ffmpegChildEnv(bin),
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: false
    })
    let stderr = ''
    child.stderr?.on('data', (d: Buffer) => {
      stderr += d.toString()
    })
    const onAbort = () => child.kill()
    if (signal?.aborted) onAbort()
    else signal?.addEventListener('abort', onAbort, { once: true })
    child.once('close', (code, terminationSignal) => {
      signal?.removeEventListener('abort', onAbort)
      if (terminationSignal) {
        reject(new Error(`ffmpeg terminated by ${terminationSignal}: ${stderr.slice(-500)}`))
        return
      }
      resolve({ exitCode: code ?? 1, stderr })
    })
    child.once('error', reject)
  })
}

export class Finalizer {
  constructor(
    private readonly spawn: SpawnFn = defaultSpawn,
    private readonly ffmpeg: string = ffmpegPath(),
    private readonly maxDuplicateSuffix = 999
  ) {}

  writeConcatList(workDir: string, segmentCount: number, timeline?: SegmentTiming[]): string {
    if (timeline?.length === segmentCount && segmentCount > 0) {
      const fd = fs.openSync(path.join(workDir, segmentFileName(0)), 'r')
      try {
        const prefix = Buffer.alloc(377)
        if (fs.readSync(fd, prefix) === prefix.length && prefix[0] === 0x47 && prefix[188] === 0x47 && prefix[376] === 0x47) {
          return localHlsPeriods(workDir, timeline)
        }
      } finally { fs.closeSync(fd) }
    }
    const listPath = path.join(workDir, 'concat.txt')
    const lines: string[] = []
    for (let i = 0; i < segmentCount; i++) {
      // FFmpeg resolves relative names against the list itself. Keeping the
      // user's directory out of the list also preserves quotes in folder names.
      lines.push(`file '${segmentFileName(i)}'`)
    }
    fs.writeFileSync(listPath, lines.join('\n'), 'utf-8')
    return listPath
  }

  /**
   * Merge decrypted segments into the final file.
   * TS inputs use one local HLS playlist per continuous source clock.
   * Pass `reencode: true` to fall back to libx264 for the rare clip that still
   * misbehaves on copy.
   */
  async merge(listPath: string, outputPath: string, reencode = false, signal?: AbortSignal): Promise<string> {
    return reencode
      ? this.mergeReencode(listPath, outputPath, signal)
      : this.mergeCopy(listPath, outputPath, signal)
  }

  async mergeCopy(listPath: string, outputPath: string, signal?: AbortSignal): Promise<string> {
    const finalPath = this.uniquePath(outputPath)
    return this.runMerge(finalPath, [
      '-y',
      '-fflags', '+genpts',
      ...inputArgs(listPath),
      '-map', '0:v:0', '-map', '0:a?',
      '-c', 'copy',
      '-movflags', '+faststart'
    ], signal, 'ffmpeg copy')
  }

  async mergeReencode(listPath: string, outputPath: string, signal?: AbortSignal): Promise<string> {
    const finalPath = this.uniquePath(outputPath)
    return this.runMerge(finalPath, [
      '-y',
      '-fflags', '+genpts',
      ...inputArgs(listPath),
      '-map', '0:v:0', '-map', '0:a?',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23',
      '-c:a', 'aac',
      '-movflags', '+faststart',
      // A numeric source time base also works with the older macOS encoder.
      // The TS clock is 90 kHz; retain the encoder default on legacy inputs.
      ...(!listPath.endsWith('.txt') ? ['-enc_time_base:v', '1:90000'] : []),
      '-fps_mode:v', 'passthrough'
    ], signal, 'ffmpeg')
  }

  private async runMerge(finalPath: string, args: string[], signal: AbortSignal | undefined, label: string): Promise<string> {
    const ext = path.extname(finalPath)
    const base = path.basename(finalPath, ext)
    const tempPath = path.join(path.dirname(finalPath), `.${base}.${crypto.randomUUID()}.part${ext}`)
    try {
      const result = await this.spawn(this.ffmpeg, [...args, tempPath], signal)
      if (result.exitCode !== 0) {
        throw new Error(`${label} exit ${result.exitCode}: ${result.stderr.slice(-500)}`)
      }
      // The HLS demuxer can skip a file removed after preflight, yet exit 0
      // with a playable, incomplete MP4. Never publish that temporary output.
      const missing = result.stderr.match(/^\[(?:hls|in#[^\s\]]+)(?: @ [^\]\r\n]+)?\]\s+(?:Failed to open segment\b|Error when loading (?:first )?segment\b)[^\r\n]*/im)
      if (missing) throw new Error(`${label}: ${missing[0]}`)
      if (!fs.existsSync(tempPath)) throw new Error(`${label} did not create an output file`)
      fs.renameSync(tempPath, finalPath)
      return finalPath
    } finally {
      try { fs.rmSync(tempPath, { force: true }) } catch { /* best-effort */ }
    }
  }

  uniquePath(p: string): string {
    if (!fs.existsSync(p)) return p
    const dir = path.dirname(p)
    const ext = path.extname(p)
    const base = path.basename(p, ext)
    for (let i = 1; i <= this.maxDuplicateSuffix; i++) {
      const candidate = path.join(dir, `${base} (${i})${ext}`)
      if (!fs.existsSync(candidate)) return candidate
    }
    throw new Error(`too many files with the same name: ${path.basename(p)}`)
  }
}
