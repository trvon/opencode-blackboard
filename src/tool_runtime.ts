import type { Plugin } from "@opencode/plugin"

import type { YamsBlackboard } from "./blackboard.js"
import type { ControllerRuntime } from "./controllers/runtime.js"
import type { RecurseRuntime } from "./recurse/runtime.js"

export type BlackboardToolEditor = Parameters<
  Parameters<Plugin.Context["tool"]["transform"]>[0]
>[0]

export interface BlackboardToolState {
  /** Current context ID keyed by OpenCode session ID. */
  currentContextBySession?: Map<string, string>
}

export function sessionStateKey(sessionID: unknown): string {
  return sessionID === undefined || sessionID === null ? "default" : String(sessionID)
}

export function getCurrentContextId(
  state: BlackboardToolState,
  sessionID: unknown,
): string | undefined {
  return state.currentContextBySession?.get(sessionStateKey(sessionID))
}

export function setCurrentContextId(
  state: BlackboardToolState,
  sessionID: unknown,
  contextId: string,
): void {
  const key = sessionStateKey(sessionID)
  if (!state.currentContextBySession) state.currentContextBySession = new Map()
  state.currentContextBySession.set(key, contextId)
}

export interface BlackboardRuntime {
  blackboard: YamsBlackboard
  state: BlackboardToolState
  controllers: ControllerRuntime
  recurse: RecurseRuntime
}
