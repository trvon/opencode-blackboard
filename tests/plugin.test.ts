import test from "node:test"
import assert from "node:assert/strict"

import defaultPlugin, {
  DEFAULT_RECURSE_CONFIG,
  YamsBlackboardPlugin,
  parsePluginOptions,
} from "../src/index.js"
import { createFakePluginContext } from "./helpers/fake_plugin_context.js"

test("plugin exposes a V2 Plugin.define definition with cleanup", async () => {
  assert.equal(YamsBlackboardPlugin, defaultPlugin)
  assert.equal(YamsBlackboardPlugin.id, "yams-blackboard")
  assert.equal(typeof YamsBlackboardPlugin.setup, "function")
  const harness = createFakePluginContext({
    socketPath: "/tmp/yams-test.sock",
    defaultScope: "session",
  })
  const cleanup = await YamsBlackboardPlugin.setup(harness.ctx)
  assert.equal(typeof cleanup, "function")
  assert.ok(harness.tools.size >= 30)
  assert.ok(harness.hooks.has("compaction"))
  assert.equal(harness.transformCalls, 1)
  assert.equal(harness.disposed.tool, false)
  assert.equal(harness.disposed.hook, false)
  await cleanup?.()
  assert.equal(harness.disposed.tool, true)
  assert.equal(harness.disposed.hook, true)
})

test("plugin options validate types and defaults", () => {
  assert.deepEqual(parsePluginOptions(undefined), {
    socketPath: undefined,
    requestTimeoutMs: 30000,
    connectTimeoutMs: 5000,
    defaultScope: "persistent",
    instanceId: undefined,
    recurse: DEFAULT_RECURSE_CONFIG,
  })
  assert.equal(parsePluginOptions({ defaultScope: "session" }).defaultScope, "session")
  assert.throws(() => parsePluginOptions({ socketPath: "" }), /socketPath/)
  assert.throws(() => parsePluginOptions({ requestTimeoutMs: 0 }), /requestTimeoutMs/)
  assert.throws(() => parsePluginOptions({ defaultScope: "global" }), /defaultScope/)
})
