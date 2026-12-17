import type { Plugin } from "@opencode/plugin"

export interface FakePluginHarnessOptions {
  onSynthetic?: (input: any) => Promise<void> | void
  subscribe?: (options: any) => AsyncIterable<any>
}

export interface FakePluginHarness {
  ctx: Plugin.Context
  tools: Map<string, any>
  hooks: Map<string, (event: any) => Promise<void> | void>
  disposed: { tool: boolean; hook: boolean }
  syntheticCalls: any[]
  eventSubscriptions: any[]
  transformCalls: number
}

export function createFakePluginContext(
  options: Record<string, unknown> = {},
  controls: FakePluginHarnessOptions = {},
): FakePluginHarness {
  const tools = new Map<string, any>()
  const hooks = new Map<string, (event: any) => Promise<void> | void>()
  const disposed = { tool: false, hook: false }
  const syntheticCalls: any[] = []
  const eventSubscriptions: any[] = []
  let transformCalls = 0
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
    },
    session: {
      hook: async (name: string, callback: (event: any) => Promise<void> | void) => {
        hooks.set(name, callback)
        return {
          dispose: async () => {
            disposed.hook = true
            if (hooks.get(name) === callback) hooks.delete(name)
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
    disposed,
    syntheticCalls,
    eventSubscriptions,
    get transformCalls() {
      return transformCalls
    },
  }
}
