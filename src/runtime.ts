import type { Plugin } from "@opencode/plugin"

import type { YamsBlackboard } from "./blackboard.js"
import { registerAgentTools } from "./tools/agents.js"
import { registerContextTools } from "./tools/context.js"
import { registerFindingTools } from "./tools/findings.js"
import { registerSearchTools } from "./tools/search.js"
import { registerSubscriptionTools } from "./tools/subscriptions.js"
import { registerTaskTools } from "./tools/tasks.js"
import { registerUtilityTools } from "./tools/utility.js"
import type { BlackboardToolState } from "./tool_runtime.js"

export async function registerBlackboardPlugin(
  ctx: Plugin.Context,
  blackboard: YamsBlackboard,
  state: BlackboardToolState = {},
): Promise<() => Promise<void>> {
  const runtime = { blackboard, state }
  const toolRegistration = await ctx.tool.transform((editor) => {
    registerAgentTools(editor, runtime)
    registerFindingTools(editor, runtime)
    registerTaskTools(editor, runtime)
    registerSearchTools(editor, runtime)
    registerContextTools(editor, runtime)
    registerUtilityTools(editor, runtime)
    registerSubscriptionTools(editor, runtime)
  })

  const hookRegistration = await ctx.session.hook("compaction", async (event) => {
    try {
      await blackboard.archiveSessionFindings(event.sessionID)
    } catch {
      // Compaction should proceed even if session archiving is unavailable.
    }
    try {
      const contextId = state.currentContextId ?? "default"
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
      await hookRegistration.dispose()
    } finally {
      await toolRegistration.dispose()
    }
  }
}
