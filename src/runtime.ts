import type { Plugin } from "@opencode/plugin"

import type { YamsBlackboard } from "./blackboard.js"
import { ControllerRuntime } from "./controllers/runtime.js"
import { DEFAULT_RECURSE_CONFIG, type RecurseConfig } from "./recurse/config.js"
import { RecurseRuntime } from "./recurse/runtime.js"
import { registerAgentTools } from "./tools/agents.js"
import { registerContextTools } from "./tools/context.js"
import { registerControllerTools } from "./tools/controllers.js"
import { registerFindingTools } from "./tools/findings.js"
import { registerRecurseTools } from "./tools/recurse.js"
import { registerSearchTools } from "./tools/search.js"
import { registerSubscriptionTools } from "./tools/subscriptions.js"
import { registerTaskTools } from "./tools/tasks.js"
import { registerUtilityTools } from "./tools/utility.js"
import { getCurrentContextId, type BlackboardToolState } from "./tool_runtime.js"

export async function registerBlackboardPlugin(
  ctx: Plugin.Context,
  blackboard: YamsBlackboard,
  state: BlackboardToolState = {},
  recurseConfig: RecurseConfig = DEFAULT_RECURSE_CONFIG,
): Promise<() => Promise<void>> {
  const controllers = new ControllerRuntime(ctx, blackboard)
  await controllers.start()
  const recurse = new RecurseRuntime(ctx, { config: recurseConfig })
  await recurse.start()
  const runtime = { blackboard, state, controllers, recurse }
  const toolRegistration = await ctx.tool.transform((editor) => {
    registerAgentTools(editor, runtime)
    registerFindingTools(editor, runtime)
    registerTaskTools(editor, runtime)
    registerSearchTools(editor, runtime)
    registerContextTools(editor, runtime)
    registerUtilityTools(editor, runtime)
    registerSubscriptionTools(editor, runtime)
    registerControllerTools(editor, runtime)
    registerRecurseTools(editor, recurse)
  })

  const hookRegistration = await ctx.session.hook("compaction", async (event) => {
    try {
      await blackboard.archiveSessionFindings(event.sessionID)
    } catch {
      // Compaction should proceed even if session archiving is unavailable.
    }
    try {
      const contextId = getCurrentContextId(state, event.sessionID) ?? "default"
      const { markdown, manifest } = await blackboard.getContextSummaryWithManifest(contextId)
      event.system.push({
        type: "text",
        text: `${markdown}\n\n<!-- BLACKBOARD_MANIFEST:${JSON.stringify(manifest)} -->`,
      })
    } catch {
      // Silent failure: plugin errors must not block compaction.
    }
  })

  return async () => {
    try {
      await controllers.stop()
    } finally {
      try {
        await recurse.stop()
      } finally {
        try {
          await hookRegistration.dispose()
        } finally {
          await toolRegistration.dispose()
        }
      }
    }
  }
}
