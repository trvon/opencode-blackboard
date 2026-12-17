/**
 * YAMS Blackboard plugin for OpenCode V2.
 *
 * The plugin talks directly to the local YAMS daemon over its protobuf/socket
 * IPC transport. Blackboard entities are stored as YAMS documents whose
 * immutable content carries identity/body and whose mutable fields live in
 * metadata updated with CAS.
 */

import { createHash, randomUUID } from "node:crypto"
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

/**
 * Resolve a stable instance ID across plugin reloads/restarts. Explicit
 * configuration wins; otherwise persist an ID in OpenCode plugin storage and
 * fall back to a workspace-derived ID when storage is unavailable.
 */
async function resolveStoredInstanceId(
  ctx: Plugin.Context,
  directory: string,
): Promise<string | undefined> {
  const storage = (
    ctx as {
      storage?: {
        get?: (key: string) => Promise<unknown>
        set?: (key: string, value: unknown) => Promise<void>
      }
    }
  ).storage
  if (typeof storage?.get !== "function" || typeof storage?.set !== "function") {
    return undefined
  }
  const digest = createHash("sha256")
    .update(`yams-blackboard:${directory}`)
    .digest("hex")
    .slice(0, 32)
  const key = `instanceId:${digest}`
  try {
    const existing = await storage.get(key)
    if (typeof existing === "string" && existing) return existing
    const generated = randomUUID()
    await storage.set(key, generated)
    return generated
  } catch {
    return undefined
  }
}

export async function resolveInstanceId(
  ctx: Plugin.Context,
  configured?: string,
): Promise<string> {
  if (configured) return configured
  const directory = ctx.location?.directory ?? process.cwd()
  const stored = await resolveStoredInstanceId(ctx, directory)
  if (stored) return stored
  const digest = createHash("sha256")
    .update(`yams-blackboard:${directory}`)
    .digest("hex")
    .slice(0, 32)
  return `dir-${digest}`
}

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
    const instanceId = await resolveInstanceId(ctx, options.instanceId)
    const blackboard = new YamsBlackboard(client, {
      defaultScope: options.defaultScope,
      instanceId,
      workspaceCwd: ctx.location?.directory,
    })
    const state = {}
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
