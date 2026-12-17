/**
 * Resolve the YAMS daemon socket path with the same precedence as the YAMS
 * runtime (`src/config/config_helpers.cpp`):
 *
 *   1. `YAMS_DAEMON_SOCKET` / `YAMS_DAEMON_SOCKET_PATH`
 *   2. `daemon.socket_path` in YAMS `config.toml`
 *   3. platform default (root, XDG runtime, per-uid tmp)
 */

import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

export interface SocketPathOptions {
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  homeDir?: string
  uid?: number
}

function nonEmpty(value: string | undefined): string | undefined {
  return value !== undefined && value.length > 0 ? value : undefined
}

export function expandTilde(value: string, env: NodeJS.ProcessEnv, homeDir?: string): string {
  if (value === "~") {
    return nonEmpty(env.HOME) ?? homeDir ?? os.homedir()
  }
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return path.join(nonEmpty(env.HOME) ?? homeDir ?? os.homedir(), value.slice(2))
  }
  return value
}

/** Config file path using YAMS' alias resolution. */
export function resolveConfigPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  homeDir?: string,
): string {
  const compatibility = nonEmpty(env.YAMS_CONFIG_PATH)
  if (compatibility) {
    const expanded = expandTilde(compatibility, env, homeDir)
    try {
      if (fs.existsSync(expanded)) return expanded
    } catch {
      // fall through to the canonical config path
    }
  }
  const canonical = nonEmpty(env.YAMS_CONFIG)
  if (canonical) return expandTilde(canonical, env, homeDir)

  const home = nonEmpty(env.HOME) ?? homeDir ?? os.homedir()
  if (platform === "win32") {
    const appData = nonEmpty(env.APPDATA)
    return path.join(appData ?? path.join(home, "AppData", "Roaming"), "yams", "config.toml")
  }
  const xdgConfig = nonEmpty(env.XDG_CONFIG_HOME)
  return path.join(xdgConfig ?? path.join(home, ".config"), "yams", "config.toml")
}

function stripTomlComment(value: string): string {
  let single = false
  let double = false
  let escaped = false
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]!
    if (double) {
      if (escaped) {
        escaped = false
      } else if (ch === "\\") {
        escaped = true
      } else if (ch === '"') {
        double = false
      }
      continue
    }
    if (single) {
      if (ch === "'") single = false
      continue
    }
    if (ch === '"') double = true
    else if (ch === "'") single = true
    else if (ch === "#") return value.slice(0, i).trim()
  }
  return value.trim()
}

function parseTomlString(value: string): string | undefined {
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return value.slice(1, -1)
  }
  if (!value.startsWith('"') || !value.endsWith('"') || value.length < 2) {
    return undefined
  }
  const inner = value.slice(1, -1)
  let out = ""
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!
    if (ch !== "\\") {
      out += ch
      continue
    }
    const next = inner[++i]
    if (next === undefined) return undefined
    switch (next) {
      case '"':
        out += '"'
        break
      case "\\":
        out += "\\"
        break
      case "n":
        out += "\n"
        break
      case "r":
        out += "\r"
        break
      case "t":
        out += "\t"
        break
      default:
        return undefined
    }
  }
  return out
}

/** Parse `daemon.socket_path` from a YAMS TOML config. */
export function parseDaemonSocketPathFromConfig(text: string): string | undefined {
  let inDaemonSection = false
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith("#")) continue
    if (line.startsWith("[[")) {
      inDaemonSection = false
      continue
    }
    if (line.startsWith("[")) {
      const close = line.indexOf("]")
      if (close === -1) continue
      inDaemonSection = line.slice(1, close).trim() === "daemon"
      continue
    }
    if (!inDaemonSection) continue
    const equals = line.indexOf("=")
    if (equals === -1 || line.slice(0, equals).trim() !== "socket_path") continue
    const value = line.slice(equals + 1).trim()
    if (!value) continue
    const rhs = stripTomlComment(value)
    if (!rhs) return undefined
    const parsed = parseTomlString(rhs)
    if (parsed !== undefined) return parsed
  }
  return undefined
}

function directoryWritable(dir: string): boolean {
  try {
    const stat = fs.statSync(dir)
    if (!stat.isDirectory()) return false
    fs.accessSync(dir, fs.constants.W_OK)
    return true
  } catch {
    return false
  }
}

/** Platform default socket path, matching `resolve_default_socket_path`. */
export function defaultSocketPath(
  options: SocketPathOptions = {},
): string {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const uid = options.uid ?? (typeof process.getuid === "function" ? process.getuid() : 0)

  if (platform === "win32") {
    const localAppData = nonEmpty(env.LOCALAPPDATA)
    if (localAppData) {
      const runtimeDir = path.join(localAppData, "yams")
      if (directoryWritable(runtimeDir)) {
        return path.join(runtimeDir, "yams-daemon.sock")
      }
    }
    return path.join(os.tmpdir(), "yams-daemon.sock")
  }

  if (uid === 0) return "/var/run/yams-daemon.sock"

  const xdgRuntime = nonEmpty(env.XDG_RUNTIME_DIR)
  if (xdgRuntime && directoryWritable(xdgRuntime)) {
    return path.join(xdgRuntime, "yams-daemon.sock")
  }
  return path.join("/tmp", `yams-daemon-${uid}.sock`)
}

/** Resolve the daemon socket path with explicit overrides first. */
export function resolveSocketPath(
  override?: string,
  options: SocketPathOptions = {},
): string {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const home = options.homeDir

  if (override && override.length > 0) {
    return expandTilde(override, env, home)
  }

  const canonical = nonEmpty(env.YAMS_DAEMON_SOCKET)
  const compatibility = nonEmpty(env.YAMS_DAEMON_SOCKET_PATH)
  const normalizedCanonical = canonical ? path.normalize(expandTilde(canonical, env, home)) : undefined
  const normalizedCompatibility = compatibility
    ? path.normalize(expandTilde(compatibility, env, home))
    : undefined
  if (
    normalizedCanonical &&
    normalizedCompatibility &&
    normalizedCanonical !== normalizedCompatibility
  ) {
    throw new Error(
      `Conflicting runtime path aliases YAMS_DAEMON_SOCKET='${canonical}' and YAMS_DAEMON_SOCKET_PATH='${compatibility}'`,
    )
  }
  if (normalizedCanonical) return normalizedCanonical
  if (normalizedCompatibility) return normalizedCompatibility

  const configPath = resolveConfigPath(env, platform, home)
  try {
    const text = fs.readFileSync(configPath, "utf8")
    const configured = parseDaemonSocketPathFromConfig(text)
    if (configured) return expandTilde(configured, env, home)
  } catch {
    // Missing or unreadable config falls back to the platform default.
  }

  return defaultSocketPath(options)
}
