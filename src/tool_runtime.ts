import type { Plugin } from "@opencode/plugin"

import type { YamsBlackboard } from "./blackboard.js"
import type { ControllerRuntime } from "./controllers/runtime.js"
import type { RecurseRuntime } from "./recurse/runtime.js"

export type BlackboardToolEditor = Parameters<
  Parameters<Plugin.Context["tool"]["transform"]>[0]
>[0]

export interface BlackboardToolState {
  currentContextId?: string
}

export interface BlackboardRuntime {
  blackboard: YamsBlackboard
  state: BlackboardToolState
  controllers: ControllerRuntime
  recurse: RecurseRuntime
}
