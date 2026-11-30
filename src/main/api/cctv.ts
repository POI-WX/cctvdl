import crypto from 'crypto'
import { createResilientFetch, type Fetcher, uaInit } from './http'
import { logger } from '../logger'
import type { Quality } from '../../shared/types'
const API_SALT = '47899B86370B879139C08EA3B5E88267'
const API_UID = '826D8646DEBBFD97A82D23CAE45A55BE'
const API_VN = '2049'

// Bandwidth caps per quality tier (bps).
// Verified against live CCTV HLS master playlists (2026-06-21).
// Available tiers vary by channel:
//   普通节目:       460800 / 870400 / 1228800 / 2048000          (max 720p 超清)
//   CCTV-16 4K奥运: 460800 / 870400 / 1228800 / 2048000 / 3072000 (max 1080p 蓝光)
//   CCTV-4K超高清:  2048000 / 4096000 only                       (max 1080p 蓝光, 2 tiers)
//   老节目:         460800 / 870400 only                         (max 360p, 2 tiers)
// Falls back to the lowest available tier when the requested one is absent.
export const QUALITY_MAP: Record<Quality, number> = {
  auto:      Infinity,   // 自动（最高画质）
  bluray:    4_096_000,  // 蓝光 1080p（3Mbps 和 4Mbps 两档）
  chaoqing:  2_048_000,  // 超清 720p
  gaoqing:   1_228_800,  // 高清 720p
  biaoqing:    870_400,  // 标清 360p
  liuchang:    460_800,  // 流畅 270p
}

export interface HLSVariant {
  uri: string
  bandwidth: number
  averageBandwidth?: number
  resolution: { width: number; height: number }
  score: [number, number]
}

export interface ResolveResult {
  segmentUrls: string[]
  encrypted: boolean
  timeline?: SegmentTiming[]
  estimatedBandwidth?: number
  durationSeconds?: number
}

export interface SegmentTiming {
  duration: number
  discontinuity: boolean
}

export function playlistTimeline(text: string): SegmentTiming[] | undefined {
  const timeline: SegmentTiming[] = []
  let discontinuity = false
  let duration = NaN
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (line === '#EXT-X-DISCONTINUITY') discontinuity = true
    else if (line.startsWith('#EXTINF:')) duration = Number(line.slice(8).split(',')[0])
    else if (line && !line.startsWith('#')) {
      if (!Number.isFinite(duration) || duration <= 0) return undefined
      timeline.push({ duration, discontinuity })
      discontinuity = false
      duration = NaN
    }
  }
  return timeline
}

export interface CctvMediaInfo {
  hlsH5eUrl: string | null
  hlsUrl: string | null
  channel: string
  durationSeconds?: number
}

export function isCctv16Channel(channel: string): boolean {
  return /CCTV-16(?!\d)/i.test(channel)
}

export function clearHlsCandidates(hlsUrl: string, quality: Quality): string[] {
  const tiersByQuality: Record<Quality, string[]> = {
    auto: ['4000', '3000', '2000', '1200', '850', '450'],
    bluray: ['4000', '3000', '2000', '1200', '850', '450'],
    chaoqing: ['2000', '1200', '850', '450', '3000', '4000'],
    gaoqing: ['1200', '850', '450', '2000', '3000', '4000'],
    biaoqing: ['850', '450', '1200', '2000', '3000', '4000'],
    liuchang: ['450', '850', '1200', '2000', '3000', '4000']
  }
  let parsed: URL
  try { parsed = new URL(hlsUrl) } catch { return [hlsUrl] }
  if (!/\/asp\/hls\/(?:main|4000|3000|2000|1200|850|450)(?=\/)/i.test(parsed.pathname)) {
    return [hlsUrl]
  }
  return tiersByQuality[quality].map(tier => {
    const candidate = new URL(parsed.href)
    candidate.pathname = candidate.pathname
      .replace(/\/asp\/hls\/(?:main|4000|3000|2000|1200|850|450)(?=\/)/i, `/asp/hls/${tier}`)
      .replace(/\/(?:main|4000|3000|2000|1200|850|450)\.m3u8$/i, `/${tier}.m3u8`)
    return candidate.href
  })
}

export function computeSignature(tsp: string): string {
  return crypto
    .createHash('md5')
    .update(tsp + API_VN + API_SALT + API_UID)
    .digest('hex')
}

export class CCTVHLSBestParser {
  private static KV = /([A-Z0-9-]+)=(".*?"|[^,]*)/g

