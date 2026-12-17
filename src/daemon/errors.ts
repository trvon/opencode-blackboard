/**
 * Errors and YAMS daemon error-code mapping.
 *
 * Numeric codes mirror `ErrorCode` in `include/yams/core/types.h`. Keeping the
 * names here lets tool output explain daemon failures without leaking raw
 * integers to the model.
 */

export const DaemonErrorCode = {
  Success: 0,
  FileNotFound: 1,
  PermissionDenied: 2,
  CorruptedData: 3,
  StorageFull: 4,
  InvalidArgument: 5,
  NetworkError: 6,
  DatabaseError: 7,
  HashMismatch: 8,
  ChunkNotFound: 9,
  ManifestInvalid: 10,
  TransactionFailed: 11,
  OperationCancelled: 12,
  OperationInProgress: 13,
  InvalidOperation: 14,
  InvalidState: 15,
  InvalidData: 16,
  InternalError: 17,
  NotFound: 18,
  NotSupported: 19,
  CompressionError: 20,
  Timeout: 21,
  TransactionAborted: 22,
  ResourceExhausted: 23,
  SystemShutdown: 24,
  ValidationError: 25,
  WriteError: 26,
  NotInitialized: 27,
  NotImplemented: 28,
  InvalidPath: 29,
  ResourceBusy: 30,
  IOError: 31,
  SerializationError: 32,
  DataCorruption: 33,
  RateLimited: 34,
  Unauthorized: 35,
  Conflict: 36,
  Unknown: 37,
} as const

export type DaemonErrorCodeName = keyof typeof DaemonErrorCode

const ERROR_CODE_NAMES: readonly DaemonErrorCodeName[] = [
  "Success",
  "FileNotFound",
  "PermissionDenied",
  "CorruptedData",
  "StorageFull",
  "InvalidArgument",
  "NetworkError",
  "DatabaseError",
  "HashMismatch",
  "ChunkNotFound",
  "ManifestInvalid",
  "TransactionFailed",
  "OperationCancelled",
  "OperationInProgress",
  "InvalidOperation",
  "InvalidState",
  "InvalidData",
  "InternalError",
  "NotFound",
  "NotSupported",
  "CompressionError",
  "Timeout",
  "TransactionAborted",
  "ResourceExhausted",
  "SystemShutdown",
  "ValidationError",
  "WriteError",
  "NotInitialized",
  "NotImplemented",
  "InvalidPath",
  "ResourceBusy",
  "IOError",
  "SerializationError",
  "DataCorruption",
  "RateLimited",
  "Unauthorized",
  "Conflict",
  "Unknown",
]

export function daemonErrorCodeName(code: number): string {
  return ERROR_CODE_NAMES[code] ?? `Unknown(${code})`
}

export interface DaemonErrorInit {
  code: number
  message: string
  detailsJson?: string
  retryAfterMs?: number
  retryReason?: string
}

/** An error response returned by the YAMS daemon. */
export class DaemonError extends Error {
  readonly code: number
  readonly codeName: string
  readonly detailsJson?: string
  readonly retryAfterMs?: number
  readonly retryReason?: string

  constructor(init: DaemonErrorInit) {
    super(init.message)
    this.name = "DaemonError"
    this.code = init.code
    this.codeName = daemonErrorCodeName(init.code)
    this.detailsJson = init.detailsJson
    this.retryAfterMs = init.retryAfterMs
    this.retryReason = init.retryReason
  }

  is(code: number): boolean {
    return this.code === code
  }

  /**
   * Older daemons decode unknown Envelope oneofs as an empty payload and
   * return InvalidData with this exact message.
   */
  isUnsupportedWireMessage(): boolean {
    return (
      this.code === DaemonErrorCode.InvalidData &&
      this.message.includes("Unsupported or empty Envelope payload")
    )
  }
}

/** The local daemon socket could not be reached or was disconnected. */
export class DaemonConnectionError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = "DaemonConnectionError"
  }
}

/** A request did not receive a response before its deadline. */
export class RequestTimeoutError extends Error {
  readonly requestId: bigint
  readonly timeoutMs: number

  constructor(requestId: bigint, timeoutMs: number) {
    super(`Request ${requestId} timed out after ${timeoutMs}ms`)
    this.name = "RequestTimeoutError"
    this.requestId = requestId
    this.timeoutMs = timeoutMs
  }
}

/** Framing or protobuf data on the socket was invalid. */
export class ProtocolError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = "ProtocolError"
  }
}
