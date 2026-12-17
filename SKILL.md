---
name: yams-blackboard
description: Blackboard plugin for OpenCode V2 built on YAMS, enabling agents to share findings, tasks, context, and graph relationships over direct daemon IPC.
license: GPL-3.0-only
compatibility: opencode
metadata:
  tools: |
    bb_register_agent, bb_list_agents,
    bb_post_finding, bb_get_finding, bb_query_findings, bb_search_findings, bb_acknowledge_finding, bb_resolve_finding,
    bb_create_task, bb_get_ready_tasks, bb_claim_task, bb_update_task, bb_complete_task, bb_fail_task, bb_query_tasks,
    bb_search_tasks, bb_search, bb_grep,
    bb_create_context, bb_get_context_summary, bb_set_context, bb_recent_activity, bb_stats,
    bb_connections, bb_link, bb_unlink,
    bb_subscribe, bb_unsubscribe, bb_list_subscriptions, bb_check_notifications, bb_notification_count, bb_mark_notification_read, bb_mark_all_read, bb_dismiss_notification,
    bb_loop_create, bb_loop_list, bb_loop_update, bb_loop_delete,
    bb_workflow_create, bb_workflow_list, bb_workflow_delete, bb_workflow_claim, bb_workflow_transition, bb_workflow_revise,
    bb_rlm_load, bb_rlm_peek, bb_rlm_handles, bb_llm_query, bb_llm_query_batched, bb_rlm_query, bb_rlm_wait, bb_rlm_jobs, bb_rlm_advise
  categories: agent, coordination, blackboard, knowledge-graph, workflow, automation, rlm, recursion
---

# YAMS Blackboard Skill (OpenCode V2)

## Overview

This skill implements the **blackboard pattern** for multi-agent systems using
**YAMS** as the shared memory layer. Agents can:

- Register themselves and publish capabilities.
- Post **findings** that other agents can query, search, or grep.
- Create, claim, and complete **tasks** that coordinate work across agents.
- Group related work into **contexts** and recover state after compaction.
- Subscribe to matching findings/tasks and receive notifications.
- Link and explore entities in the YAMS knowledge graph.

The plugin talks directly to the YAMS daemon over its protobuf Unix-socket IPC
transport. No `yams` CLI subprocesses are spawned. Entity bodies are immutable
YAMS documents; lifecycle state lives in metadata updated with `bb_rev` CAS.

## Requirements

- OpenCode V2 (`@opencode/plugin` 2.x)
- Running YAMS daemon with graph link/unlink IPC (v0.25+)
- `plugins` config entry in `opencode.json(c)`:
  ```jsonc
  { "$schema": "https://opencode.ai/config.json", "plugins": ["yams-blackboard"] }
  ```

## Quick Reference

```typescript
// Register an agent
bb_register_agent({ id: "scanner", name: "Security Scanner", capabilities: ["security", "code-review"] })

// Post a finding
bb_post_finding({
  agent_id: "scanner", topic: "security", title: "SQL Injection",
  severity: "high", confidence: 0.94, content: "..."
})

// Search findings
bb_search_findings({ query: "SQL injection" })

// Create and claim a task
bb_create_task({ title: "Fix injection", type: "fix", created_by: "coordinator", priority: 1 })
bb_claim_task({ task_id: "t-abc123", agent_id: "fixer" })
```

## Tools

### Agents
| Tool | Description |
|------|-------------|
| `bb_register_agent` | Register an agent with ID, name, and capabilities |
| `bb_list_agents` | List all registered agents |

### Findings
| Tool | Description |
|------|-------------|
| `bb_post_finding` | Store a finding on the blackboard |
| `bb_get_finding` | Retrieve a finding by its ID |
| `bb_query_findings` | Query findings by topic, agent, severity, status, scope, context |
| `bb_search_findings` | Hybrid/semantic search across finding contents |
| `bb_acknowledge_finding` | Mark a finding as acknowledged by an agent |
| `bb_resolve_finding` | Mark a finding as resolved with resolution details |

### Tasks
| Tool | Description |
|------|-------------|
| `bb_create_task` | Create a new coordination task |
| `bb_get_ready_tasks` | List pending tasks with no unmet dependencies |
| `bb_claim_task` | Atomically claim a pending task for an agent |
| `bb_update_task` | Update task status, error, findings, or artifacts |
| `bb_complete_task` | Mark task completed and optionally attach results |
| `bb_fail_task` | Mark task failed with an error message |
| `bb_query_tasks` | Query tasks by type, status, priority, assignee, context |