  static best(masterText: string, baseUrl: string, maxBandwidth = Infinity): HLSVariant {
    const lines = masterText.split('\n').map((l) => l.trim()).filter(Boolean)
    const variants: HLSVariant[] = []
    let idx = 0
    while (idx < lines.length) {
      const line = lines[idx]
      if (!line.startsWith('#EXT-X-STREAM-INF:')) {
        idx++
        continue
      }
      const attrStr = line.split(':', 2)[1]
      const attrs: Record<string, string> = {}
      let m: RegExpExecArray | null
      const re = new RegExp(CCTVHLSBestParser.KV.source, 'g')
      while ((m = re.exec(attrStr))) {
        let val = m[2]
        if (val.startsWith('"') && val.endsWith('"')) val = val.slice(1, -1)
        attrs[m[1]] = val.trim()
      }
      let uriIdx = idx + 1
      while (uriIdx < lines.length && (lines[uriIdx].startsWith('#') || !lines[uriIdx])) uriIdx++
      if (uriIdx >= lines.length) break
      const uri = new URL(lines[uriIdx], baseUrl).href
      const bandwidth = parseInt(attrs['BANDWIDTH'] || '0', 10) || 0
      const averageBandwidth = parseInt(attrs['AVERAGE-BANDWIDTH'] || '0', 10) || 0
      const res = attrs['RESOLUTION'] || ''
      let width = 0, height = 0
      if (res.includes('x')) {
        const parts = res.toLowerCase().split('x')
        width = parseInt(parts[0], 10) || 0
        height = parseInt(parts[1], 10) || 0
      }
      // Collect ALL variants regardless of bandwidth cap; filtering happens below
      variants.push({
        uri, bandwidth,
        ...(averageBandwidth > 0 ? { averageBandwidth } : {}),
        resolution: { width, height }, score: [width * height, bandwidth]
      })
      idx = uriIdx + 1
    }
    if (!variants.length) throw new Error('No HLS variants found')
    // Filter to requested quality tier. If nothing qualifies (e.g. CCTV-4K超高清 only has
    // 2/4Mbps tiers but user requested 高清/标清/流畅), fall back to the lowest available
    // tier rather than failing with an error.
    const eligible = variants.filter(v => v.bandwidth <= maxBandwidth)
    if (eligible.length > 0) {
      // Normal path: pick highest-quality within the cap
      return eligible.reduce((best, v) =>
        v.score[0] > best.score[0] || (v.score[0] === best.score[0] && v.score[1] > best.score[1]) ? v : best
      )
    }
    // Fallback: requested tier doesn't exist in this content (e.g. user wants 标清 but
    // content only has 2Mbps and 4Mbps). Pick the lowest available tier so the download
    // still works rather than failing.
    return variants.reduce((lowest, v) => v.bandwidth < lowest.bandwidth ? v : lowest)
  }
}

export function parseSegmentUrls(variantText: string, baseUrl: string): string[] {
  return variantText
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
    .map((l) => new URL(l, baseUrl).href)
}

export function parsePlaylistDuration(playlistText: string, segmentCount: number): number | undefined {
  let total = 0
  let count = 0
  for (const line of playlistText.split(/\r?\n/)) {
    if (!line.startsWith('#EXTINF:')) continue
    const match = /^#EXTINF:(\d+(?:\.\d+)?),/.exec(line)
    if (!match) return undefined
    const seconds = Number(match[1])
    if (!Number.isFinite(seconds) || seconds <= 0) return undefined
    total += seconds
    count++
  }
  return count > 0 && count === segmentCount ? total : undefined
}

export class CctvApiService {
  constructor(private readonly fetch: Fetcher = createResilientFetch()) {}

  async fetchVideoInfo(guid: string, signal?: AbortSignal): Promise<CctvMediaInfo> {
    const tsp = String(Math.floor(Date.now() / 1000))
    const vc = computeSignature(tsp)
    const params = new URLSearchParams({
      pid: guid, client: 'flash', im: '0', tsp, vn: API_VN, vc, uid: API_UID, wlan: ''
    })
    const apiUrl = `https://vdn.apps.cntv.cn/api/getHttpVideoInfo.do?${params}`
    const resp = await this.fetch(apiUrl, uaInit(signal))
    if (!resp.ok) throw new Error(`HTTP ${resp.status} from getHttpVideoInfo.do`)
    const data = await resp.json() as Record<string, unknown>
    const manifest = (data['manifest'] as Record<string, unknown>) || {}
    const hlsH5eUrl = (data['hls_h5e_url'] as string) || (manifest['hls_h5e_url'] as string) || null
    const hlsUrl = (data['hls_url'] as string) || (manifest['hls_url'] as string) || null
    const channel = String(data['channel'] || data['play_channel'] || '')
    const video = data['video'] as Record<string, unknown> | undefined
    const duration = Number(video?.['totalLength'] ?? data['totalLength'])
    return {
      hlsH5eUrl, hlsUrl, channel,
      ...(Number.isFinite(duration) && duration > 0 && duration <= 24 * 3600
        ? { durationSeconds: duration } : {})
    }
  }

