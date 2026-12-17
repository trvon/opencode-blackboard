import { z } from "zod"

import type { BlackboardRuntime, BlackboardToolEditor } from "../tool_runtime.js"

export function registerAgentTools(
  editor: BlackboardToolEditor,
  runtime: BlackboardRuntime,
): void {
  const { blackboard } = runtime
  editor.add({
      name: "bb_register_agent",
      description:
        "Register an agent's identity and capabilities on the blackboard. Call this when starting work to announce your presence.",
      input: z.object({
        id: z.string().min(1).describe("Unique agent identifier (e.g., 'security-scanner')"),
        name: z.string().min(1).describe("Human-readable name"),
        capabilities: z
          .array(z.string())
          .min(1)
          .describe("List of capabilities (e.g., ['code-review', 'security-audit'])"),
      }),
      async execute(args) {
        const agent = await blackboard.registerAgent({
          id: args.id,
          name: args.name,
          capabilities: args.capabilities,
          status: "active",
        })
        return {
          content: `Agent registered: ${agent.id}\nCapabilities: ${agent.capabilities.join(", ")}\nRegistered at: ${agent.registered_at}`,
        }
      },
    })

    editor.add({
      name: "bb_list_agents",
      description:
        "List all registered agents and their capabilities. Lists agents across all instances by default.",
      input: z.object({
        instance_id: z
          .string()
          .optional()
          .describe("Filter by specific instance ID (omit to list agents across all instances)"),
      }),
      async execute(args) {
        const agents = await blackboard.listAgents({ instance_id: args.instance_id })
        if (agents.length === 0) return { content: "No agents registered yet." }
        return {
          content: agents
            .map(
              (agent) =>
                `${agent.id} (${agent.status})\n  Name: ${agent.name}\n  Capabilities: ${agent.capabilities.join(", ")}`,
            )
            .join("\n\n"),
        }
      },
    })
}
