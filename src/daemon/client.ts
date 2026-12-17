/**
 * Direct YAMS daemon IPC client.
 *
 * Speaks the daemon's protobuf Envelope protocol over the Unix-domain socket
 * framing without spawning the `yams` CLI. Requests are unary by default;
 * response chunks, if a daemon sends them, are accumulated before resolving.
 */

import * as net from "node:net"
import { create, fromBinary, toBinary } from "@bufbuild/protobuf"
import {
  AddDocumentRequestSchema,
  CatRequestSchema,
  EnvelopeSchema,
  GetRequestSchema,
  GraphLinkRequestSchema,
  GraphQueryRequestSchema,
  GraphUnlinkRequestSchema,
  GrepRequestSchema,
  KvPairSchema,
  ListRequestSchema,
  PingRequestSchema,
  SearchRequestSchema,
  StatusRequestSchema,
  UpdateDocumentRequestSchema,
  type AddDocumentRequest,
  type AddDocumentResponse,
  type CatResponse,
  type Envelope,
  type GetRequest,
  type GetResponse,
  type GraphLinkRequest,
  type GraphLinkResponse,
  type GraphQueryRequest,
  type GraphQueryResponse,
  type GraphUnlinkRequest,
  type GraphUnlinkResponse,
  type GrepRequest,
  type GrepResponse,
  type KvPair,
  type ListRequest,
  type ListResponse,
  type PongResponse,
  type SearchRequest,
  type SearchResponse,
  type StatusResponse,
  type UpdateDocumentRequest,
  type UpdateDocumentResponse,
} from "./proto/ipc_envelope_pb.js"
import {
  DaemonConnectionError,
  DaemonError,
  ProtocolError,
  RequestTimeoutError,
  DaemonErrorCode,
} from "./errors.js"
import {
  FrameReader,
  encodeFrame,
  isChunked,
  isErrorFrame,
  isHeaderOnly,
  isLastChunk,
  type Frame,
} from "./framing.js"
import { resolveSocketPath } from "./socket_path.js"

export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000
export const DEFAULT_CONNECT_TIMEOUT_MS = 5_000
export const DEFAULT_CLIENT_VERSION = "yams-blackboard/2.0.0"

export interface YamsDaemonClientOptions {
  /** Explicit socket path; defaults to YAMS runtime/config resolution. */
  socketPath?: string
  requestTimeoutMs?: number
  connectTimeoutMs?: number
  clientVersion?: string
}

export interface RequestOptions {
  timeoutMs?: number
  signal?: AbortSignal
}

export interface AddDocumentInput {
  content: string
  name: string
  path?: string
  tags?: string[]
  metadata?: Record<string, string>
  collection?: string
  snapshotId?: string
  snapshotLabel?: string
  mimeType?: string
  disableAutoMime?: boolean
  noEmbeddings?: boolean
  waitForProcessing?: boolean
  waitTimeoutSeconds?: number
  ttlSeconds?: number
  expectHash?: string
  immutable?: boolean
  lockMetaKeys?: string[]
  maxActiveLeases?: number
  leasePrefix?: string
  leaseMetadataFilters?: Record<string, string>
  sessionId?: string
  instanceId?: string
}

export interface UpdateDocumentInput {
  hash?: string
  name?: string
  newContent?: string
  addTags?: string[]
  removeTags?: string[]
  metadata?: Record<string, string>
  atomic?: boolean
  createBackup?: boolean
  verbose?: boolean
  expectMetadata?: Record<string, string>
  sessionId?: string
}

export interface ListDocumentsInput {
  limit?: number
  offset?: number
  tags?: string[]
  matchAllTags?: boolean
  metadataFilters?: Record<string, string>
  matchAllMetadata?: boolean
  namePattern?: string
  sortBy?: string
  reverse?: boolean
  latestPerName?: boolean
  showMetadata?: boolean
  showTags?: boolean
  showSnippets?: boolean
  snippetLength?: number
  pathsOnly?: boolean
  collection?: string
  sessionId?: string
  instanceId?: string
}

export interface SearchDocumentsInput {
  query: string
  limit?: number
  fuzzy?: boolean
  literalText?: boolean
  similarity?: number
  timeoutMs?: number
  searchType?: string
  pathsOnly?: boolean
  showHash?: boolean
  verbose?: boolean
  jsonOutput?: boolean
  showLineNumbers?: boolean
  afterContext?: number
  beforeContext?: number
  context?: number
  hashQuery?: string
  pathPattern?: string
  pathPatterns?: string[]
  scopePathPrefix?: string
  tags?: string[]
  matchAllTags?: boolean
  extension?: string
  mimeType?: string
  fileType?: string
  textOnly?: boolean
  binaryOnly?: boolean
  collection?: string
  sessionId?: string
  instanceId?: string
}

