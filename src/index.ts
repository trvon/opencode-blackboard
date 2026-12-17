/**
 * YAMS Blackboard plugin for OpenCode V2.
 *
 * The plugin talks directly to the local YAMS daemon over its protobuf/socket
 * IPC transport. Blackboard entities are stored as YAMS documents whose
 * immutable content carries identity/body and whose mutable fields live in
 * metadata updated with CAS.
 */

import { Plugin } from "@opencode/plugin"

import { YamsDaemonClient } from "./daemon/client.js"
import { parsePluginOptions } from "./plugin_options.js"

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

export const YamsBlackboardPlugin = Plugin.define({
  id: "yams-blackboard",
  setup(ctx) {
    const options = parsePluginOptions(ctx.options)
    // The connection is opened lazily on first use so OpenCode can load the
    // plugin before the YAMS daemon is running.
    const client = new YamsDaemonClient({
      socketPath: options.socketPath,
      requestTimeoutMs: options.requestTimeoutMs,
      connectTimeoutMs: options.connectTimeoutMs,
    })
    return () => {
      client.dispose()
    }
  },
})

export default YamsBlackboardPlugin
