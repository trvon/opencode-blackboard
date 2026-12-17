import type { Plugin } from "@opencode/plugin"

export interface FakePluginHarness {
  ctx: Plugin.Context
  tools: Map<string, any>
  hooks: Map<string, (event: any) => Promise<void> | void>
  disposed: { tool: boolean; hook: boolean }
  transformCalls: number
}

export function createFakePluginContext(
  options: Record<string, unknown> = {},
): FakePluginHarness {
  const tools = new Map<string, any>()
  const hooks = new Map<string, (event: any) => Promise<void> | void>()
  const disposed = { tool: false, hook: false }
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
            hooks.delete(name)
          },
        }
      },
    },
  } as unknown as Plugin.Context
  return {
    ctx,
    tools,
    hooks,
    disposed,
    get transformCalls() {
      return transformCalls
    },
  }
}
