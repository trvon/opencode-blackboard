/**
 * Binary framing for YAMS daemon IPC.
 *
 * Wire format (all integers are big-endian):
 *   4 bytes  magic ("YAMS" = 0x59414d53)
 *   4 bytes  version (1)
 *   4 bytes  payload_size
 *   4 bytes  crc32(payload)
 *   4 bytes  flags
 *   N bytes  protobuf Envelope payload
 */

import { ProtocolError } from "./errors.js"

export const MAGIC = 0x59414d53
export const VERSION = 1
export const HEADER_SIZE = 20
export const MAX_FRAME_SIZE = 16 * 1024 * 1024

export const FLAG_CHUNKED = 0x00000001
export const FLAG_LAST_CHUNK = 0x00000002
export const FLAG_ERROR = 0x00000004
export const FLAG_HEADER_ONLY = 0x00000008

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[n] = c >>> 0
  }
  return table
})()

/** Standard IEEE CRC32, matching the daemon's MessageFramer checksum. */
export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff
  for (let i = 0; i < data.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

export interface FrameHeader {
  magic: number
  version: number
  payloadSize: number
  checksum: number
  flags: number
}

export interface Frame {
  header: FrameHeader
  payload: Buffer
}

export function encodeFrame(payload: Uint8Array, flags = 0): Buffer {
  if (payload.length > MAX_FRAME_SIZE) {
    throw new ProtocolError(
      `Frame payload too large: ${payload.length} > ${MAX_FRAME_SIZE}`,
    )
  }
  const buf = Buffer.alloc(HEADER_SIZE + payload.length)
  buf.writeUInt32BE(MAGIC, 0)
  buf.writeUInt32BE(VERSION, 4)
  buf.writeUInt32BE(payload.length, 8)
  buf.writeUInt32BE(crc32(payload), 12)
  buf.writeUInt32BE(flags >>> 0, 16)
  buf.set(payload, HEADER_SIZE)
  return buf
}

export function decodeFrameHeader(buf: Uint8Array): FrameHeader {
  if (buf.length < HEADER_SIZE) {
    throw new ProtocolError(
      `Insufficient data for frame header: need ${HEADER_SIZE}, got ${buf.length}`,
    )
  }
  const view = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength)
  const header: FrameHeader = {
    magic: view.readUInt32BE(0),
    version: view.readUInt32BE(4),
    payloadSize: view.readUInt32BE(8),
    checksum: view.readUInt32BE(12),
    flags: view.readUInt32BE(16),
  }
  if (header.magic !== MAGIC) {
    throw new ProtocolError(
      `Invalid frame magic: expected 0x${MAGIC.toString(16)}, got 0x${header.magic.toString(16)}`,
    )
  }
  if (header.version !== VERSION) {
    throw new ProtocolError(
      `Unsupported frame version: expected ${VERSION}, got ${header.version}`,
    )
  }
  return header
}

export function isChunked(flags: number): boolean {
  return (flags & FLAG_CHUNKED) !== 0
}
export function isLastChunk(flags: number): boolean {
  return (flags & FLAG_LAST_CHUNK) !== 0
}
export function isErrorFrame(flags: number): boolean {
  return (flags & FLAG_ERROR) !== 0
}
export function isHeaderOnly(flags: number): boolean {
  return (flags & FLAG_HEADER_ONLY) !== 0
}

/**
 * Accumulates arbitrary socket chunks into validated frames.
 *
 * The reader consumes a header-only frame's declared payload bytes as well;
 * older peers may include a metadata envelope in the header frame.
 */
export class FrameReader {
  private chunks: Buffer[] = []
  private buffered = 0

  constructor(private readonly maxFrameSize = MAX_FRAME_SIZE) {}

  append(chunk: Uint8Array): Frame[] {
    if (chunk.length > 0) {
      const copy = Buffer.from(chunk)
      this.chunks.push(copy)
      this.buffered += copy.length
    }
    const frames: Frame[] = []
    for (;;) {
      const frame = this.tryReadFrame()
      if (!frame) break
      frames.push(frame)
    }
    return frames
  }

  clear(): void {
    this.chunks = []
    this.buffered = 0
  }

  get bufferedBytes(): number {
    return this.buffered
  }

  private peek(count: number): Buffer {
    const out = Buffer.allocUnsafe(count)
    let offset = 0
    for (const part of this.chunks) {
      const take = Math.min(part.length, count - offset)
      part.copy(out, offset, 0, take)
      offset += take
      if (offset === count) break
    }
    if (offset !== count) {
      throw new ProtocolError("Insufficient buffered bytes")
    }
    return out
  }

  private consume(count: number): Buffer {
    const out = Buffer.allocUnsafe(count)
    let offset = 0
    while (offset < count) {
      const part = this.chunks[0]
      if (!part) throw new ProtocolError("Insufficient buffered bytes")
      const take = Math.min(part.length, count - offset)
      part.copy(out, offset, 0, take)
      offset += take
      if (take === part.length) {
        this.chunks.shift()
      } else {
        this.chunks[0] = part.subarray(take)
      }
    }
    this.buffered -= count
    return out
  }

  private tryReadFrame(): Frame | null {
    if (this.buffered < HEADER_SIZE) return null
    const header = decodeFrameHeader(this.peek(HEADER_SIZE))
    if (header.payloadSize > this.maxFrameSize) {
      throw new ProtocolError(
        `Frame payload too large: ${header.payloadSize} > ${this.maxFrameSize}`,
      )
    }
    const total = HEADER_SIZE + header.payloadSize
    if (this.buffered < total) return null
    this.consume(HEADER_SIZE)
    const payload = this.consume(header.payloadSize)
    const actual = crc32(payload)
    if (actual !== header.checksum) {
      throw new ProtocolError(
        `CRC32 mismatch: expected 0x${header.checksum.toString(16)}, got 0x${actual.toString(16)}`,
      )
    }
    return { header, payload }
  }
}
