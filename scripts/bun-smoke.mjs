import assert from "node:assert/strict"

import { YamsBlackboardPlugin, resolveInstanceId } from "../dist/index.js"

const tools = new Map()
const hooks = new Map()
const permissionHooks = new Map()
const storage = new Map()

const ctx = {
  options: {},
  location: { directory: "/tmp/opencode-blackboard-bun-smoke" },
  storage: {
    async get(key) {
      return storage.get(key)
    },
    async set(key, value) {
      storage.set(key, value)
    },
    async remove(key) {
      storage.delete(key)
    },
    async scan(options) {
      const entries = [...storage.entries()]
        .filter(([key]) => key.startsWith(options?.prefix ?? ""))
        .map(([key, value]) => ({ key, value }))
      return { entries }
    },
  },
  tool: {
    async transform(callback) {
      const editor = {
        list: () => [...tools.values()],
        get: (id) => tools.get(id),
        namespace() {},
        add(tool) {
          tools.set(tool.name, tool)
        },
        update() {},
        remove(id) {
          tools.delete(id)
        },
      }
      callback(editor)
      return { async dispose() {} }
    },
    async hook(name, callback) {
      permissionHooks.set(`tool:${name}`, callback)
      return { async dispose() {} }
    },
  },
  permission: {
    async hook(name, callback) {
      permissionHooks.set(`permission:${name}`, callback)
      return { async dispose() {} }
    },
  },
  session: {
    async hook(name, callback) {
      hooks.set(name, callback)
      return { async dispose() {} }
    },
    async synthetic() {
      return { id: "smoke" }
    },
  },
  event: {
    subscribe() {
      return (async function* () {})()
    },
  },
}

const firstId = await resolveInstanceId(ctx)
const secondId = await resolveInstanceId(ctx)
assert.equal(firstId, secondId)

const cleanup = await YamsBlackboardPlugin.setup(ctx)
assert.equal(typeof cleanup, "function")
assert.ok(tools.has("bb_rlm_load"), "bb_rlm_load should be registered")
assert.ok(tools.has("bb_loop_create"), "bb_loop_create should be registered")
assert.ok(tools.has("bb_link"), "bb_link should be registered")
assert.ok(hooks.has("compaction"), "compaction hook should be registered")
await cleanup()
assert.equal(storage.size, 1)
assert.equal([...storage.values()][0], firstId)
console.log(`Bun smoke OK: ${tools.size} tools registered`)