### Search & Context
| Tool | Description |
|------|-------------|
| `bb_search_tasks` | Hybrid/semantic search across tasks |
| `bb_search` | Unified search across findings and tasks |
| `bb_grep` | Regex search across blackboard content |
| `bb_create_context` | Create a named context to group work |
| `bb_get_context_summary` | Generate a markdown summary of a context |
| `bb_set_context` | Set the active context for subsequent operations |
| `bb_recent_activity` | Retrieve recent findings and tasks |
| `bb_stats` | Return blackboard statistics |

### Graph
| Tool | Description |
|------|-------------|
| `bb_connections` | Explore connections for an entity ID, path, hash, or KG node key |
| `bb_link` | Create a typed graph edge in the `opencode-blackboard` namespace |
| `bb_unlink` | Remove a typed graph edge from the plugin namespace |

### Loops & Workflows
| Tool | Description |
|------|-------------|
| `bb_loop_create` | Create a dynamic, cron/interval, or OpenCode-event loop |
| `bb_loop_list` | List loops with status, state, metrics, and next wake |
| `bb_loop_update` | Continue, pause, or complete a dynamic loop |
| `bb_loop_delete` | Pause or delete a loop |
| `bb_workflow_create` | Create a durable workflow state machine |
| `bb_workflow_list` | List workflows with state, lease, outcomes, and evidence |
| `bb_workflow_delete` | Pause or delete a workflow |
| `bb_workflow_claim` | Claim or renew the current execution lease |
| `bb_workflow_transition` | Advance by a declared outcome with evidence |
| `bb_workflow_revise` | Apply typed changes with revision/state/transition CAS |

### RLM & Recursion
| Tool | Description |
|------|-------------|
| `bb_rlm_load` | Load workspace files/globs/text into a handle |
| `bb_rlm_peek` | Regex search, slice, or list files in a handle |
| `bb_rlm_handles` | List or drop loaded handles |
| `bb_llm_query` | Ask the configured worker model (optionally in background) |
| `bb_llm_query_batched` | Run independent worker sub-queries concurrently |
| `bb_rlm_query` | Delegate to a bounded read-only recursive child |
| `bb_rlm_wait` | Collect finished background jobs |
| `bb_rlm_jobs` | List or cancel background jobs |
| `bb_rlm_advise` | Request advisor review (only when advisor configured) |

### Subscriptions & Notifications
| Tool | Description |
|------|-------------|
| `bb_subscribe` | Subscribe to matching blackboard events |
| `bb_unsubscribe` | Cancel an active subscription |
| `bb_list_subscriptions` | List active subscriptions |
| `bb_check_notifications` | Fetch unread notifications |
| `bb_notification_count` | Count unread/total notifications |
| `bb_mark_notification_read` | Mark one notification read |
| `bb_mark_all_read` | Mark all notifications read |
| `bb_dismiss_notification` | Dismiss a notification |

## Compaction / Context Recovery

During OpenCode V2 compaction (`ctx.session.hook("compaction")`), the plugin:

1. Archives session-scoped findings created by this plugin instance.
2. Builds a markdown summary of the current context.
3. Appends the summary plus `<!-- BLACKBOARD_MANIFEST:{...} -->` to
   `event.system` for post-compaction recovery.

Use `bb_get_context_summary` or `bb_stats` to inspect blackboard state manually.
For corpus-wide YAMS inspection from the CLI, use `yams list --metadata owner=opencode ...`.

## Scoping Conventions

- Metadata `owner=opencode` marks plugin-managed documents.
- Findings/tasks/agents are discoverable across instances by default; pass
  `instance_id` to filter a specific plugin instance.
- Subscriptions and notifications are scoped to the current plugin instance.
- Graph edges created by `bb_link` use namespace `opencode-blackboard`.

## Example Workflow

```typescript
// Agent A registers and posts a security finding
bb_register_agent({ id: "scanner", name: "Scanner", capabilities: ["security"] })
bb_post_finding({
  agent_id: "scanner",
  topic: "security",
  title: "SQL Injection in auth.ts",
  severity: "high",
  confidence: 0.96,
  content: "Unsanitized user input reaches SQL query...",
})

// Agent B discovers the finding and creates a remediation task
bb_search_findings({ query: "SQL injection" })
bb_create_task({
  title: "Fix SQL injection",
  type: "fix",
  created_by: "coordinator",
  priority: 0,
})

// Agent B claims and works on the task
bb_claim_task({ task_id: "t-123", agent_id: "fixer" })
bb_update_task({ task_id: "t-123", status: "working" })
bb_complete_task({ task_id: "t-123", findings: ["f-fix"] })

// Link the remediation task to the original finding in the graph
bb_link({ src: "t-123", dst: "f-original", relation: "resolves" })
bb_connections({ path: "f-original", depth: 2 })
```
