import test from "node:test"
import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

import {
  defaultSocketPath,
  parseDaemonSocketPathFromConfig,
  resolveConfigPath,
  resolveSocketPath,
} from "../src/daemon/socket_path.js"

test("parses daemon.socket_path only from the daemon section", () => {
  const text = `
[daemon]
# comment
socket_path = "/tmp/quoted path.sock" # trailing comment

[core]
socket_path = "/tmp/ignored.sock"
`
  assert.equal(parseDaemonSocketPathFromConfig(text), "/tmp/quoted path.sock")
  assert.equal(
    parseDaemonSocketPathFromConfig("[daemon]\nsocket_path = '~/yams.sock'\n"),
    "~/yams.sock",
  )
  assert.equal(parseDaemonSocketPathFromConfig("[other]\nsocket_path = '/tmp/no.sock'\n"), undefined)
  assert.equal(
    parseDaemonSocketPathFromConfig(
      "[daemon]\n[[plugins]]\nsocket_path = '/tmp/no.sock'\n",
    ),
    undefined,
  )
})

test("socket path precedence: override, env alias, config, platform default", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "yams-bb-path-"))
  try {
    const configDir = path.join(root, "cfg")
    fs.mkdirSync(configDir)
    const configPath = path.join(configDir, "config.toml")
    fs.writeFileSync(configPath, "[daemon]\nsocket_path = \"/tmp/from-config.sock\"\n")

    const env = {
      YAMS_CONFIG: configPath,
      HOME: root,
    }
    assert.equal(resolveSocketPath("/tmp/override.sock", { env, platform: "linux" }), "/tmp/override.sock")
    assert.equal(
      resolveSocketPath(undefined, {
        env: { ...env, YAMS_DAEMON_SOCKET: "/tmp/from-env.sock" },
        platform: "linux",
      }),
      "/tmp/from-env.sock",
    )
    assert.equal(
      resolveSocketPath(undefined, {
        env: { ...env, YAMS_DAEMON_SOCKET_PATH: "~/from-compat.sock" },
        platform: "linux",
      }),
      path.join(root, "from-compat.sock"),
    )
    assert.equal(resolveSocketPath(undefined, { env, platform: "linux" }), "/tmp/from-config.sock")
    assert.throws(
      () =>
        resolveSocketPath(undefined, {
          env: {
            ...env,
            YAMS_DAEMON_SOCKET: "/tmp/a.sock",
            YAMS_DAEMON_SOCKET_PATH: "/tmp/b.sock",
          },
          platform: "linux",
        }),
      /Conflicting runtime path aliases/,
    )
    assert.equal(
      resolveSocketPath(undefined, {
        env: { HOME: root, XDG_CONFIG_HOME: path.join(root, "missing") },
        platform: "linux",
        uid: 4321,
      }),
      "/tmp/yams-daemon-4321.sock",
    )
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("YAMS_CONFIG_PATH takes effect only when it exists", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "yams-bb-config-"))
  try {
    const compat = path.join(root, "compat.toml")
    fs.writeFileSync(compat, "[daemon]\nsocket_path = '/tmp/compat.sock'\n")
    assert.equal(
      resolveConfigPath({ YAMS_CONFIG_PATH: compat, YAMS_CONFIG: "/tmp/other.toml" }, "linux", root),
      compat,
    )
    assert.equal(
      resolveConfigPath(
        { YAMS_CONFIG_PATH: path.join(root, "missing.toml"), YAMS_CONFIG: "/tmp/other.toml" },
        "linux",
        root,
      ),
      "/tmp/other.toml",
    )
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("platform default socket path matches YAMS root/XDG/tmp rules", () => {
  assert.equal(defaultSocketPath({ env: {}, platform: "linux", uid: 0 }), "/var/run/yams-daemon.sock")
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), "yams-bb-runtime-"))
  try {
    assert.equal(
      defaultSocketPath({ env: { XDG_RUNTIME_DIR: runtime }, platform: "linux", uid: 1000 }),
      path.join(runtime, "yams-daemon.sock"),
    )
  } finally {
    fs.rmSync(runtime, { recursive: true, force: true })
  }
  assert.equal(
    defaultSocketPath({ env: {}, platform: "linux", uid: 1000 }),
    "/tmp/yams-daemon-1000.sock",
  )
})
