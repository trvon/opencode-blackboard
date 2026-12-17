import type { Plugin } from "@opencode/plugin"

export interface FakePluginHarnessOptions {
  onSynthetic?: (input: any) => Promise<void> | void
  subscribe?: (options: any) => AsyncIterable<any>
  generateText?: (input: any, options?: any) => Promise<{ text: string }>
}

export interface FakePluginHarness {
  ctx: Plugin.Context
  tools: Map<string, any>
  hooks: Map<string, (event: any) => Promise<void> | void>
  hookCallbacks: Map<string, Array<(event: any) => Promise<void> | void>>
  toolHooks: Map<string, Array<(event: any) => Promise<void> | void>>
  permissionHooks: Map<string, Array<(event: any) => Promise<void> | void>>
  runToolHook: (name: string, event: any) => Promise<void>
  runPermissionHook: (name: string, event: any) => Promise<void>
  disposed: { tool: boolean; hook: boolean }
  syntheticCalls: any[]
  eventSubscriptions: any[]
  generateCalls: any[]
  transformCalls: number
}

export function createFakePluginContext(
  options: Record<string, unknown> = {},
  controls: FakePluginHarnessOptions = {},
): FakePluginHarness {
  const tools = new Map<string, any>()
  const hooks = new Map<string, (event: any) => Promise<void> | void>()
  const hookCallbacks = new Map<string, Array<(event: any) => Promise<void> | void>>()
  const toolHooks = new Map<string, Array<(event: any) => Promise<void> | void>>()
  const permissionHooks = new Map<string, Array<(event: any) => Promise<void> | void>>()
  const disposed = { tool: false, hook: false }
  const syntheticCalls: any[] = []
  const eventSubscriptions: any[] = []
  const generateCalls: any[] = []
  let transformCalls = 0

  const rebuildSessionHook = (name: string) => {
    const callbacks = hookCallbacks.get(name)
    if (!callbacks || callbacks.length === 0) {
      hookCallbacks.delete(name)
      hooks.delete(name)
      return
    }
    hooks.set(name, async (event: any) => {
      for (const callback of [...callbacks]) await callback(event)
    })
  }

  const editor = {
    list: () => [...tools.values()],
    get: (id: string) => tools.get(id),
    namespace: () => {},
    add: (tool: any) => {
      tools.set(tool.name, tool)
    },
    update: (id: string, update: (tool: any) => void) => {
      const tool = tools.get(id)
      if (tool) update(tool)
    },
    remove: (id: string) => {
      tools.delete(id)
    },
  }
  const ctx = {
    options,
    location: { directory: "/tmp/opencode-blackboard-test" },
    tool: {
      transform: async (callback: (editor: unknown) => void) => {
        transformCalls += 1
        callback(editor)
        return {
          dispose: async () => {
            disposed.tool = true
          },
        }
      },
      hook: async (name: string, callback: (event: any) => Promise<void> | void) => {
        const list = toolHooks.get(name) ?? []
        list.push(callback)
        toolHooks.set(name, list)
        return {
          dispose: async () => {
            const current = toolHooks.get(name)
            if (!current) return
            const index = current.indexOf(callback)
            if (index >= 0) current.splice(index, 1)
            if (current.length === 0) toolHooks.delete(name)
          },
        }
      },
    },
    experimental: {
      generate: {
        text: async (input: any, requestOptions?: any) => {
          generateCalls.push(input)
          if (controls.generateText) return controls.generateText(input, requestOptions)
          return { text: `fake response for: ${String(input.prompt).slice(0, 40)}` }
        },
      },
    },
    permission: {
      hook: async (name: string, callback: (event: any) => Promise<void> | void) => {
        const list = permissionHooks.get(name) ?? []
        list.push(callback)
        permissionHooks.set(name, list)
        return {
          dispose: async () => {
            const current = permissionHooks.get(name)
            if (!current) return
            const index = current.indexOf(callback)
            if (index >= 0) current.splice(index, 1)
            if (current.length === 0) permissionHooks.delete(name)
          },
        }
      },
    },
    session: {
      hook: async (name: string, callback: (event: any) => Promise<void> | void) => {
        const list = hookCallbacks.get(name) ?? []
        list.push(callback)
        hookCallbacks.set(name, list)
        rebuildSessionHook(name)
        return {
          dispose: async () => {
            disposed.hook = true
            const current = hookCallbacks.get(name)
            if (!current) return
            const index = current.indexOf(callback)
            if (index >= 0) current.splice(index, 1)
            if (current.length === 0) hookCallbacks.delete(name)
            rebuildSessionHook(name)
          },
        }
      },
      synthetic: async (input: any) => {
        await controls.onSynthetic?.(input)
        syntheticCalls.push(input)
        return { id: `msg_${syntheticCalls.length}` }
      },
    },
    event: {
      subscribe: (subscriptionOptions?: any) => {
        eventSubscriptions.push(subscriptionOptions)
        if (controls.subscribe) return controls.subscribe(subscriptionOptions)
        return (async function* () {
          // Test harness exposes no server event stream by default.
        })()
      },
    },
  } as unknown as Plugin.Context
  return {
    ctx,
    tools,
    hooks,
    hookCallbacks,
    toolHooks,
    permissionHooks,
    async runToolHook(name: string, event: any) {
      for (const callback of [...(toolHooks.get(name) ?? [])]) {
        await callback(event)
      }
    },
    async runPermissionHook(name: string, event: any) {
      for (const callback of [...(permissionHooks.get(name) ?? [])]) {
        await callback(event)
      }
    },
    disposed,
    syntheticCalls,
    eventSubscriptions,
    generateCalls,
    get transformCalls() {
      return transformCalls
    },
  }
}
