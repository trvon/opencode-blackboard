import { z } from "zod"

import {
  getCurrentContextId,
  sessionStateKey,
  type BlackboardRuntime,
  type BlackboardToolEditor,
} from "../tool_runtime.js"
import {
  FindingScope,
  FindingSeverity,
  FindingStatus,
  FindingTopic,
} from "../types.js"

export function registerFindingTools(
  editor: BlackboardToolEditor,
  runtime: BlackboardRuntime,
): void {
  const { blackboard, state } = runtime
  editor.add({
      name: "bb_post_finding",
      description:
        "Post a finding to the shared blackboard for other agents to discover. Use this to share discoveries, observations, issues, or insights.",
      input: z.object({
        agent_id: z.string().min(1).describe("Your agent identifier"),
        topic: FindingTopic.describe(
          "Category: security, performance, bug, architecture, refactor, test, doc, dependency, accessibility, other",
        ),
        title: z.string().min(1).max(200).describe("Brief summary of the finding"),
        content: z.string().min(1).describe("Full details in markdown"),
        confidence: z
          .number()
          .min(0)
          .max(1)
          .optional()
          .describe("Confidence level 0-1 (default: 0.8)"),
        severity: FindingSeverity.optional().describe(
          "Impact level: info, low, medium, high, critical",
        ),
        references: z
          .array(
            z.object({
              type: z.enum(["file", "url", "finding", "task", "symbol"]),
              target: z.string(),
              label: z.string().optional(),
              line_start: z.number().optional(),
              line_end: z.number().optional(),
            }),
          )
          .optional()
          .describe("Related files, URLs, or other findings"),
        context_id: z.string().optional().describe("Group with related findings"),
        parent_id: z.string().optional().describe("Reply to another finding"),
        scope: FindingScope.optional().describe(
          "Persistence: 'persistent' (default) or 'session'",
        ),
        metadata: z
          .record(z.string(), z.string())
          .optional()
          .describe("Additional key-value metadata"),
      }),
      async execute(args, context) {
        const finding = await blackboard.postFinding({
          agent_id: args.agent_id,
          topic: args.topic,
          title: args.title,
          content: args.content,
          confidence: args.confidence ?? 0.8,
          severity: args.severity,
          references: args.references,
          context_id: args.context_id || getCurrentContextId(state, context.sessionID),
          parent_id: args.parent_id,
          scope: args.scope,
          metadata: args.metadata,
          session_id: sessionStateKey(context.sessionID),
        })
        return {
          content: `Finding posted: ${finding.id}
Topic: ${finding.topic}
Title: ${finding.title}
Confidence: ${finding.confidence}
${finding.severity ? `Severity: ${finding.severity}` : ""}
${finding.context_id ? `Context: ${finding.context_id}` : ""}`,
        }
      },
    })

    editor.add({
      name: "bb_query_findings",
      description:
        "Query findings from the blackboard by topic, agent, severity, or context. Use to discover what other agents have found. By default, searches across all instances/sessions.",
      input: z.object({
        topic: FindingTopic.optional().describe("Filter by topic"),
        agent_id: z.string().optional().describe("Filter by source agent"),
        context_id: z.string().optional().describe("Filter by context group"),
        status: FindingStatus.optional().describe("Filter by status"),
        severity: z.array(FindingSeverity).optional().describe("Filter by severity levels"),
        min_confidence: z
          .number()
          .min(0)
          .max(1)
          .optional()
          .describe("Minimum confidence threshold"),
        scope: FindingScope.optional().describe("Filter by persistence scope"),
        instance_id: z
          .string()
          .optional()
          .describe("Filter by specific instance ID (omit to search across all instances)"),
        limit: z.number().int().positive().optional().describe("Max results (default: 20)"),
      }),
      async execute(args, context) {
        const findings = await blackboard.queryFindings({
          topic: args.topic,
          agent_id: args.agent_id,
          context_id: args.context_id || getCurrentContextId(state, context.sessionID),
          status: args.status,
          severity: args.severity,
          min_confidence: args.min_confidence,
          scope: args.scope,
          instance_id: args.instance_id,
          limit: args.limit ?? 20,
          offset: 0,
        })
        if (findings.length === 0) return { content: "No findings match the query." }
        return {
          content: findings
            .map(
              (finding) =>
                `[${finding.id}] ${finding.topic.toUpperCase()} | ${finding.title}
  Agent: ${finding.agent_id} | Confidence: ${finding.confidence.toFixed(2)}${finding.severity ? ` | Severity: ${finding.severity}` : ""}
  Status: ${finding.status}${finding.context_id ? ` | Context: ${finding.context_id}` : ""}`,
            )
            .join("\n\n"),
        }
      },
    })

    editor.add({
      name: "bb_search_findings",
      description:
        "Search findings using natural language. Uses semantic search to find relevant findings. Searches across all instances/sessions by default.",
      input: z.object({
        query: z.string().min(1).describe("Natural language search query"),
        topic: FindingTopic.optional().describe("Limit to specific topic"),
        instance_id: z
          .string()
          .optional()
          .describe("Filter by specific instance ID (omit to search across all instances)"),
        limit: z.number().int().positive().optional().describe("Max results (default: 10)"),
      }),
      async execute(args) {
        const findings = await blackboard.searchFindings(args.query, {
          topic: args.topic,
          instance_id: args.instance_id,
          limit: args.limit ?? 10,
        })
        if (findings.length === 0) return { content: "No findings match the search." }
        return {
          content: findings
            .map(
              (finding) =>
                `[${finding.id}] ${finding.topic.toUpperCase()} | ${finding.title}
  ${finding.content.slice(0, 200)}${finding.content.length > 200 ? "..." : ""}`,
            )
            .join("\n\n"),
        }
      },
    })

    editor.add({
      name: "bb_get_finding",
      description: "Get full details of a specific finding by ID",
      input: z.object({
        finding_id: z.string().min(1).describe("The finding ID"),
      }),
      async execute(args) {
        const finding = await blackboard.getFinding(args.finding_id)
        if (!finding) return { content: `Finding not found: ${args.finding_id}` }
        return {
          content: `# ${finding.title}

**ID:** ${finding.id}
**Agent:** ${finding.agent_id}
**Topic:** ${finding.topic}
**Status:** ${finding.status}
**Confidence:** ${finding.confidence}
${finding.severity ? `**Severity:** ${finding.severity}` : ""}
${finding.context_id ? `**Context:** ${finding.context_id}` : ""}
${finding.references?.length ? `**References:** ${finding.references.map((r) => `${r.type}:${r.target}`).join(", ")}` : ""}

## Content

${finding.content}`,
        }
      },
    })

    editor.add({
      name: "bb_acknowledge_finding",
      description: "Mark a finding as acknowledged (you've seen it)",
      input: z.object({
        finding_id: z.string().min(1).describe("The finding ID to acknowledge"),
        agent_id: z.string().min(1).describe("Your agent ID"),
      }),
      async execute(args) {
        await blackboard.acknowledgeFinding(args.finding_id, args.agent_id)
        return {
          content: `Finding ${args.finding_id} acknowledged by ${args.agent_id}`,
        }
      },
    })

    editor.add({
      name: "bb_resolve_finding",
      description: "Mark a finding as resolved with an explanation",
      input: z.object({
        finding_id: z.string().min(1).describe("The finding ID to resolve"),
        agent_id: z.string().min(1).describe("Your agent ID"),
        resolution: z.string().min(1).describe("How the finding was resolved"),
      }),
      async execute(args) {
        await blackboard.resolveFinding(
          args.finding_id,
          args.agent_id,
          args.resolution,
        )
        return {
          content: `Finding ${args.finding_id} resolved by ${args.agent_id}: ${args.resolution}`,
        }
      },
    })
}
