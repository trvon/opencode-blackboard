import { z } from "zod"

import type { BlackboardRuntime, BlackboardToolEditor } from "../tool_runtime.js"
import { TaskType } from "../types.js"

export function registerSearchTools(
  editor: BlackboardToolEditor,
  runtime: BlackboardRuntime,
): void {
  const { blackboard } = runtime
  editor.add({
      name: "bb_search_tasks",
      description:
        "Search tasks using natural language. Uses semantic search to find relevant tasks. Searches across all instances/sessions by default.",
      input: z.object({
        query: z.string().min(1).describe("Natural language search query"),
        type: TaskType.optional().describe("Limit to specific task type"),
        instance_id: z
          .string()
          .optional()
          .describe("Filter by specific instance ID (omit to search across all instances)"),
        limit: z.number().int().positive().optional().describe("Max results (default: 10)"),
      }),
      async execute(args) {
        const tasks = await blackboard.searchTasks(args.query, {
          type: args.type,
          instance_id: args.instance_id,
          limit: args.limit ?? 10,
        })
        if (tasks.length === 0) return { content: "No tasks match the search." }
        return {
          content: tasks
            .map(
              (task) =>
                `[${task.id}] P${task.priority} ${task.type.toUpperCase()} | ${task.title}
  Status: ${task.status} | Created: ${task.created_by}${task.assigned_to ? ` | Assigned: ${task.assigned_to}` : ""}
  ${task.description ? task.description.slice(0, 200) + (task.description.length > 200 ? "..." : "") : ""}`,
            )
            .join("\n\n"),
        }
      },
    })

    editor.add({
      name: "bb_search",
      description:
        "Unified semantic search across all blackboard entities (findings and tasks). Returns results classified by type. Searches across all instances/sessions by default.",
      input: z.object({
        query: z.string().min(1).describe("Natural language search query"),
        instance_id: z
          .string()
          .optional()
          .describe("Filter by specific instance ID (omit to search across all instances)"),
        limit: z.number().int().positive().optional().describe("Max results (default: 20)"),
      }),
      async execute(args) {
        const results = await blackboard.search(args.query, {
          instance_id: args.instance_id,
          limit: args.limit ?? 20,
        })
        const output: string[] = []
        if (results.findings.length > 0) {
          output.push("### Findings")
          output.push(
            results.findings
              .map(
                (finding) =>
                  `[${finding.id}] ${finding.topic.toUpperCase()} | ${finding.title}
  ${finding.content.slice(0, 150)}${finding.content.length > 150 ? "..." : ""}`,
              )
              .join("\n\n"),
          )
        }
        if (results.tasks.length > 0) {
          output.push("\n### Tasks")
          output.push(
            results.tasks
              .map(
                (task) =>
                  `[${task.id}] P${task.priority} ${task.type.toUpperCase()} | ${task.title}
  Status: ${task.status}`,
              )
              .join("\n\n"),
          )
        }
        if (output.length === 0) return { content: "No results match the search." }
        return { content: output.join("\n") }
      },
    })

    editor.add({
      name: "bb_grep",
      description:
        "Search blackboard content using regex/pattern matching. Searches across finding and task content across all instances/sessions by default.",
      input: z.object({
        pattern: z.string().min(1).describe("Regex pattern to search for"),
        entity: z.enum(["finding", "task"]).optional().describe("Limit to findings or tasks"),
        instance_id: z
          .string()
          .optional()
          .describe("Filter by specific instance ID (omit to search across all instances)"),
        limit: z.number().int().positive().optional().describe("Max results (default: 50)"),
      }),
      async execute(args) {
        const results = await blackboard.grep(args.pattern, {
          entity: args.entity,
          instance_id: args.instance_id,
          limit: args.limit ?? 50,
        })
        if (results.length === 0) return { content: "No matches found." }
        return {
          content: results
            .map(
              (result) =>
                `**${result.name}**\n${result.matches
                  .slice(0, 5)
                  .map((line) => `  ${line}`)
                  .join("\n")}${result.matches.length > 5 ? `\n  ... and ${result.matches.length - 5} more matches` : ""}`,
            )
            .join("\n\n"),
        }
      },
    })
}
