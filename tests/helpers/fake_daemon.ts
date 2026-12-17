import * as fs from "node:fs"
import * as net from "node:net"
import * as os from "node:os"
import * as path from "node:path"
import { create, fromBinary, toBinary } from "@bufbuild/protobuf"
import {
  EnvelopeSchema,
  ErrorResponseSchema,
  PongResponseSchema,
  type Envelope,
} from "../../src/daemon/proto/ipc_envelope_pb.js"
import {
  FrameReader,
  encodeFrame,
  FLAG_CHUNKED,
  FLAG_HEADER_ONLY,
  FLAG_LAST_CHUNK,
} from "../../src/daemon/framing.js"

export interface FakeRequestContext {
  envelope: Envelope
  socket: net.Socket
  respond: (payload: Envelope["payload"], flags?: number) => void
  respondError: (
    code: number,
    message: string,
    detailsJson?: string,
    requestIdOverride?: bigint,
  ) => void
  respondRaw: (bytes: Buffer) => void
}

export class FakeDaemon {
  readonly dir: string
  readonly socketPath: string
  private server: net.Server | null = null
  private sockets = new Set<net.Socket>()
  private handler: (ctx: FakeRequestContext) => void | Promise<void>

  constructor(handler: (ctx: FakeRequestContext) => void | Promise<void>) {
    this.dir = fs.mkdtempSync(path.join(os.tmpdir(), "yams-bb-"))
    this.socketPath = path.join(this.dir, "daemon.sock")
    this.handler = handler
  }

  async start(): Promise<void> {
    this.server = net.createServer((socket) => {
      this.sockets.add(socket)
      const reader = new FrameReader()
      socket.on("data", (chunk) => {
        let frames
        try {
          frames = reader.append(chunk)
        } catch {
          socket.destroy()
          return
        }
        for (const frame of frames) {
          const envelope = fromBinary(EnvelopeSchema, frame.payload)
          const respond = (payload: Envelope["payload"], flags = 0) => {
            const response = create(EnvelopeSchema, {
              version: 2,
              requestId: envelope.requestId,
              payload,
            })
            socket.write(encodeFrame(toBinary(EnvelopeSchema, response), flags))
          }
          const respondError = (
            code: number,
            message: string,
            detailsJson?: string,
            requestIdOverride?: bigint,
          ) => {
            const response = create(EnvelopeSchema, {
              version: 2,
              requestId: requestIdOverride ?? envelope.requestId,
              payload: {
                case: "error",
                value: create(ErrorResponseSchema, { code, message, detailsJson }),
              },
            })
            socket.write(encodeFrame(toBinary(EnvelopeSchema, response)))
          }
          const respondRaw = (bytes: Buffer) => socket.write(bytes)
          void Promise.resolve(this.handler({ envelope, socket, respond, respondError, respondRaw })).catch(
            () => socket.destroy(),
          )
        }
      })
      socket.on("error", () => {})
      socket.on("close", () => this.sockets.delete(socket))
    })
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject)
      this.server!.listen(this.socketPath, () => resolve())
    })
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy()
    this.sockets.clear()
    const server = this.server
    this.server = null
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
    fs.rmSync(this.dir, { recursive: true, force: true })
  }

  respondPong(ctx: FakeRequestContext, serverTimeNs = 42n, roundTripMs = 3n): void {
    ctx.respond({
      case: "pongResponse",
      value: create(PongResponseSchema, { serverTimeNs, roundTripMs }),
    })
  }
}

export const FrameFlags = {
  CHUNKED: FLAG_CHUNKED,
  LAST_CHUNK: FLAG_LAST_CHUNK,
  HEADER_ONLY: FLAG_HEADER_ONLY,
}
