import { z } from "zod"

import {
  getCurrentContextId,
  type BlackboardRuntime,
  type BlackboardToolEditor,
} from "../tool_runtime.js"
import { ArtifactSchema, TaskPriority, TaskStatus, TaskType } from "../types.js"

export function registerTaskTools(
  editor: BlackboardToolEditor,
  runtime: BlackboardRuntime,
): void {
  const { blackboard, state } = runtime
  editor.add({
      name: "bb_create_task",
      description:
        "Create a new task on the blackboard for agents to claim and work on",
      input: z.object({
        title: z.string().min(1).max(200).describe("What needs to be done"),
        description: z.string().optional().describe("Detailed requirements"),
        type: TaskType.describe(
          "Kind of task: analysis, fix, review, test, research, synthesis",
        ),
        priority: TaskPriority.optional().describe(
          "0=critical, 1=high, 2=medium, 3=low, 4=backlog",
        ),
        created_by: z.string().min(1).describe("Your agent ID"),
        depends_on: z
          .array(z.string())
          .optional()
          .describe("Task IDs that must complete first"),
        context_id: z.string().optional().describe("Group with related tasks"),
      }),
      async execute(args, context) {
        const task = await blackboard.createTask({
          title: args.title,
          description: args.description,
          type: args.type,
          priority: args.priority ?? 2,
          created_by: args.created_by,
          depends_on: args.depends_on,
          context_id: args.context_id || getCurrentContextId(state, context.sessionID),
        })
        return {
          content: `Task created: ${task.id}
Title: ${task.title}
Type: ${task.type}
Priority: ${task.priority}
Status: ${task.status}
${task.depends_on?.length ? `Depends on: ${task.depends_on.join(", ")}` : ""}`,
        }
      },
    })

    editor.add({
      name: "bb_get_ready_tasks",
      description:
        "Get tasks that are ready to work on (pending, no unmet dependencies). Use this to find work.",
      input: z.object({
        limit: z.number().int().positive().optional().describe("Max results"),
      }),
      async execute(args) {
        const tasks = (await blackboard.getReadyTasks()).slice(0, args.limit || 10)
        if (tasks.length === 0) return { content: "No tasks ready to work on." }
        return {
          content: tasks
            .map(
              (task) =>
                `[${task.id}] P${task.priority} ${task.type.toUpperCase()} | ${task.title}
  Created by: ${task.created_by}
  ${task.description ? `Description: ${task.description.slice(0, 100)}...` : ""}`,
            )
            .join("\n\n"),
        }
      },
    })

    editor.add({
      name: "bb_claim_task",
      description: "Claim a pending task to work on it",
      input: z.object({
        task_id: z.string().min(1).describe("The task ID to claim"),
        agent_id: z.string().min(1).describe("Your agent ID"),
      }),
      async execute(args) {
        const task = await blackboard.claimTask(args.task_id, args.agent_id)
        if (!task) {
          return {
            content: `Failed to claim task ${args.task_id}. It may not exist or is already claimed.`,
          }
        }
        return {
          content: `Task claimed: ${task.id}
Title: ${task.title}
Assigned to: ${task.assigned_to}
Status: ${task.status}`,
        }
      },
    })

    editor.add({
      name: "bb_update_task",
      description:
        "Update the status, findings, or artifacts of a task you're working on",
      input: z.object({
        task_id: z.string().min(1).describe("The task ID"),
        status: TaskStatus.optional().describe(
          "New status: working, blocked, review, completed",
        ),
        error: z.string().optional().describe("Error message if blocked/failed"),
        findings: z
          .array(z.string())
          .optional()
          .describe("Finding IDs to associate with this task"),
        artifacts: z
          .array(ArtifactSchema)
          .optional()
          .describe("Artifacts produced by this task (files, data, reports)"),
      }),
      async execute(args) {
        const updates: Parameters<typeof blackboard.updateTask>[1] = {}
        if (args.status !== undefined) updates.status = args.status
        if (args.error !== undefined) updates.error = args.error
        if (args.findings !== undefined) updates.findings = args.findings
        if (args.artifacts !== undefined) updates.artifacts = args.artifacts
        const task = await blackboard.updateTask(args.task_id, updates)
        if (!task) return { content: `Task not found: ${args.task_id}` }
        return {
          content: `Task ${task.id} updated to status: ${task.status}${args.findings?.length ? `\nAssociated findings: ${args.findings.join(", ")}` : ""}${args.artifacts?.length ? `\nAttached ${args.artifacts.length} artifact(s)` : ""}`,
        }
      },
    })

    editor.add({
      name: "bb_complete_task",
      description: "Mark a task as completed, optionally with findings or artifacts",
      input: z.object({
        task_id: z.string().min(1).describe("The task ID"),
        findings: z
          .array(z.string())
          .optional()
          .describe("Finding IDs produced by this task"),
        artifacts: z
          .array(ArtifactSchema)
          .optional()
          .describe("Artifacts produced by this task (files, data, reports)"),
      }),
      async execute(args) {
        const task = await blackboard.completeTask(args.task_id, {
          findings: args.findings,
          artifacts: args.artifacts,
        })
        if (!task) return { content: `Task not found: ${args.task_id}` }
        return {
          content: `Task completed: ${task.id}
Title: ${task.title}${args.findings?.length ? `\nFindings: ${args.findings.join(", ")}` : ""}${args.artifacts?.length ? `\nArtifacts: ${args.artifacts.map((artifact) => artifact.name).join(", ")}` : ""}`,
        }
      },
    })

    editor.add({
      name: "bb_fail_task",
      description: "Mark a task as failed with an error message",
      input: z.object({
        task_id: z.string().min(1).describe("The task ID"),
        error: z.string().min(1).describe("What went wrong"),
      }),
      async execute(args) {
        const task = await blackboard.failTask(args.task_id, args.error)
        if (!task) return { content: `Task not found: ${args.task_id}` }
        return {
          content: `Task failed: ${task.id}\nError: ${args.error}`,
        }
      },
    })

    editor.add({
      name: "bb_query_tasks",
      description:
        "Query tasks by type, status, priority, or assignee. Searches across all instances/sessions by default.",
      input: z.object({
        type: TaskType.optional().describe("Filter by task type"),
        status: TaskStatus.optional().describe("Filter by status"),
        priority: TaskPriority.optional().describe("Filter by priority"),
        created_by: z.string().optional().describe("Filter by creator"),
        assigned_to: z.string().optional().describe("Filter by assignee"),
        context_id: z.string().optional().describe("Filter by context"),
        instance_id: z
          .string()
          .optional()
          .describe("Filter by specific instance ID (omit to search across all instances)"),
        limit: z.number().int().positive().optional().describe("Max results"),
      }),
      async execute(args, context) {
        const tasks = await blackboard.queryTasks({
          type: args.type,
          status: args.status,
          priority: args.priority,
          created_by: args.created_by,
          assigned_to: args.assigned_to,
          context_id: args.context_id || getCurrentContextId(state, context.sessionID),
          instance_id: args.instance_id,
          limit: args.limit ?? 20,
          offset: 0,
        })
        if (tasks.length === 0) return { content: "No tasks match the query." }
        return {
          content: tasks
            .map(
              (task) =>
                `[${task.id}] P${task.priority} ${task.type} | ${task.title}
  Status: ${task.status} | Created: ${task.created_by}${task.assigned_to ? ` | Assigned: ${task.assigned_to}` : ""}`,
            )
            .join("\n\n"),
        }
      },
    })
}
