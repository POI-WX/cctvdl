import { afterEach, describe, it, expect, vi } from 'vitest'
import { bundledFfmpegPath, ffmpegChildEnv, ffmpegPath } from '../../../src/main/download/ffmpeg'

describe('ffmpegPath', () => {
  it('resolves a non-empty path string', () => {
    const p = ffmpegPath()
    expect(typeof p).toBe('string')
    expect(p.length).toBeGreaterThan(0)
  })

  it('points at the bundled ffmpeg-static binary in dev/test', () => {
    // In dev/test there is no asar, so it should resolve to the real binary
    // (not the bare "ffmpeg" PATH fallback).
    const p = ffmpegPath()
    expect(p.toLowerCase()).toContain('ffmpeg-static')
  })

  it('exposes the strict bundled path without a PATH fallback', () => {
    const p = bundledFfmpegPath()
    expect(p).not.toBeNull()
    expect(p?.toLowerCase()).toContain('ffmpeg-static')
  })

  it('never returns an un-rewritten app.asar path', () => {
    // The asar → asar.unpacked rewrite must not leave a spawnable path inside
    // the archive. (No-op in dev, but the invariant must hold everywhere.)
    const p = ffmpegPath()
    expect(p.includes('app.asar' + require('path').sep)).toBe(false)
  })
})

describe('Linux TS reader environment', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })

  it.each(['x64', 'arm64'] as const)('limits the cache workaround to the affected architecture (%s)', arch => {
    vi.stubEnv('FFMPEG_BIN', undefined)
    const binary = ffmpegPath()
    vi.stubGlobal('process', Object.create(process, { platform: { value: 'linux' }, arch: { value: arch } }))
    const env = { PATH: '/usr/bin' }
    expect(ffmpegChildEnv(binary, env)).toEqual(arch === 'x64' ? { ...env, GCONV_PATH: '' } : env)
    expect(env).not.toHaveProperty('GCONV_PATH')
    const custom = { ...env, GCONV_PATH: '/custom/gconv' }
    expect(ffmpegChildEnv(binary, custom)).toBe(custom)
    expect(ffmpegChildEnv('/custom/ffmpeg', env)).toBe(env)
    vi.stubEnv('FFMPEG_BIN', binary)
    expect(ffmpegChildEnv(binary, env)).toBe(env)
  })
})
