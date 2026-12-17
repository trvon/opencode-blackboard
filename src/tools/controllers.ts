import { z } from "zod"

import type { BlackboardRuntime, BlackboardToolEditor } from "../tool_runtime.js"

export function registerControllerTools(
  editor: BlackboardToolEditor,
  runtime: BlackboardRuntime,
): void {
  const controllers = runtime.controllers

  editor.add({
    name: "bb_loop_create",
    description:
      "Create a durable blackboard loop. Dynamic goals wake the owning session when idle until updated; cron/interval and OpenCode event loops wake the session on schedule/event. State is stored in YAMS with CAS.",
    input: z.object({
      prompt: z.string().min(1).describe("Instructions to deliver on each wake"),
      trigger: z.enum(["dynamic", "cron", "event"]).describe("Loop trigger type"),
      schedule: z
        .string()
        .optional()
        .describe("Interval (5m, 2h, 1d) or 5-field cron expression for cron loops"),
      event_type: z
        .string()
        .optional()
        .describe("OpenCode event type for event loops (e.g. session.idle or a tool event)"),
      recurring: z
        .boolean()
        .optional()
        .describe("Repeat after firing (default: true; cron/event one-shot if false)"),
      max_fires: z.number().int().positive().optional().describe("Maximum fires before retirement"),
      expires_in: z
        .string()
        .optional()
        .describe("Lifetime such as 7d, 12h, 30m (default: 7d)"),
      state: z.string().optional().describe("Initial dynamic goal state"),
      metrics: z.string().optional().describe("Initial dynamic goal metrics"),
      session_id: z.string().optional().describe("Owning session (defaults to current)"),
    }),
    async execute(args, context) {
      const sessionId = args.session_id || String(context.sessionID ?? "")
      const loop = await controllers.createLoop(args, sessionId)
      return { content: controllers.loopView(loop) }
    },
  })

  editor.add({
    name: "bb_loop_list",
    description: "List durable blackboard loops and their state, fire counts, and next wake.",
    input: z.object({
      status: z.string().optional().describe("Filter by status (active, paused, completed, expired)"),
      session_id: z
        .string()
        .optional()
        .describe("Owning session (defaults to current session)"),
    }),
    async execute(args, context) {
      const sessionId = args.session_id || String(context.sessionID ?? "")
      const loops = await controllers.listLoops({ status: args.status, session_id: sessionId })
      if (loops.length === 0) return { content: "No loops found." }
      return { content: loops.map((loop) => controllers.loopView(loop)).join("\n\n---\n\n") }
    },
  })

  editor.add({
    name: "bb_loop_update",
    description:
      "Update a dynamic goal loop: continue with optional saved state/metrics/next_interval, pause for a blocker, or complete it.",
    input: z.object({
      id: z.string().min(1).describe("Loop ID"),
      status: z.enum(["continue", "paused", "completed"]).describe("Next dynamic loop state"),
      state: z.string().optional().describe("Progress state to persist"),
      metrics: z.string().optional().describe("Optional metrics/progress details"),
      next_interval: z
        .string()
        .optional()
        .describe("Delay before the next wake (e.g. 3m); omit to wake when idle"),
    }),
    async execute(args) {
      const loop = await controllers.updateLoop(args)
      return { content: controllers.loopView(loop) }
    },
  })

  editor.add({
    name: "bb_loop_delete",
    description: "Pause or delete a blackboard loop.",
    input: z.object({
      id: z.string().min(1).describe("Loop ID"),
      action: z.enum(["pause", "delete"]).optional().describe("Default: delete"),
    }),
    async execute(args) {
      await controllers.deleteLoop(args.id, args.action ?? "delete")
      return {
        content:
          args.action === "pause"
            ? `Loop ${args.id} paused.`
            : `Loop ${args.id} deleted.`,
      }
    },
  })

  editor.add({
    name: "bb_workflow_create",
    description:
      "Create a durable YAMS-backed workflow state machine. The definition is JSON with version 1, initialState, and states (prompt, on outcomes, optional task/maxAttempts/terminal/loop).",
    input: z.object({
      goal: z.string().min(1).describe("Workflow goal"),
      definition: z
        .string()
        .min(1)
        .describe("Workflow definition as JSON string (version 1, initialState, states)"),
      max_fires: z.number().int().positive().optional().describe("Workflow-wide fire cap"),
      expires_in: z.string().optional().describe("Lifetime such as 7d, 12h (default: 7d)"),
      session_id: z.string().optional().describe("Owning session (defaults to current)"),
    }),
    async execute(args, context) {
      const sessionId = args.session_id || String(context.sessionID ?? "")
      const workflow = await controllers.createWorkflow(args, sessionId)
      return { content: controllers.workflowView(workflow) }
    },
  })

  editor.add({
    name: "bb_workflow_list",
    description: "List durable blackboard workflows with current state, lease, outcomes, and evidence.",
    input: z.object({
      status: z.string().optional().describe("Filter by status (active, paused, completed, expired)"),
      session_id: z
        .string()
        .optional()
        .describe("Owning session (defaults to current session)"),
    }),
    async execute(args, context) {
      const sessionId = args.session_id || String(context.sessionID ?? "")
      const workflows = await controllers.listWorkflows({ status: args.status, session_id: sessionId })
      if (workflows.length === 0) return { content: "No workflows found." }
      return {
        content: workflows.map((workflow) => controllers.workflowView(workflow)).join("\n\n---\n\n"),
      }
    },
  })

  editor.add({
    name: "bb_workflow_delete",
    description: "Pause or delete a blackboard workflow.",
    input: z.object({
      id: z.string().min(1).describe("Workflow ID"),
      action: z.enum(["pause", "delete"]).optional().describe("Default: delete"),
    }),
    async execute(args) {
      await controllers.deleteWorkflow(args.id, args.action ?? "delete")
      return {
        content:
          args.action === "pause"
            ? `Workflow ${args.id} paused.`
            : `Workflow ${args.id} deleted.`,
      }
    },
  })

  editor.add({
    name: "bb_workflow_claim",
    description:
      "Claim or renew the active workflow execution lease for the current session. Call before bb_workflow_transition when execution is unowned or your lease expired.",
    input: z.object({
      id: z.string().min(1).describe("Workflow ID"),
    }),
    async execute(args, context) {
      const workflow = await controllers.claimWorkflow(args.id, String(context.sessionID ?? ""))
      return { content: controllers.workflowView(workflow) }
    },
  })

  editor.add({
    name: "bb_workflow_transition",
    description:
      "Advance a workflow by a declared outcome with evidence. Requires the current session's active lease; records evidence and activates the destination state/execution atomically via CAS.",
    input: z.object({
      id: z.string().min(1).describe("Workflow ID"),
      outcome: z.string().min(1).describe("Declared outcome from the current state"),
      evidence: z.string().optional().describe("Evidence supporting the outcome (bounded)"),
    }),
    async execute(args, context) {
      const workflow = await controllers.transitionWorkflow(
        args.id,
        { outcome: args.outcome, evidence: args.evidence },
        String(context.sessionID ?? ""),
      )
      return { content: controllers.workflowView(workflow) }
    },
  })

  editor.add({
    name: "bb_workflow_revise",
    description:
      "Apply typed workflow revision changes with exact definition revision, state, and transition-sequence CAS. Operations: add_state, revise_state, redirect_transition, reissue_state. Prior definitions are retained as immutable workflow_revision docs.",
    input: z.object({
      id: z.string().min(1).describe("Workflow ID"),
      expected_revision: z.number().int().positive().describe("Current definition revision"),
      expected_state: z.string().min(1).describe("Current state ID"),
      expected_transition_seq: z.number().int().nonnegative().describe("Current transition sequence"),
      reason: z.string().min(1).describe("Why the workflow definition is being revised"),
      changes: z
        .string()
        .min(1)
        .describe("JSON array of typed revision operations"),
    }),
    async execute(args, context) {
      const workflow = await controllers.reviseWorkflow(
        args,
        String(context.sessionID ?? ""),
      )
      return { content: controllers.workflowView(workflow) }
    },
  })
}
