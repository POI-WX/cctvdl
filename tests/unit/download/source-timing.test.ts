import { describe, expect, it } from 'vitest'
import { timedVideo } from '../../../resources/decrypt/source-timing'

// Header bytes from the first video segment reported in issue #3.
const firstVideoPacketHeaders = [
  '47410030075000007b0c7e00000001e0000080c00a310007f481110007d861',
  '47410010000001e0000080c00a3100092cc1110007f481',
  '4741003407100000891c7e00000001e0000080800521000910a1'
]

function timestamp(t: number, prefix: number) {
  return Buffer.from([prefix * 16 + Math.floor(t / 2 ** 30) * 2 + 1,
    Math.floor(t / 2 ** 22), Math.floor(t / 2 ** 15) * 2 + 1, Math.floor(t / 128), t * 2 + 1])
}

function sourcePacket(clock: Buffer) {
  const packet = Buffer.alloc(188, 0xff)
  Buffer.from([0x47, 0x41, 0, 0x30, 1, 0, 0, 0, 1, 0xe0, 0, 0,
    0x80, clock.length === 10 ? 0xc0 : 0x80, clock.length]).copy(packet)
  clock.copy(packet, 15)
  return packet
}

describe('H5E video timing', () => {
  it('preserves the original display order from the CCTV-5 link in issue #3', () => {
    // Only the media payload is replaced; no footage or network is needed.
    const packets = firstVideoPacketHeaders.map(hex => {
      const packet = Buffer.alloc(188)
      Buffer.from(hex, 'hex').copy(packet)
      return packet
    })
    const pes = timedVideo(Buffer.concat(packets), Buffer.from([1, 2, 3]), [1, 1, 1])
    let pos = 0
    for (const [pts, dts] of [[129600, 126000], [136800, 129600], [133200, 133200]]) {
      const both = pts !== dts
      expect(pes.subarray(pos + 9, pos + 14)).toEqual(timestamp(pts, both ? 3 : 2))
      if (both) expect(pes.subarray(pos + 14, pos + 19)).toEqual(timestamp(dts, 1))
      pos += 6 + pes.readUInt16BE(pos + 4)
    }
    expect(pos).toBe(pes.length)
  })
  it('preserves distinct B-frame clocks, a variable interval, wraparound and PTS-only headers', () => {
    const clocks = [[2 ** 33 - 100, 2 ** 33 - 3700], [7100, 2 ** 33 - 100], [3500, 3500]]
      .map(([pts, dts]) => Buffer.concat([timestamp(pts, 3), timestamp(dts, 1)]))
    clocks.push(timestamp(9500, 2))
    const raw = Buffer.from([1, 2, 3, 4])
    const output = timedVideo(Buffer.concat(clocks.map(sourcePacket)), raw, [1, 1, 1, 1])
    let offset = 0
    for (const [i, clock] of clocks.entries()) {
      expect(output.subarray(offset + 9, offset + 9 + clock.length)).toEqual(clock)
      expect(output[offset + 9 + clock.length]).toBe(raw[i])
      offset += 6 + output.readUInt16BE(offset + 4)
    }
    expect(offset).toBe(output.length)
  })

  it('splits a large access unit without duplicating its timestamp', () => {
    const clock = timestamp(90000, 2)
    const raw = Buffer.alloc(70000, 123)
    const output = timedVideo(sourcePacket(clock), raw, [raw.length])
    const next = 6 + output.readUInt16BE(4)
    expect(output[next + 7]).toBe(0)
    expect(Buffer.concat([output.subarray(14, next), output.subarray(next + 9)])).toEqual(raw)
  })

  it('reads a split header across an interleaved PID and ignores untimed PES continuations', () => {
    const clock = timestamp(4500, 2)
    const pes = sourcePacket(clock).subarray(6)
    const first = Buffer.alloc(188, 0xff)
    Buffer.from([0x47, 0x41, 0, 0x30, 177, 0]).copy(first)
    pes.subarray(0, 6).copy(first, 182)
    const next = Buffer.alloc(188, 0xff)
    Buffer.from([0x47, 0x01, 0, 0x11]).copy(next)
    pes.subarray(6).copy(next, 4)
    const audio = Buffer.from(sourcePacket(clock))
    audio[2] = 1
    audio[9] = 0xc0
    const untimed = Buffer.from(sourcePacket(clock))
    untimed[13] = untimed[14] = 0
    const out = timedVideo(Buffer.concat([first, audio, next, untimed]), Buffer.from([7]), [1])
    expect(out.subarray(9, 14)).toEqual(clock)
    expect(out[14]).toBe(7)
  })

  it('rejects missing frames, incomplete elementary data and damaged packets', () => {
    const ts = sourcePacket(timestamp(0, 2))
    expect(() => timedVideo(ts, Buffer.alloc(2), [1, 1])).toThrow(/match/)
    expect(() => timedVideo(ts, Buffer.alloc(2), [1])).toThrow(/match/)
    expect(() => timedVideo(ts.subarray(0, 175), Buffer.alloc(1), [1])).toThrow(/MPEG-TS/)
  })

  it.each([9, 11, 13, 14, 16, 18])('rejects a damaged marker at PES byte %i in the issue #3 sample', offset => {
    const packet = Buffer.alloc(188)
    Buffer.from(firstVideoPacketHeaders[0], 'hex').copy(packet)
    packet[12 + offset] &= 0xfe
    expect(() => timedVideo(packet, Buffer.from([1]), [1])).toThrow(/Invalid video PES timestamp/)
  })
})