  async estimateSizeFromMaster(guid: string, quality: Quality = 'auto', signal?: AbortSignal): Promise<number | undefined> {
    const info = await this.fetchVideoInfo(guid, signal)
    if (!info.durationSeconds || isCctv16Channel(info.channel)) return undefined
    const streamUrl = info.hlsH5eUrl || info.hlsUrl
    if (!streamUrl) return undefined
    const resp = await this.fetch(streamUrl, uaInit(signal))
    if (!resp.ok) throw new Error(`HTTP ${resp.status} fetching playlist`)
    const master = await resp.text()
    if (!/^\s*#EXT-X-STREAM-INF:/m.test(master)) return undefined
    const baseUrl = streamUrl.substring(0, streamUrl.lastIndexOf('/') + 1)
    const variant = CCTVHLSBestParser.best(master, baseUrl, QUALITY_MAP[quality] ?? Infinity)
    const bandwidth = variant.averageBandwidth || variant.bandwidth
    const bytes = Math.round(bandwidth * info.durationSeconds / 8)
    return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : undefined
  }

  async resolveSegmentUrls(guid: string, quality: Quality = 'auto', signal?: AbortSignal): Promise<ResolveResult> {
    const info = await this.fetchVideoInfo(guid, signal)
    if (!info.hlsH5eUrl && !info.hlsUrl) throw new Error('No HLS URL found')

    // CCTV-16's encrypted stream can exhibit slight corruption on some current
    // programmes. Prefer its clear HLS variants and fall back to H5E only when
    // every suitable clear tier is unavailable or malformed.
    if (info.hlsUrl && isCctv16Channel(info.channel)) {
      for (const candidate of clearHlsCandidates(info.hlsUrl, quality)) {
        try {
          const playlist = await this.resolvePlaylist(candidate, quality, signal)
          if (playlist.segmentUrls.length) {
            logger.debug(`CCTV-16 clear HLS: ${candidate}, ${playlist.segmentUrls.length} segments`)
            return { ...playlist, encrypted: false }
          }
        } catch (err) {
          if (signal?.aborted) throw err
          logger.debug(`CCTV-16 clear HLS unavailable: ${candidate}: ${String(err)}`)
        }
      }
    }

    if (info.hlsH5eUrl) {
      return { ...await this.resolvePlaylist(info.hlsH5eUrl, quality, signal), encrypted: true }
    }
    return { ...await this.resolvePlaylist(info.hlsUrl!, quality, signal), encrypted: false }
  }

  private async resolvePlaylist(
    streamUrl: string, quality: Quality, signal?: AbortSignal
  ): Promise<Pick<ResolveResult, 'segmentUrls' | 'timeline' | 'estimatedBandwidth' | 'durationSeconds'>> {
    const playlistResp = await this.fetch(streamUrl, uaInit(signal))
    if (!playlistResp.ok) throw new Error(`HTTP ${playlistResp.status} fetching playlist`)
    const playlistText = await playlistResp.text()
    const baseUrl = streamUrl.substring(0, streamUrl.lastIndexOf('/') + 1)
    // HLS variant URIs are not required to end in .m3u8. Use playlist tags,
    // not URI suffixes, so extensionless variants are never downloaded as
    // if they were media segments.
    const isMediaPlaylist = /^\s*#EXTINF:/m.test(playlistText)
    const isMasterPlaylist = /^\s*#EXT-X-STREAM-INF:/m.test(playlistText)
    if (isMediaPlaylist && !isMasterPlaylist) return { segmentUrls: parseSegmentUrls(playlistText, baseUrl), timeline: playlistTimeline(playlistText) }

    const maxBw = QUALITY_MAP[quality] ?? Infinity
    const variant = CCTVHLSBestParser.best(playlistText, baseUrl, maxBw)
    const variantResp = await this.fetch(variant.uri, uaInit(signal))
    if (!variantResp.ok) throw new Error(`HTTP ${variantResp.status} fetching variant playlist`)
    const variantText = await variantResp.text()
    const variantBase = variant.uri.substring(0, variant.uri.lastIndexOf('/') + 1)
    const segmentUrls = parseSegmentUrls(variantText, variantBase)
    logger.debug(`HLS variant: ${variant.bandwidth}bps ${variant.resolution.width}x${variant.resolution.height}, ${segmentUrls.length} segments`)
    const durationSeconds = parsePlaylistDuration(variantText, segmentUrls.length)
    const estimatedBandwidth = variant.averageBandwidth || variant.bandwidth
    return {
      segmentUrls,
      timeline: playlistTimeline(variantText),
      ...(durationSeconds != null && estimatedBandwidth > 0
        ? { durationSeconds, estimatedBandwidth }
        : {})
    }
  }
}