export interface GrepDocumentsInput {
  pattern: string
  path?: string
  paths?: string[]
  caseInsensitive?: boolean
  invertMatch?: boolean
  contextLines?: number
  maxMatches?: number
  /** Cap on matches across all files; unset keeps the daemon's 20-match window, 0 is no cap. */
  resultLimit?: number
  includePatterns?: string[]
  recursive?: boolean
  wholeWord?: boolean
  showLineNumbers?: boolean
  showFilename?: boolean
  noFilename?: boolean
  countOnly?: boolean
  filesOnly?: boolean
  filesWithoutMatch?: boolean
  pathsOnly?: boolean
  literalText?: boolean
  regexOnly?: boolean
  semanticLimit?: number
  filterTags?: string[]
  matchAllTags?: boolean
  colorMode?: string
  beforeContext?: number
  afterContext?: number
  scopePathPrefix?: string
  sessionId?: string
  instanceId?: string
}

export interface GetDocumentInput {
  hash?: string
  name?: string
  byName?: boolean
  latest?: boolean
  oldest?: boolean
  version?: number
  metadataOnly?: boolean
  includeContent?: boolean
  raw?: boolean
  extract?: boolean
  maxBytes?: number
  chunkSize?: number
}

export interface GraphQueryInput {
  documentHash?: string
  documentName?: string
  snapshotId?: string
  nodeId?: number
  listByType?: boolean
  nodeType?: string
  nodeKey?: string
  listTypes?: boolean
  listRelations?: boolean
  searchMode?: boolean
  searchPattern?: string
  relationFilters?: string[]
  maxDepth?: number
  maxResults?: number
  maxResultsPerDepth?: number
  reverseTraversal?: boolean
  isolatedMode?: boolean
  isolatedRelation?: string
  scopeToSnapshot?: string
  offset?: number
  limit?: number
  includeEdgeProperties?: boolean
  includeNodeProperties?: boolean
  hydrateFully?: boolean
  scopePathPrefix?: string
  sessionId?: string
}

export interface GraphLinkInput {
  src: string
  dst: string
  relation: string
  weight?: number
  ns?: string
  note?: string
  properties?: Record<string, string>
  cwd?: string
}

export interface GraphUnlinkInput {
  src: string
  dst: string
  relation: string
  ns: string
  dryRun?: boolean
  cwd?: string
}

interface PendingRequest {
  resolve: (envelope: Envelope) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
  cleanup: () => void
  accumulated?: Envelope
}

function toKvPairs(values?: Record<string, string>): KvPair[] {
  if (!values) return []
  return Object.entries(values).map(([key, value]) =>
    create(KvPairSchema, { key, value }),
  )
}

function toBigIntInteger(
  value: number | undefined,
  field: string,
  fallback: number | bigint,
): bigint {
  if (value === undefined) return BigInt(fallback)
  if (!Number.isFinite(value) || !Number.isInteger(value)) {
    throw new Error(`${field} must be an integer`)
  }
  return BigInt(value)
}

function abortError(): Error {
  const error = new Error("Request aborted")
  error.name = "AbortError"
  return error
}

function connectError(socketPath: string, cause: unknown): DaemonConnectionError {
  const detail = cause instanceof Error ? cause.message : String(cause)
  return new DaemonConnectionError(`Failed to connect to YAMS daemon at ${socketPath}: ${detail}`, {
    cause,
  })
}

export class YamsDaemonClient {
  readonly requestTimeoutMs: number
  readonly connectTimeoutMs: number
  readonly clientVersion: string

  private readonly configuredSocketPath?: string
  private currentSocketPath?: string
  private socket: net.Socket | null = null
  private connectingSocket: net.Socket | null = null
  private connected = false
  private disposed = false
  private connectPromise: Promise<void> | null = null
  private reader = new FrameReader()
  private pending = new Map<bigint, PendingRequest>()
  private nextRequestId = 1n

  constructor(options: YamsDaemonClientOptions = {}) {
    this.configuredSocketPath = options.socketPath
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
    this.clientVersion = options.clientVersion ?? DEFAULT_CLIENT_VERSION
    if (!Number.isFinite(this.requestTimeoutMs) || this.requestTimeoutMs <= 0) {
      throw new Error("requestTimeoutMs must be a positive number")
    }
    if (!Number.isFinite(this.connectTimeoutMs) || this.connectTimeoutMs <= 0) {
      throw new Error("connectTimeoutMs must be a positive number")
    }
  }

