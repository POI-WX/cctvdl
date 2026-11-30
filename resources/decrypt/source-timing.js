'use strict'

// Transfer the source video PES clocks onto the decrypted Annex B access units.
// The decrypt helper extracts elementary streams, which do not carry PTS/DTS.
const PACKET_SIZE = 188
const CLOCK_HEADER_SIZE = 19 // 9-byte PES header plus two 5-byte clocks.

// An adaptation field can leave only a few bytes for the PES header. Follow
// the same PID across multiplexed audio packets, stopping at the next PES.
function pesPrefix(ts, start, pid) {
  let prefix = Buffer.alloc(0)
  for (let pos = start; pos + PACKET_SIZE <= ts.length; pos += PACKET_SIZE) {
    if ((ts.readUInt16BE(pos + 1) & 0x1fff) !== pid) continue
    if (pos !== start && (ts[pos + 1] & 0x40)) break
    if (!(ts[pos + 3] & 0x10)) continue
    const offset = pos + 4 + ((ts[pos + 3] & 0x20) ? 1 + ts[pos + 4] : 0)
    if (offset > pos + PACKET_SIZE) throw Error('Invalid TS adaptation field')
    const part = ts.subarray(offset, Math.min(pos + PACKET_SIZE, offset + CLOCK_HEADER_SIZE - prefix.length))
    prefix = prefix.length ? Buffer.concat([prefix, part]) : part
    if (prefix.length === CLOCK_HEADER_SIZE) break
  }
  return prefix
}

function videoClocks(ts) {
  const clocks = []
  let videoPid
  for (let start = 0; start < ts.length; start += PACKET_SIZE) {
    if (start + PACKET_SIZE > ts.length || ts[start] !== 0x47) throw Error('Invalid MPEG-TS packet')
    if (!(ts[start + 1] & 0x40) || !(ts[start + 3] & 0x10)) continue
    const pid = ts.readUInt16BE(start + 1) & 0x1fff
    const header = pesPrefix(ts, start, pid)
    if (header.length < 4 || header.readUIntBE(0, 3) !== 1 || (header[3] & 0xf0) !== 0xe0) continue
    if (videoPid !== undefined && videoPid !== pid) throw Error('Multiple video PIDs in H5E segment')
    videoPid = pid
    if (header.length < 9) throw Error('Incomplete video PES header')
    const flags = header[7] & 0xc0
    // A PES can continue the previous access unit without starting a new clock.
    // timedVideo checks the total against FFmpeg's parsed access units below.
    if (flags === 0) continue
    const size = flags === 0xc0 ? 10 : 5
    if (!(flags & 0x80) || header[8] < size || header.length < 9 + size) throw Error('Missing video PES timestamp')
    // Each five-byte timestamp has a type nibble and three mandatory marker
    // bits. A damaged clock must fail the segment before it enters the cache.
    for (let p = 9; p < 9 + size; p += 5) {
      const prefix = p === 9 ? flags >> 6 : 1
      if (header[p] >> 4 !== prefix || !(header[p] & header[p + 2] & header[p + 4] & 1)) {
        throw Error('Invalid video PES timestamp')
      }
    }
    clocks.push(header.subarray(9, 9 + size))
  }
  return clocks
}

function timedVideo(ts, elementary, sizes) {
  const clocks = videoClocks(ts)
  if (!sizes.length || sizes.length !== clocks.length || sizes.some(n => !Number.isSafeInteger(n) || n <= 0) ||
      sizes.reduce((a, b) => a + b, 0) !== elementary.length) throw Error('Source timestamps do not match decrypted video access units')
  // Keep the original 33-bit timestamp bytes (including wraparound). Large
  // access units span several 16-bit PES lengths; only the first has a clock.
  const parts = []
  let offset = 0
  for (let i = 0; i < sizes.length; i++) {
    const end = offset + sizes[i]
    let clock = clocks[i]
    while (offset < end) {
      const count = Math.min(end - offset, 65535 - 3 - clock.length)
      const header = Buffer.from([0, 0, 1, 0xe0, 0, 0, 0x80, 0, clock.length])
      header.writeUInt16BE(count + 3 + clock.length, 4)
      header[7] = clock.length === 10 ? 0xc0 : clock.length === 5 ? 0x80 : 0
      parts.push(header, clock, elementary.subarray(offset, offset + count))
      offset += count
      clock = Buffer.alloc(0)
    }
  }
  return Buffer.concat(parts)
}

module.exports = { timedVideo }
