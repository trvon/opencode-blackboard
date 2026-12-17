import test from "node:test"
import assert from "node:assert/strict"

import { ProtocolError } from "../src/daemon/errors.js"
import {
  FrameReader,
  FLAG_CHUNKED,
  FLAG_HEADER_ONLY,
  HEADER_SIZE,
  MAGIC,
  VERSION,
  crc32,
  decodeFrameHeader,
  encodeFrame,
  isChunked,
  isHeaderOnly,
} from "../src/daemon/framing.js"

test("crc32 matches the standard IEEE vector", () => {
  assert.equal(crc32(Buffer.from("123456789")), 0xcbf43926)
})

test("encodeFrame writes the daemon header and payload", () => {
  const payload = Buffer.from("hello")
  const frame = encodeFrame(payload)
  assert.equal(frame.length, HEADER_SIZE + payload.length)
  assert.equal(frame.readUInt32BE(0), MAGIC)
  assert.equal(frame.readUInt32BE(4), VERSION)
  assert.equal(frame.readUInt32BE(8), payload.length)
  assert.equal(frame.readUInt32BE(12), crc32(payload))
  assert.equal(frame.readUInt32BE(16), 0)
  assert.deepEqual(frame.subarray(HEADER_SIZE), payload)
})

test("FrameReader reassembles frames split across chunks and multiple frames", () => {
  const first = encodeFrame(Buffer.from("one"))
  const second = encodeFrame(Buffer.from("two"), FLAG_CHUNKED | FLAG_HEADER_ONLY)
  const combined = Buffer.concat([first, second])
  const reader = new FrameReader()

  assert.deepEqual(reader.append(combined.subarray(0, 7)), [])
  assert.deepEqual(reader.append(combined.subarray(7, HEADER_SIZE + 2)), [])
  const frames = reader.append(combined.subarray(HEADER_SIZE + 2))
  assert.equal(frames.length, 2)
  assert.equal(frames[0]!.payload.toString(), "one")
  assert.equal(isChunked(frames[0]!.header.flags), false)
  assert.equal(frames[1]!.payload.toString(), "two")
  assert.equal(isChunked(frames[1]!.header.flags), true)
  assert.equal(isHeaderOnly(frames[1]!.header.flags), true)
  assert.equal(reader.bufferedBytes, 0)
})

test("FrameReader rejects checksum mismatch and oversized frames", () => {
  const frame = encodeFrame(Buffer.from("payload"))
  frame[HEADER_SIZE] ^= 0xff
  const reader = new FrameReader()
  assert.throws(() => reader.append(frame), ProtocolError)

  const header = Buffer.alloc(HEADER_SIZE)
  header.writeUInt32BE(MAGIC, 0)
  header.writeUInt32BE(VERSION, 4)
  header.writeUInt32BE(1024, 8)
  header.writeUInt32BE(0, 12)
  const smallReader = new FrameReader(100)
  assert.throws(() => smallReader.append(header), /Frame payload too large/)
})

test("decodeFrameHeader rejects invalid magic and short input", () => {
  assert.throws(() => decodeFrameHeader(Buffer.alloc(4)), ProtocolError)
  const badMagic = encodeFrame(Buffer.from("x"))
  badMagic.writeUInt32BE(0, 0)
  assert.throws(() => decodeFrameHeader(badMagic), /Invalid frame magic/)
})
