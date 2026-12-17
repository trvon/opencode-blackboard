import type { PluginOptions } from "@opencode/plugin"

import {
  DEFAULT_CONNECT_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
} from "./daemon/client.js"
import { type RecurseConfig, parseRecurseOptions } from "./recurse/config.js"

export interface YamsBlackboardPluginOptions {
  socketPath?: string
  requestTimeoutMs: number
  connectTimeoutMs: number
  defaultScope: "session" | "persistent"
  instanceId?: string
  recurse: RecurseConfig
}

function readPositiveNumber(raw: unknown, key: string, fallback: number): number {
  if (raw === undefined || raw === null) return fallback
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
    throw new Error(`yams-blackboard option "${key}" must be a positive number`)
  }
  return raw
}

export function parsePluginOptions(options: PluginOptions | undefined): YamsBlackboardPluginOptions {
  const socketPath = options?.socketPath
  if (
    socketPath !== undefined &&
    socketPath !== null &&
    (typeof socketPath !== "string" || socketPath.length === 0)
  ) {
    throw new Error('yams-blackboard option "socketPath" must be a non-empty string')
  }

  const scope = options?.defaultScope
  if (
    scope !== undefined &&
    scope !== null &&
    scope !== "session" &&
    scope !== "persistent"
  ) {
    throw new Error('yams-blackboard option "defaultScope" must be "session" or "persistent"')
  }

  const instanceId = options?.instanceId
  if (
    instanceId !== undefined &&
    instanceId !== null &&
    (typeof instanceId !== "string" || instanceId.length === 0)
  ) {
    throw new Error('yams-blackboard option "instanceId" must be a non-empty string')
  }

  return {
    socketPath: typeof socketPath === "string" ? socketPath : undefined,
    requestTimeoutMs: readPositiveNumber(
      options?.requestTimeoutMs,
      "requestTimeoutMs",
      DEFAULT_REQUEST_TIMEOUT_MS,
    ),
    connectTimeoutMs: readPositiveNumber(
      options?.connectTimeoutMs,
      "connectTimeoutMs",
      DEFAULT_CONNECT_TIMEOUT_MS,
    ),
    defaultScope: scope === "session" ? "session" : "persistent",
    instanceId: typeof instanceId === "string" ? instanceId : undefined,
    recurse: parseRecurseOptions(options?.recurse),
  }
}
