/**
 * RLM/recurse configuration adapted from trvon/pi-recurse v0.1.7 (MIT License).
 * Copyright (c) 2026 trevon. See THIRD_PARTY_NOTICES.md.
 */

export interface ModelSpec {
  providerID: string
  id: string
  variant?: string
}

export const WORKER_SYSTEM_PROMPT =
  "You answer one question about the text inside <context>. Use only that text, not prior knowledge. " +
  "Support each claim with a short exact quote and its file path when the context names files. " +
  "If the context does not contain the answer, reply exactly NONE. " +
  "Reply with the answer only: no preamble, no restating the question, no description of your process."

export type RecurseExposure = "both" | "codemode" | "direct"

export interface RecurseConfig {
  worker?: ModelSpec
  workerSystemPrompt?: string
  concurrency: number
  maxCalls?: number
  maxPromptChars: number
  maxLoadBytes: number
  maxLoadFiles: number
  maxSessionBytes: number
  maxHandles: number
  maxDepth: number
  childModel?: ModelSpec
  childTimeoutMs: number
  childConcurrency: number
  childMaxTurns: number
  advisor?: ModelSpec
  advisorMaxCalls?: number
  advisorMaxPromptChars: number
  steer: boolean
  exposure: RecurseExposure
}

export const DEFAULT_RECURSE_CONFIG: RecurseConfig = {
  worker: undefined,
  workerSystemPrompt: WORKER_SYSTEM_PROMPT,
  concurrency: 2,
  maxCalls: undefined,
  maxPromptChars: 200_000,
  maxLoadBytes: 64 * 1024 * 1024,
  maxLoadFiles: 5000,
  maxSessionBytes: 128 * 1024 * 1024,
  maxHandles: 64,
  maxDepth: 2,
  childModel: undefined,
  childTimeoutMs: 600_000,
  childConcurrency: 1,
  childMaxTurns: 8,
  advisor: undefined,
  advisorMaxCalls: undefined,
  advisorMaxPromptChars: 200_000,
  steer: true,
  exposure: "both",
}

const MODEL_KEYS = ["worker", "childModel", "advisor"] as const
const INTEGER_KEYS = {
  concurrency: 1,
  maxPromptChars: 1000,
  maxLoadBytes: 1024,
  maxLoadFiles: 1,
  maxSessionBytes: 1024,
  maxHandles: 1,
  maxDepth: 0,
  childTimeoutMs: 1000,
  childConcurrency: 1,
  childMaxTurns: 1,
  advisorMaxPromptChars: 1000,
} as const
const MAX_TIMEOUT_MS = 2 ** 31 - 1
const KNOWN_KEYS = new Set([
  ...MODEL_KEYS,
  "workerSystemPrompt",
  "concurrency",
  "maxCalls",
  "maxPromptChars",
  "maxLoadBytes",
  "maxLoadFiles",
  "maxSessionBytes",
  "maxHandles",
  "maxDepth",
  "childTimeoutMs",
  "childConcurrency",
  "childMaxTurns",
  "advisorMaxCalls",
  "advisorMaxPromptChars",
  "steer",
  "exposure",
])

export function parseModelSpecString(spec: string | undefined | null): ModelSpec | undefined {
  if (!spec) return undefined
  const input = spec.trim()
  if (!input) return undefined
  const slash = input.indexOf("/")
  if (slash <= 0 || slash === input.length - 1) return undefined
  const providerID = input.slice(0, slash)
  const hash = input.indexOf("#", slash + 1)
  const id = input.slice(slash + 1, hash === -1 ? undefined : hash)
  const variant = hash === -1 ? undefined : input.slice(hash + 1)
  if (
    !providerID.trim() ||
    providerID.includes("#") ||
    !id.trim() ||
    (variant !== undefined && (!variant.trim() || variant.includes("#")))
  ) {
    return undefined
  }
  return {
    providerID: providerID.trim(),
    id: id.trim(),
    ...(variant !== undefined ? { variant: variant.trim() } : {}),
  }
}

