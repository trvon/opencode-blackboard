import { z } from "zod"

import type { BlackboardRuntime, BlackboardToolEditor } from "../tool_runtime.js"

export function registerUtilityTools(
  editor: BlackboardToolEditor,
  runtime: BlackboardRuntime,
): void {
  const { blackboard } = runtime
  editor.add({
      name: "bb_recent_activity",
      description: "Get recent findings and task updates across all topics",
      input: z.object({
        limit: z.number().int().positive().optional().describe("Max items (default: 10)"),
      }),
      async execute(args) {
        const limit = args.limit || 10
        const [findings, tasks] = await Promise.all([
          blackboard.queryFindings({ limit, offset: 0 }),
          blackboard.queryTasks({ limit, offset: 0 }),
        ])
        const output: string[] = ["## Recent Activity\n"]
        if (findings.length > 0) {
          output.push("### Findings")
          output.push(
            findings
              .map(
                (finding) =>
                  `- [${finding.topic}] ${finding.title} (${finding.agent_id})`,
              )
              .join("\n"),
          )
        }
        if (tasks.length > 0) {
          output.push("\n### Tasks")
          output.push(
            tasks
              .map((task) => `- [${task.status}] ${task.title} (${task.type})`)
              .join("\n"),
          )
        }
        return { content: output.join("\n") }
      },
    })

    editor.add({
      name: "bb_stats",
      description: "Get statistics about the blackboard (agents, findings, tasks)",
      input: z.object({}),
      async execute() {
        const stats = await blackboard.getStats()
        return {
          content: `## Blackboard Statistics

### Agents: ${stats.agents}

### Findings: ${stats.findings.total}
By Topic: ${Object.entries(stats.findings.by_topic).map(([k, v]) => `${k}:${v}`).join(", ") || "none"}
By Status: ${Object.entries(stats.findings.by_status).map(([k, v]) => `${k}:${v}`).join(", ") || "none"}
By Severity: ${Object.entries(stats.findings.by_severity).map(([k, v]) => `${k}:${v}`).join(", ") || "none"}

### Tasks: ${stats.tasks.total}
By Status: ${Object.entries(stats.tasks.by_status).map(([k, v]) => `${k}:${v}`).join(", ") || "none"}
By Type: ${Object.entries(stats.tasks.by_type).map(([k, v]) => `${k}:${v}`).join(", ") || "none"}

### Contexts: ${stats.contexts}`,
        }
      },
    })

    editor.add({
      name: "bb_connections",
      description:
        "Explore graph connections for a blackboard entity, document path, or hash - see related code, findings, tasks, and concepts",
      input: z.object({
        path: z
          .string()
          .min(1)
          .describe(
            "Entity ID (finding/task/context/agent), document path, hash, or KG node key",
          ),
        depth: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Traversal depth (default: 2)"),
      }),
      async execute(args) {
        const graph = await blackboard.getConnections(args.path, args.depth ?? 2)
        if (graph.nodes.length === 0 && graph.edges.length === 0) {
          return { content: "No connections found." }
        }
        return {
          content: `## Connections for ${args.path}

Found ${graph.nodes.length} connected nodes and ${graph.edges.length} edges:

Nodes:
${JSON.stringify(graph.nodes, null, 2)}

Edges:
${JSON.stringify(graph.edges, null, 2)}`,
        }
      },
    })

    editor.add({
      name: "bb_link",
      description:
        "Create a typed graph link between two blackboard entities or documents (finding/task/context IDs, paths, hashes, or KG node keys). Edges are owned by the opencode-blackboard namespace.",
      input: z.object({
        src: z
          .string()
          .min(1)
          .describe("Source entity ID, document path, hash, or KG node key"),
        dst: z
          .string()
          .min(1)
          .describe("Destination entity ID, document path, hash, or KG node key"),
        relation: z
          .string()
          .min(1)
          .describe("Relationship label, e.g. supports, contradicts, relates_to, derived_from"),
        weight: z.number().nonnegative().optional().describe("Edge weight (default: 1.0)"),
        note: z.string().optional().describe("Optional human-readable note"),
        properties: z
          .record(z.string(), z.string())
          .optional()
          .describe("Additional edge properties"),
      }),
      async execute(args) {
        const response = await blackboard.linkEntities({
          src: args.src,
          dst: args.dst,
          relation: args.relation,
          weight: args.weight,
          note: args.note,
          properties: args.properties,
        })
        if (!response.success) {
          return {
            content: `Link failed: ${response.srcNodeKey} -[${response.relation}]-> ${response.dstNodeKey}
Conflicts: ${JSON.stringify(response.nsConflicts, null, 2)}
Unresolved: ${JSON.stringify(response.unresolvedEdges, null, 2)}`,
          }
        }
        const action = response.inserted
          ? "created"
          : response.updated
            ? "updated"
            : "unchanged"
        return {
          content: `Link ${action}: ${response.srcNodeKey} -[${response.relation}]-> ${response.dstNodeKey} (ns: ${response.ns})`,
        }
      },
    })

    editor.add({
      name: "bb_unlink",
      description:
        "Remove a typed graph link previously created in the opencode-blackboard namespace.",
      input: z.object({
        src: z
          .string()
          .min(1)
          .describe("Source entity ID, document path, hash, or KG node key"),
        dst: z
          .string()
          .min(1)
          .describe("Destination entity ID, document path, hash, or KG node key"),
        relation: z.string().min(1).describe("Relationship label"),
        dry_run: z
          .boolean()
          .optional()
          .describe("Preview without deleting (default: false)"),
      }),
      async execute(args) {
        const response = await blackboard.unlinkEntities({
          src: args.src,
          dst: args.dst,
          relation: args.relation,
          dryRun: args.dry_run ?? false,
        })
        if (response.refused) {
          return {
            content: `Unlink refused for ${response.srcNodeKey} -[${response.relation}]-> ${response.dstNodeKey}: ${response.refuseReason}`,
          }
        }
        if (!response.matched) {
          return {
            content: `No matching link found: ${response.srcNodeKey} -[${response.relation}]-> ${response.dstNodeKey}`,
          }
        }
        if (response.dryRun) {
          return {
            content: `Would remove link: ${response.srcNodeKey} -[${response.relation}]-> ${response.dstNodeKey}`,
          }
        }
        return {
          content: `Link removed: ${response.srcNodeKey} -[${response.relation}]-> ${response.dstNodeKey}`,
        }
      },
    })
}