  /** Resolve the daemon socket lazily so load-time config errors do not break plugin startup. */
  get socketPath(): string {
    return this.currentSocketPath ?? resolveSocketPath(this.configuredSocketPath)
  }

  get isConnected(): boolean {
    return this.connected
  }

  async connect(): Promise<void> {
    if (this.disposed) {
      throw new DaemonConnectionError("YAMS daemon client has been disposed")
    }
    if (this.connected && this.socket && !this.socket.destroyed) return
    if (this.connectPromise) return this.connectPromise
    const promise = this.openSocket()
    this.connectPromise = promise
    try {
      await promise
    } finally {
      if (this.connectPromise === promise) this.connectPromise = null
    }
  }

  disconnect(): void {
    const socket = this.socket
    const connecting = this.connectingSocket
    this.socket = null
    this.connectingSocket = null
    this.connected = false
    this.connectPromise = null
    this.currentSocketPath = undefined
    this.reader.clear()
    this.rejectAll(new DaemonConnectionError("YAMS daemon connection closed"))
    if (socket) {
      socket.removeAllListeners()
      socket.destroy()
    }
    if (connecting) {
      connecting.destroy()
    }
  }

  dispose(): void {
    this.disposed = true
    this.disconnect()
  }

  private openSocket(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let socketPath: string
      try {
        socketPath = resolveSocketPath(this.configuredSocketPath)
      } catch (error) {
        reject(error)
        return
      }
      this.currentSocketPath = socketPath
      const socket = net.createConnection({ path: socketPath })
      this.connectingSocket = socket
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        if (this.connectingSocket === socket) this.connectingSocket = null
        socket.destroy()
        reject(
          new DaemonConnectionError(
            `Timed out connecting to YAMS daemon at ${socketPath} after ${this.connectTimeoutMs}ms`,
          ),
        )
      }, this.connectTimeoutMs)

      const failConnect = (cause: unknown) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (this.connectingSocket === socket) this.connectingSocket = null
        socket.removeAllListeners()
        socket.destroy()
        reject(connectError(socketPath, cause))
      }

      socket.once("connect", () => {
        if (settled) return
        if (socket.destroyed) {
          failConnect(new Error("Connection closed before connect"))
          return
        }
        settled = true
        clearTimeout(timer)
        if (this.connectingSocket === socket) this.connectingSocket = null
        this.socket = socket
        this.connected = true
        this.reader.clear()
        socket.on("data", (chunk) => {
          if (this.socket !== socket) return
          this.onData(chunk)
        })
        socket.on("error", (error) => {
          if (this.socket === socket) this.handleSocketFailure(socket, connectError(socketPath, error))
        })
        socket.on("close", () => {
          if (this.socket === socket) {
            this.handleSocketFailure(
              socket,
              new DaemonConnectionError(`YAMS daemon connection closed (${socketPath})`),
            )
          }
        })
        resolve()
      })
      socket.once("error", failConnect)
      socket.once("close", () => {
        if (!settled) failConnect(new Error("Connection closed before connect"))
      })
    })
  }

  private handleSocketFailure(socket: net.Socket, error: Error): void {
    if (this.socket !== socket) return
    this.socket = null
    this.connected = false
    this.reader.clear()
    this.rejectAll(error)
    socket.removeAllListeners()
    socket.destroy()
  }

  private rejectAll(error: Error): void {
    const entries = [...this.pending.values()]
    this.pending.clear()
    for (const pending of entries) {
      pending.cleanup()
      pending.reject(error)
    }
  }

  private onData(chunk: Buffer): void {
    const socket = this.socket
    if (!socket) return
    try {
      for (const frame of this.reader.append(chunk)) {
        this.handleFrame(frame, socket)
        if (this.socket !== socket) break
      }
    } catch (error) {
      const protocolError =
        error instanceof ProtocolError
          ? error
          : new ProtocolError(error instanceof Error ? error.message : String(error), {
              cause: error,
            })
      const current = this.socket
      if (current) this.handleSocketFailure(current, protocolError)
    }
  }

  private handleFrame(frame: Frame, socket: net.Socket): void {
    let envelope: Envelope
    try {
      envelope = fromBinary(EnvelopeSchema, frame.payload)
    } catch (error) {
      throw new ProtocolError("Failed to decode daemon Envelope", { cause: error })
    }

    const requestId = envelope.requestId
    const pending = this.pending.get(requestId)
    const daemonError = this.errorFromEnvelope(envelope)
    if (!pending) {
      const errorFrame =
        daemonError ??
        (isErrorFrame(frame.header.flags)
          ? new DaemonError({
              code: DaemonErrorCode.Unknown,
              message: "Daemon returned an error frame",
            })
          : null)
      if (requestId === 0n && errorFrame) {
        // Older daemons fail to decode unknown Envelope oneofs before
        // extracting request_id. Their error response carries id 0 and is
        // followed by a socket close; fail every in-flight request with it.
        this.handleSocketFailure(socket, errorFrame)
      }
      return
    }

    if (daemonError) {
      this.pending.delete(requestId)
      pending.reject(daemonError)
      return
    }
    if (isErrorFrame(frame.header.flags) && envelope.payload.case !== "error") {
      this.pending.delete(requestId)
      pending.reject(new DaemonError({ code: DaemonErrorCode.Unknown, message: "Daemon returned an error frame" }))
      return
    }

    const headerOnly = isHeaderOnly(frame.header.flags)
    const chunked = isChunked(frame.header.flags)
    const last = isLastChunk(frame.header.flags)

    if ((chunked || headerOnly) && !last) {
      pending.accumulated = this.mergeEnvelopes(pending.accumulated, envelope)
      return
    }

    this.pending.delete(requestId)
    pending.resolve(
      pending.accumulated ? this.mergeEnvelopes(pending.accumulated, envelope) : envelope,
    )
  }

  private errorFromEnvelope(envelope: Envelope): DaemonError | null {
    if (envelope.payload.case !== "error") return null
    const error = envelope.payload.value
    return new DaemonError({
      code: error.code,
      message: error.message || "YAMS daemon error",
      detailsJson: error.detailsJson || undefined,
      retryAfterMs: error.retry?.retryAfterMs,
      retryReason: error.retry?.reason || undefined,
    })
  }

  /**
   * Merge streaming response chunks. The daemon currently sends unary
   * responses for our requests, but list/search/grep streaming repeats their
   * item arrays across frames.
   */
  private mergeEnvelopes(previous: Envelope | undefined, next: Envelope): Envelope {
    if (!previous) return next
    const prev = previous.payload
    const cur = next.payload
    if (prev.case !== cur.case) return next
    switch (cur.case) {
      case "listResponse": {
        const prevValue = prev.value as ListResponse
        const nextValue = cur.value
        next.payload = {
          case: "listResponse",
          value: {
            ...nextValue,
            totalCount: nextValue.totalCount !== 0n ? nextValue.totalCount : prevValue.totalCount,
            queryInfo: nextValue.queryInfo || prevValue.queryInfo,
            changeSeq: nextValue.changeSeq !== 0n ? nextValue.changeSeq : prevValue.changeSeq,
            etag: nextValue.etag || prevValue.etag,
            unchanged: nextValue.unchanged || prevValue.unchanged,
            timedOut: nextValue.timedOut || prevValue.timedOut,
            items: [...prevValue.items, ...nextValue.items],
            listStats: [...prevValue.listStats, ...nextValue.listStats],
          },
        }
        return next
      }
      case "searchResponse": {
        const prevValue = prev.value as SearchResponse
        const nextValue = cur.value
        next.payload = {
          case: "searchResponse",
          value: {
            ...nextValue,
            totalCount: nextValue.totalCount !== 0n ? nextValue.totalCount : prevValue.totalCount,
            elapsedMs: nextValue.elapsedMs !== 0n ? nextValue.elapsedMs : prevValue.elapsedMs,
            traceId: nextValue.traceId || prevValue.traceId,
            queryInfo: nextValue.queryInfo || prevValue.queryInfo,
            results: [...prevValue.results, ...nextValue.results],
            searchStats: [...prevValue.searchStats, ...nextValue.searchStats],
          },
        }
        return next
      }
      case "grepResponse": {
        const prevValue = prev.value as GrepResponse
        const nextValue = cur.value
        next.payload = {
          case: "grepResponse",
          value: {
            ...nextValue,
            totalMatches: nextValue.totalMatches !== 0n ? nextValue.totalMatches : prevValue.totalMatches,
            filesSearched:
              nextValue.filesSearched !== 0n ? nextValue.filesSearched : prevValue.filesSearched,
            regexMatches:
              nextValue.regexMatches !== 0n ? nextValue.regexMatches : prevValue.regexMatches,
            semanticMatches:
              nextValue.semanticMatches !== 0n
                ? nextValue.semanticMatches
                : prevValue.semanticMatches,
            executionTimeMs:
              nextValue.executionTimeMs !== 0n
                ? nextValue.executionTimeMs
                : prevValue.executionTimeMs,
            queryInfo: nextValue.queryInfo || prevValue.queryInfo,
            matches: [...prevValue.matches, ...nextValue.matches],
            filesWith: [...prevValue.filesWith, ...nextValue.filesWith],
            filesWithout: [...prevValue.filesWithout, ...nextValue.filesWithout],
            pathsOnly: [...prevValue.pathsOnly, ...nextValue.pathsOnly],
            searchStats: [...prevValue.searchStats, ...nextValue.searchStats],
          },
        }
        return next
      }
      default:
        return next
    }
  }

  private async connectWithSignal(signal?: AbortSignal): Promise<void> {
    if (!signal) {
      await this.connect()
      return
    }
    if (signal.aborted) throw abortError()
    const connectPromise = this.connect()
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        signal.removeEventListener("abort", onAbort)
        reject(abortError())
      }
      signal.addEventListener("abort", onAbort, { once: true })
      connectPromise.then(
        () => {
          signal.removeEventListener("abort", onAbort)
          resolve()
        },
        (error) => {
          signal.removeEventListener("abort", onAbort)
          reject(error)
        },
      )
    })
  }

  private async send(
    payload: Envelope["payload"],
    options: RequestOptions = {},
  ): Promise<Envelope> {
    if (this.disposed) {
      throw new DaemonConnectionError("YAMS daemon client has been disposed")
    }
    if (options.signal?.aborted) throw abortError()
    await this.connectWithSignal(options.signal)
    if (options.signal?.aborted) throw abortError()
    const socket = this.socket
    if (!socket || !this.connected || socket.destroyed) {
      throw new DaemonConnectionError(`Not connected to YAMS daemon (${this.socketPath})`)
    }

    const requestId = this.nextRequestId
    this.nextRequestId += 1n
    const envelope = create(EnvelopeSchema, {
      version: 2,
      requestId,
      clientVersion: this.clientVersion,
      expectsStreamingResponse: false,
      payload,
    })
    const frame = encodeFrame(toBinary(EnvelopeSchema, envelope))
    const timeoutMs = options.timeoutMs ?? this.requestTimeoutMs
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new Error("timeoutMs must be a positive number")
    }

    return new Promise<Envelope>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout>
      const onAbort = () => {
        const pending = this.pending.get(requestId)
        if (!pending) return
        this.pending.delete(requestId)
        pending.cleanup()
        pending.reject(abortError())
      }
      const cleanup = () => {
        clearTimeout(timer)
        options.signal?.removeEventListener("abort", onAbort)
      }
      timer = setTimeout(() => {
        const pending = this.pending.get(requestId)
        if (!pending) return
        this.pending.delete(requestId)
        pending.reject(new RequestTimeoutError(requestId, timeoutMs))
        // A timed-out request may mean the daemon stopped answering on a
        // half-open socket; drop the connection so the next call reconnects.
        this.disconnect()
      }, timeoutMs)
      options.signal?.addEventListener("abort", onAbort, { once: true })
      this.pending.set(requestId, {
        resolve: (response) => {
          cleanup()
          resolve(response)
        },
        reject: (error) => {
          cleanup()
          reject(error)
        },
        timer,
        cleanup,
      })

      try {
        socket.write(frame, (error) => {
          if (!error) return
          const pending = this.pending.get(requestId)
          if (!pending) return
          this.pending.delete(requestId)
          pending.reject(connectError(this.socketPath, error))
        })
      } catch (error) {
        const pending = this.pending.get(requestId)
        if (pending) {
          this.pending.delete(requestId)
          pending.reject(connectError(this.socketPath, error))
        }
      }
    })
  }

  private extract<T>(envelope: Envelope, expected: string): T {
    const error = this.errorFromEnvelope(envelope)
    if (error) throw error
    if (envelope.payload.case !== expected) {
      throw new ProtocolError(
        `Unexpected response type: expected "${expected}", got "${envelope.payload.case ?? "undefined"}"`,
      )
    }
    return envelope.payload.value as T
  }

  // -------------------------------------------------------------------------
  // Public RPC methods
  // -------------------------------------------------------------------------

  async ping(options?: RequestOptions): Promise<PongResponse> {
    const envelope = await this.send(
      { case: "pingRequest", value: create(PingRequestSchema, {}) },
      options,
    )
    return this.extract<PongResponse>(envelope, "pongResponse")
  }

  async status(detailed = false, options?: RequestOptions): Promise<StatusResponse> {
    const envelope = await this.send(
      { case: "statusRequest", value: create(StatusRequestSchema, { detailed }) },
      options,
    )
    return this.extract<StatusResponse>(envelope, "statusResponse")
  }

  async addDocument(
    input: AddDocumentInput,
    options?: RequestOptions,
  ): Promise<AddDocumentResponse> {
    const request: AddDocumentRequest = create(AddDocumentRequestSchema, {
      path: input.path ?? "",
      content: input.content,
      name: input.name,
      tags: input.tags ?? [],
      metadata: toKvPairs(input.metadata),
      collection: input.collection ?? "",
      snapshotId: input.snapshotId ?? "",
      snapshotLabel: input.snapshotLabel ?? "",
      mimeType: input.mimeType ?? "",
      disableAutoMime: input.disableAutoMime ?? false,
      noEmbeddings: input.noEmbeddings ?? false,
      waitForProcessing: input.waitForProcessing ?? false,
      waitTimeoutSeconds: input.waitTimeoutSeconds ?? 30,
      ttlSeconds: toBigIntInteger(input.ttlSeconds, "ttlSeconds", 0),
      expectHash: input.expectHash ?? "",
      immutable: input.immutable ?? false,
      lockMetaKeys: input.lockMetaKeys ?? [],
      maxActiveLeases: input.maxActiveLeases ?? 0,
      leasePrefix: input.leasePrefix ?? "",
      leaseMetadataFilters: toKvPairs(input.leaseMetadataFilters),
      sessionId: input.sessionId ?? "",
      instanceId: input.instanceId ?? "",
    })
    const envelope = await this.send(
      { case: "addDocumentRequest", value: request },
      options,
    )
    return this.extract<AddDocumentResponse>(envelope, "addDocumentResponse")
  }

  async updateDocument(
    input: UpdateDocumentInput,
    options?: RequestOptions,
  ): Promise<UpdateDocumentResponse> {
    const request: UpdateDocumentRequest = create(UpdateDocumentRequestSchema, {
      hash: input.hash ?? "",
      name: input.name ?? "",
      newContent: input.newContent ?? "",
      addTags: input.addTags ?? [],
      removeTags: input.removeTags ?? [],
      metadata: toKvPairs(input.metadata),
      atomic: input.atomic ?? true,
      createBackup: input.createBackup ?? false,
      verbose: input.verbose ?? false,
      expectMetadata: toKvPairs(input.expectMetadata),
      sessionId: input.sessionId ?? "",
    })
    const envelope = await this.send(
      { case: "updateDocumentRequest", value: request },
      options,
    )
    return this.extract<UpdateDocumentResponse>(envelope, "updateDocumentResponse")
  }

  async listDocuments(
    input: ListDocumentsInput = {},
    options?: RequestOptions,
  ): Promise<ListResponse> {
    const request: ListRequest = create(ListRequestSchema, {
      limit: input.limit ?? 20,
      offset: input.offset ?? 0,
      sortBy: input.sortBy ?? "date",
      reverse: input.reverse ?? false,
      showSnippets: input.showSnippets ?? false,
      showMetadata: input.showMetadata ?? true,
      showTags: input.showTags ?? true,
      snippetLength: input.snippetLength ?? 0,
      tags: input.tags ?? [],
      matchAllTags: input.matchAllTags ?? false,
      namePattern: input.namePattern ?? "",
      pathsOnly: input.pathsOnly ?? false,
      metadataFilters: toKvPairs(input.metadataFilters),
      matchAllMetadata: input.matchAllMetadata ?? true,
      latestPerName: input.latestPerName ?? false,
      collection: input.collection ?? "",
      sessionId: input.sessionId ?? "",
      instanceId: input.instanceId ?? "",
    })
    const envelope = await this.send({ case: "listRequest", value: request }, options)
    return this.extract<ListResponse>(envelope, "listResponse")
  }

  async searchDocuments(
    input: SearchDocumentsInput,
    options?: RequestOptions,
  ): Promise<SearchResponse> {
    const request: SearchRequest = create(SearchRequestSchema, {
      query: input.query,
      limit: input.limit ?? 20,
      fuzzy: input.fuzzy ?? false,
      literalText: input.literalText ?? false,
      similarity: input.similarity ?? 0.7,
      timeoutMs: toBigIntInteger(input.timeoutMs, "timeoutMs", 5000),
      searchType: input.searchType ?? "hybrid",
      pathsOnly: input.pathsOnly ?? false,
      showHash: input.showHash ?? false,
      verbose: input.verbose ?? false,
      jsonOutput: input.jsonOutput ?? false,
      showLineNumbers: input.showLineNumbers ?? false,
      afterContext: input.afterContext ?? 0,
      beforeContext: input.beforeContext ?? 0,
      context: input.context ?? 0,
      hashQuery: input.hashQuery ?? "",
      pathPattern: input.pathPattern ?? "",
      pathPatterns: input.pathPatterns ?? [],
      scopePathPrefix: input.scopePathPrefix ?? "",
      tags: input.tags ?? [],
      matchAllTags: input.matchAllTags ?? false,
      extension: input.extension ?? "",
      mimeType: input.mimeType ?? "",
      fileType: input.fileType ?? "",
      textOnly: input.textOnly ?? false,
      binaryOnly: input.binaryOnly ?? false,
      collection: input.collection ?? "",
      sessionId: input.sessionId ?? "",
      instanceId: input.instanceId ?? "",
    })
    const envelope = await this.send({ case: "searchRequest", value: request }, options)
    return this.extract<SearchResponse>(envelope, "searchResponse")
  }

  async grepDocuments(
    input: GrepDocumentsInput,
    options?: RequestOptions,
  ): Promise<GrepResponse> {
    const request: GrepRequest = create(GrepRequestSchema, {
      pattern: input.pattern,
      path: input.path ?? "",
      paths: input.paths ?? [],
      caseInsensitive: input.caseInsensitive ?? false,
      invertMatch: input.invertMatch ?? false,
      contextLines: input.contextLines ?? 0,
      maxMatches: toBigIntInteger(input.maxMatches, "maxMatches", 0),
      resultLimit:
        input.resultLimit === undefined
          ? undefined
          : toBigIntInteger(input.resultLimit, "resultLimit", 0),
      includePatterns: input.includePatterns ?? [],
      recursive: input.recursive ?? true,
      wholeWord: input.wholeWord ?? false,
      showLineNumbers: input.showLineNumbers ?? false,
      showFilename: input.showFilename ?? false,
      noFilename: input.noFilename ?? false,
      countOnly: input.countOnly ?? false,
      filesOnly: input.filesOnly ?? false,
      filesWithoutMatch: input.filesWithoutMatch ?? false,
      pathsOnly: input.pathsOnly ?? false,
      literalText: input.literalText ?? false,
      regexOnly: input.regexOnly ?? true,
      semanticLimit: toBigIntInteger(input.semanticLimit, "semanticLimit", 10),
      filterTags: input.filterTags ?? [],
      matchAllTags: input.matchAllTags ?? false,
      colorMode: input.colorMode ?? "never",
      beforeContext: input.beforeContext ?? 0,
      afterContext: input.afterContext ?? 0,
      scopePathPrefix: input.scopePathPrefix ?? "",
      sessionId: input.sessionId ?? "",
      instanceId: input.instanceId ?? "",
    })
    const envelope = await this.send({ case: "grepRequest", value: request }, options)
    return this.extract<GrepResponse>(envelope, "grepResponse")
  }

  async cat(
    input: { hash?: string; name?: string },
    options?: RequestOptions,
  ): Promise<CatResponse> {
    const envelope = await this.send(
      {
        case: "catRequest",
        value: create(CatRequestSchema, { hash: input.hash ?? "", name: input.name ?? "" }),
      },
      options,
    )
    return this.extract<CatResponse>(envelope, "catResponse")
  }

  async getDocument(
    input: GetDocumentInput,
    options?: RequestOptions,
  ): Promise<GetResponse> {
    // GetRequest is constructed through its generated schema; keep the field
    // defaults explicit so includeContent/raw are not silently false on wire.
    const getRequest = {
      hash: input.hash ?? "",
      name: input.name ?? "",
      byName: input.byName ?? (Boolean(input.name) && !input.hash),
      latest: input.latest ?? false,
      oldest: input.oldest ?? false,
      outputPath: "",
      metadataOnly: input.metadataOnly ?? false,
      maxBytes: toBigIntInteger(input.maxBytes, "maxBytes", 0),
      chunkSize: input.chunkSize ?? 524288,
      raw: input.raw ?? true,
      extract: input.extract ?? false,
      showGraph: false,
      graphDepth: 1,
      verbose: false,
      includeContent: input.includeContent ?? true,
      acceptCompressed: false,
      graphLimit: 0,
      version: toBigIntInteger(input.version, "version", 0),
    }
    const envelope = await this.send(
      {
        case: "getRequest",
        value: create(GetRequestSchema, getRequest),
      },
      options,
    )
    return this.extract<GetResponse>(envelope, "getResponse")
  }

  async graphQuery(
    input: GraphQueryInput,
    options?: RequestOptions,
  ): Promise<GraphQueryResponse> {
    const request: GraphQueryRequest = create(GraphQueryRequestSchema, {
      documentHash: input.documentHash ?? "",
      documentName: input.documentName ?? "",
      snapshotId: input.snapshotId ?? "",
      nodeId: toBigIntInteger(input.nodeId, "nodeId", -1),
      listByType: input.listByType ?? false,
      nodeType: input.nodeType ?? "",
      nodeKey: input.nodeKey ?? "",
      listTypes: input.listTypes ?? false,
      listRelations: input.listRelations ?? false,
      searchMode: input.searchMode ?? false,
      searchPattern: input.searchPattern ?? "",
      relationFilters: input.relationFilters ?? [],
      maxDepth: input.maxDepth ?? 1,
      maxResults: input.maxResults ?? 200,
      maxResultsPerDepth: input.maxResultsPerDepth ?? 100,
      reverseTraversal: input.reverseTraversal ?? false,
      isolatedMode: input.isolatedMode ?? false,
      isolatedRelation: input.isolatedRelation ?? "",
      scopeToSnapshot: input.scopeToSnapshot ?? "",
      offset: input.offset ?? 0,
      limit: input.limit ?? 100,
      includeEdgeProperties: input.includeEdgeProperties ?? false,
      includeNodeProperties: input.includeNodeProperties ?? false,
      hydrateFully: input.hydrateFully ?? true,
      scopePathPrefix: input.scopePathPrefix ?? "",
      sessionId: input.sessionId ?? "",
    })
    const envelope = await this.send({ case: "graphQueryRequest", value: request }, options)
    return this.extract<GraphQueryResponse>(envelope, "graphQueryResponse")
  }

  async graphLink(
    input: GraphLinkInput,
    options?: RequestOptions,
  ): Promise<GraphLinkResponse> {
    const request: GraphLinkRequest = create(GraphLinkRequestSchema, {
      src: input.src,
      dst: input.dst,
      relation: input.relation,
      weight: input.weight ?? 1.0,
      ns: input.ns ?? "",
      note: input.note ?? "",
      properties: toKvPairs(input.properties),
      cwd: input.cwd ?? "",
    })
    try {
      const envelope = await this.send({ case: "graphLinkRequest", value: request }, options)
      return this.extract<GraphLinkResponse>(envelope, "graphLinkResponse")
    } catch (error) {
      if (error instanceof DaemonError && error.isUnsupportedWireMessage()) {
        throw new DaemonError({
          code: error.code,
          message: `YAMS daemon does not support GraphLink (upgrade YAMS): ${error.message}`,
          detailsJson: error.detailsJson,
          retryAfterMs: error.retryAfterMs,
          retryReason: error.retryReason,
        })
      }
      throw error
    }
  }

  async graphUnlink(
    input: GraphUnlinkInput,
    options?: RequestOptions,
  ): Promise<GraphUnlinkResponse> {
    const request: GraphUnlinkRequest = create(GraphUnlinkRequestSchema, {
      src: input.src,
      dst: input.dst,
      relation: input.relation,
      ns: input.ns,
      dryRun: input.dryRun ?? false,
      cwd: input.cwd ?? "",
    })
    try {
      const envelope = await this.send({ case: "graphUnlinkRequest", value: request }, options)
      return this.extract<GraphUnlinkResponse>(envelope, "graphUnlinkResponse")
    } catch (error) {
      if (error instanceof DaemonError && error.isUnsupportedWireMessage()) {
        throw new DaemonError({
          code: error.code,
          message: `YAMS daemon does not support GraphUnlink (upgrade YAMS): ${error.message}`,
          detailsJson: error.detailsJson,
          retryAfterMs: error.retryAfterMs,
          retryReason: error.retryReason,
        })
      }
      throw error
    }
  }
}

export type {
  AddDocumentResponse,
  CatResponse,
  GetResponse,
  GraphLinkResponse,
  GraphQueryResponse,
  GraphUnlinkResponse,
  GrepResponse,
  ListResponse,
  PongResponse,
  SearchResponse,
  StatusResponse,
  UpdateDocumentResponse,
}
