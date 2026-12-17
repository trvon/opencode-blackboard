import test from "node:test"
import assert from "node:assert/strict"

import defaultPlugin, { YamsBlackboardPlugin, parsePluginOptions } from "../src/index.js"

test("plugin exposes a V2 Plugin.define definition with cleanup", async () => {
  assert.equal(YamsBlackboardPlugin, defaultPlugin)
  assert.equal(YamsBlackboardPlugin.id, "yams-blackboard")
  assert.equal(typeof YamsBlackboardPlugin.setup, "function")
  const cleanup = await YamsBlackboardPlugin.setup({
    options: { socketPath: "/tmp/yams-test.sock", defaultScope: "session" },
  } as any)
  assert.equal(typeof cleanup, "function")
  await cleanup?.()
})

test("plugin options validate types and defaults", () => {
  assert.deepEqual(parsePluginOptions(undefined), {
    socketPath: undefined,
    requestTimeoutMs: 30000,
    connectTimeoutMs: 5000,
    defaultScope: "persistent",
    instanceId: undefined,
  })
  assert.equal(parsePluginOptions({ defaultScope: "session" }).defaultScope, "session")
  assert.throws(() => parsePluginOptions({ socketPath: "" }), /socketPath/)
  assert.throws(() => parsePluginOptions({ requestTimeoutMs: 0 }), /requestTimeoutMs/)
  assert.throws(() => parsePluginOptions({ defaultScope: "global" }), /defaultScope/)
})
