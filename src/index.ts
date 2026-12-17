/**
 * YAMS Blackboard plugin for OpenCode V2.
 *
 * The plugin talks directly to the local YAMS daemon over its protobuf/socket
 * IPC transport. Blackboard entities are stored as YAMS documents whose
 * immutable content carries identity/body and whose mutable fields live in
 * metadata updated with CAS.
 */

import { Plugin } from "@opencode/plugin"

import { YamsBlackboard } from "./blackboard.js"
import { YamsDaemonClient } from "./daemon/client.js"
import { parsePluginOptions } from "./plugin_options.js"
import { registerBlackboardPlugin } from "./runtime.js"

export { YamsDaemonClient } from "./daemon/client.js"
export type {
  AddDocumentInput,
  GetDocumentInput,
  GraphLinkInput,
  GraphQueryInput,
  GraphUnlinkInput,
  GrepDocumentsInput,
  ListDocumentsInput,
  RequestOptions,
  SearchDocumentsInput,
  UpdateDocumentInput,
  YamsDaemonClientOptions,
} from "./daemon/client.js"
export {
  DaemonConnectionError,
  DaemonError,
  DaemonErrorCode,
  ProtocolError,
  RequestTimeoutError,
  daemonErrorCodeName,
} from "./daemon/errors.js"
export { resolveSocketPath, resolveConfigPath, parseDaemonSocketPathFromConfig } from "./daemon/socket_path.js"
export { parsePluginOptions } from "./plugin_options.js"
export type { YamsBlackboardPluginOptions } from "./plugin_options.js"
export {
  DEFAULT_RECURSE_CONFIG,
  WORKER_SYSTEM_PROMPT,
  parseModelSpec,
  parseModelSpecString,
  parseRecurseOptions,
} from "./recurse/config.js"
export type { ModelSpec, RecurseConfig, RecurseExposure } from "./recurse/config.js"
export { HandleStore } from "./recurse/handles.js"
export { Advisor, parseVerdict } from "./recurse/advisor.js"
export { Worker, openCodeWorkerRuntime } from "./recurse/worker.js"
export {
  CHILD_SYSTEM_PROMPT,
  InProcessChildRunner,
  OpenCodeChildRunner,
  READ_ONLY_CHILD_PERMISSIONS,
  childPrompt,
  extractLastAssistantAnswer,
  validatePermissionRuleset,
} from "./recurse/child.js"
export type { ChildRequest, ChildResult, ChildRunner } from "./recurse/child.js"
export type { WorkerRuntime, QueryInput, QueryResult } from "./recurse/worker.js"
export { JobStore, MAX_JOBS } from "./recurse/jobs.js"
export { RecurseRuntime } from "./recurse/runtime.js"
export { YamsBlackboard, BLACKBOARD_GRAPH_NS } from "./blackboard.js"
export type { YamsBlackboardOptions } from "./blackboard.js"
export { registerBlackboardPlugin } from "./runtime.js"
export type { BlackboardToolState } from "./tool_runtime.js"

export const YamsBlackboardPlugin = Plugin.define({
  id: "yams-blackboard",
  async setup(ctx) {
    const options = parsePluginOptions(ctx.options)
    // The connection is opened lazily on first use so OpenCode can load the
    // plugin before the YAMS daemon is running.
    const client = new YamsDaemonClient({
      socketPath: options.socketPath,
      requestTimeoutMs: options.requestTimeoutMs,
      connectTimeoutMs: options.connectTimeoutMs,
    })
    const blackboard = new YamsBlackboard(client, {
      defaultScope: options.defaultScope,
      instanceId: options.instanceId,
      workspaceCwd: ctx.location?.directory,
    })
    const state: { currentContextId?: string } = {}
    const disposeRegistrations = await registerBlackboardPlugin(
      ctx,
      blackboard,
      state,
      options.recurse,
    )
    return async () => {
      try {
        await disposeRegistrations()
      } finally {
        client.dispose()
      }
    }
  },
})

export default YamsBlackboardPlugin