export function parseModelSpec(raw: unknown, key: string): ModelSpec | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined
  if (typeof raw === "string") {
    const parsed = parseModelSpecString(raw)
    if (!parsed) {
      throw new Error(
        `yams-blackboard recurse option "${key}" must look like "provider/model#variant" (or null)`,
      )
    }
    return parsed
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`yams-blackboard recurse option "${key}" must be "provider/model" or a Model.Ref object`)
  }
  const record = raw as Record<string, unknown>
  const providerID = record.providerID ?? record.provider
  const id = record.id ?? record.modelID ?? record.model
  const variant = record.variant
  if (typeof providerID !== "string" || !providerID.trim()) {
    throw new Error(`yams-blackboard recurse option "${key}.providerID" must be a non-empty string`)
  }
  if (typeof id !== "string" || !id.trim()) {
    throw new Error(`yams-blackboard recurse option "${key}.id" must be a non-empty string`)
  }
  if (
    variant !== undefined &&
    variant !== null &&
    (typeof variant !== "string" || !variant.trim())
  ) {
    throw new Error(`yams-blackboard recurse option "${key}.variant" must be a non-empty string`)
  }
  return {
    providerID,
    id,
    ...(typeof variant === "string" ? { variant } : {}),
  }
}

function readInteger(
  raw: unknown,
  key: string,
  fallback: number,
  min: number,
  max = Number.MAX_SAFE_INTEGER,
): number {
  if (raw === undefined || raw === null) return fallback
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < min || raw > max) {
    throw new Error(
      `yams-blackboard recurse option "${key}" must be an integer from ${min} to ${max}`,
    )
  }
  return raw
}

function readOptionalCap(raw: unknown, key: string): number | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) {
    throw new Error(`yams-blackboard recurse option "${key}" must be an integer >= 1 (or null)`)
  }
  return raw
}

export function parseRecurseOptions(raw: unknown): RecurseConfig {
  if (raw === undefined || raw === null) return { ...DEFAULT_RECURSE_CONFIG }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error('yams-blackboard option "recurse" must be an object')
  }
  const record = raw as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (!KNOWN_KEYS.has(key)) {
      throw new Error(`yams-blackboard recurse option "${key}" is not supported`)
    }
  }
  const config: RecurseConfig = { ...DEFAULT_RECURSE_CONFIG }
  for (const key of MODEL_KEYS) {
    if (key in record) {
      const parsed = parseModelSpec(record[key], key)
      config[key] = parsed
    }
  }
  for (const [key, min] of Object.entries(INTEGER_KEYS)) {
    if (key in record) {
      const max = key === "childTimeoutMs" ? MAX_TIMEOUT_MS : Number.MAX_SAFE_INTEGER
      ;(config as unknown as Record<string, unknown>)[key] = readInteger(
        record[key],
        key,
        (config as unknown as Record<string, number>)[key]!,
        min,
        max,
      )
    }
  }
  if ("maxCalls" in record) config.maxCalls = readOptionalCap(record.maxCalls, "maxCalls")
  if ("advisorMaxCalls" in record) {
    config.advisorMaxCalls = readOptionalCap(record.advisorMaxCalls, "advisorMaxCalls")
  }
  if ("workerSystemPrompt" in record) {
    const value = record.workerSystemPrompt
    if (value === null) config.workerSystemPrompt = undefined
    else if (typeof value === "string") config.workerSystemPrompt = value
    else {
      throw new Error(
        'yams-blackboard recurse option "workerSystemPrompt" must be a string (or null)',
      )
    }
  }
  if ("steer" in record) {
    if (typeof record.steer !== "boolean") {
      throw new Error('yams-blackboard recurse option "steer" must be a boolean')
    }
    config.steer = record.steer
  }
  if ("exposure" in record) {
    if (
      record.exposure !== "both" &&
      record.exposure !== "codemode" &&
      record.exposure !== "direct"
    ) {
      throw new Error(
        'yams-blackboard recurse option "exposure" must be "both", "codemode", or "direct"',
      )
    }
    config.exposure = record.exposure
  }
  return config
}

export function modelLabel(model: ModelSpec | undefined): string {
  return model
    ? `${model.providerID}/${model.id}${model.variant ? `#${model.variant}` : ""}`
    : "session-default"
}
