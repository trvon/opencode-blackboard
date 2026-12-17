import { z } from "zod"

import {
  getCurrentContextId,
  setCurrentContextId,
  type BlackboardRuntime,
  type BlackboardToolEditor,
} from "../tool_runtime.js"

export function registerContextTools(
  editor: BlackboardToolEditor,
  runtime: BlackboardRuntime,
): void {
  const { blackboard, state } = runtime
  editor.add({
      name: "bb_create_context",
      description:
        "Create a new context to group related findings and tasks together",
      input: z.object({
        id: z.string().min(1).describe("Context identifier (e.g., 'security-audit-2025')"),
        name: z.string().min(1).describe("Human-readable name"),
        description: z.string().optional().describe("What this context is about"),
        set_current: z
          .boolean()
          .optional()
          .describe("Set as current context (default: true)"),
      }),
      async execute(args, context) {
        const created = await blackboard.createContext(
          args.id,
          args.name,
          args.description,
        )
        if (args.set_current !== false) {
          setCurrentContextId(state, context.sessionID, created.id)
        }
        return {
          content: `Context created: ${created.id}
Name: ${created.name}
${created.description ? `Description: ${created.description}` : ""}
${args.set_current !== false ? "(Set as current context)" : ""}`,
        }
      },
    })

    editor.add({
      name: "bb_get_context_summary",
      description: "Get a summary of a context including findings, tasks, and agents",
      input: z.object({
        context_id: z
          .string()
          .optional()
          .describe("Context ID (defaults to current)"),
      }),
      async execute(args, context) {
        const contextId =
          args.context_id || getCurrentContextId(state, context.sessionID) || "default"
        return { content: await blackboard.getContextSummary(contextId) }
      },
    })

    editor.add({
      name: "bb_set_context",
      description: "Set the current working context for findings and tasks",
      input: z.object({
        context_id: z.string().min(1).describe("Context ID to set as current"),
      }),
      async execute(args, context) {
        setCurrentContextId(state, context.sessionID, args.context_id)
        return { content: `Current context set to: ${args.context_id}` }
      },
    })
}
