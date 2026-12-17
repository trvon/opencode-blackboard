# YAMS Blackboard Plugin v2 — Design

## Overview

The blackboard plugin lets OpenCode V2 agents coordinate through shared YAMS
memory: register identities, publish findings, claim tasks, group work into
contexts, subscribe to events, and explore graph relationships.

The plugin talks directly to the local YAMS daemon over its framed protobuf
Unix-socket IPC transport. It does not shell out to the `yams` CLI.

## Storage Model

Every blackboard entity is one YAMS document:

- **Immutable content** — canonical JSON body and identity, stored once at
  creation (`expect_hash: "none"` + `wait_for_processing: true`).
- **Mutable metadata** — lifecycle fields, filter keys, and a monotonic
  `bb_rev` token.
- **Tags** — hierarchical filters mirrored from categorical fields so list and
  search queries stay cheap.

Updates use `UpdateDocumentRequest` with
`expect_metadata: { bb_rev: "<current>" }`. On `Conflict`, the data layer
re-reads the latest document, recomputes the mutation, and retries. This makes
task claims and lifecycle transitions atomic across concurrent agents.

### Paths

```
blackboard/agents/{id}.json
blackboard/findings/{id}.json
blackboard/tasks/{id}.json
blackboard/contexts/{id}.json
blackboard/subscriptions/{id}.json
blackboard/notifications/{id}.json
blackboard/contexts/{contextId}/{manifestId}.json
blackboard/loops/{id}.json
blackboard/workflows/{id}.json
blackboard/workflows/{id}/revisions/{revision}.json
```

IDs are URI-encoded path segments. Reads never rely on path shape alone; they
resolve by `bb_id` metadata (with a legacy fallback by kind tag + JSON content
id).

### Common metadata keys

| Key | Meaning |
|-----|---------|
| `owner` | Always `opencode` |
| `bb_kind` | `agent`, `finding`, `task`, `context`, `subscription`, `notification`, `manifest`, `loop`, `workflow`, `workflow_revision` |
| `bb_id` | Entity ID |
| `bb_instance` | Plugin instance UUID |
| `bb_rev` | Decimal revision used for CAS |
| `bb_created_at` | ISO timestamp |
| `bb_updated_at` | ISO timestamp |
| `bb_status` | Current lifecycle status |

### Kind-specific metadata

- **Agent**: `bb_name`, `bb_capabilities` (JSON array), `bb_version`,
  `bb_registered_at`.
- **Finding**: `bb_topic`, `bb_agent_id`, `bb_scope`, `bb_severity`,
  `bb_context_id`, `bb_acknowledged_by`, `bb_acknowledged_at`, `bb_resolved_by`,
  `bb_resolved_at`, `bb_resolution`.
- **Task**: `bb_title`, `bb_type`, `bb_priority`, `bb_created_by`,
  `bb_context_id`, `bb_assigned_to`, `bb_claimed_at`, `bb_findings` (JSON),
  `bb_artifacts` (JSON), `bb_error`, `bb_retry_count`, `bb_completed_at`.
- **Context**: `bb_name`, `bb_description`, `bb_findings` (JSON),
  `bb_tasks` (JSON), `bb_agents` (JSON), `bb_summary`,
  `bb_key_findings` (JSON).
- **Subscription**: `bb_subscriber_id`, `bb_pattern_type`,
  `bb_pattern_value`, `bb_expires_at`.
- **Notification**: `bb_recipient_id`, `bb_event_type`, `bb_read_at`.
- **Loop**: `bb_session_id`, `bb_trigger_type` (`dynamic`/`cron`/`event`),
  `bb_schedule`, `bb_event_type`, `bb_next_fire_at`, `bb_expires_at`,
  `bb_max_fires`, `bb_fire_count`, `bb_iteration`, `bb_awaiting_update`,
  `bb_last_nudged_iteration`, `bb_last_fired_at`,
  `bb_dynamic_state`, `bb_dynamic_metrics`, `bb_recurring`.
- **Workflow**: `bb_session_id`, `bb_definition_json`,
  `bb_definition_revision`, `bb_workflow_state_json` (current state,
  transition sequence, execution ID/status, lease, attempts, last transition),
  `bb_next_fire_at`, `bb_expires_at`, `bb_max_fires`, `bb_fire_count`,
  `bb_last_nudged_key`, `bb_pause_kind`/`bb_pause_reason`.
- **Workflow revision**: `bb_workflow_id`, `bb_definition_revision`; content is
  an immutable snapshot of the revised definition, reason, and changes.

On read, an entity is reconstructed by overlaying metadata onto immutable
content. A metadata value of `""` means the optional field is unset.

### Tags

| Tag | Used by |
|-----|---------|
| `inst:{instanceId}` | All entities |
| `capability:{name}` | Agents |
| `agent:{agentId}` | Findings |
| `topic:{topic}` | Findings |
| `severity:{severity}` | Findings |
| `scope:{session\|persistent}` | Findings |
| `ctx:{contextId}` | Findings, tasks, manifests |
| `status:{status}` | Agents, findings, tasks, contexts, subscriptions, notifications, loops, workflows |
| `session:{sessionId}` | Loops, workflows |
| `workflow:{workflowId}` | Workflow revisions |
| `state:{stateId}` | Workflows |
| `type:{taskType}` | Tasks |
| `priority:{0-4}` | Tasks |
| `creator:{agentId}` | Tasks |
| `assignee:{agentId}` | Tasks |
| `subscriber:{agentId}` | Subscriptions |
| `pattern:{type}:{value}` | Subscriptions |
| `recipient:{agentId}` | Notifications |
| `event:{eventType}` | Notifications |
| `archived:{session}` / `archived_at:{date}` | Archived session findings |

Status and assignee transitions remove old tags and add new tags in the same
CAS update as their metadata keys.

## Entities

### AgentCard

```typescript
interface AgentCard {
  id: string
  name: string
  capabilities: string[]
  version?: string
  registered_at: string
  status: "active" | "idle" | "offline"
}
```

Re-registering an existing agent ID updates mutable metadata/tags without
replacing immutable content. Concurrent first registration converges via
create-Conflict + update.

### Finding

```typescript
interface Finding {
  id: string
  agent_id: string
  topic: "security" | "performance" | "bug" | "architecture" | "refactor" | "test" | "doc" | "dependency" | "accessibility" | "other"
  title: string
  content: string
  confidence: number
  severity?: "info" | "low" | "medium" | "high" | "critical"
  status: "draft" | "published" | "acknowledged" | "resolved" | "rejected"
  scope: "session" | "persistent"
  context_id?: string
  parent_id?: string
  references?: Reference[]
  created_at?: string
  updated_at?: string
  acknowledged_by?: string
  acknowledged_at?: string
  resolved_by?: string
  resolved_at?: string
  resolution?: string
}
```

`query_findings` filters single-severity queries daemon-side via
`severity:{x}`; multi-severity arrays and `min_confidence` filter client-side
with paginated hydration until the requested page is filled or exhausted.

### Task

```typescript
interface Task {
  id: string
  title: string
  description?: string
  type: "analysis" | "fix" | "review" | "test" | "research" | "synthesis"
  priority: 0 | 1 | 2 | 3 | 4
  status: "pending" | "claimed" | "working" | "blocked" | "review" | "completed" | "failed" | "cancelled"
  created_by: string
  assigned_to?: string
  claimed_at?: string
  depends_on?: string[]
  blocks?: string[]
  findings?: string[]
  artifacts?: Artifact[]
  context_id?: string
  parent_task?: string
  error?: string
  retry_count?: number
  max_retries?: number
  created_at?: string
  updated_at?: string
  completed_at?: string
}
```

Claiming requires `status === "pending"` inside the CAS retry; only one
concurrent claimant succeeds. `get_ready_tasks` checks that all `depends_on`
tasks are `completed`.

### Context

Grouping entity with mutable `findings`, `tasks`, `agents`, `status`,
`summary`, and `key_findings`. Context summaries include active agents,
unresolved findings, active tasks, and blocked tasks.

### Compaction Manifest

Generated during compaction and persisted as a `manifest` document:

```typescript
interface CompactionManifest {
  contextId: string
  timestamp: string
  findingIds: Array<{ id: string; topic: string; severity?: string; status: string; confidence: number }>
  taskIds: Array<{ id: string; type: string; status: string; priority: number }>
  agentIds: string[]
  stats: {
    totalFindings: number
    unresolvedFindings: number
    activeTasks: number
    blockedTasks: number
  }
}
```

### Subscription & Notification

Subscriptions match events by `topic`, `entity`, `agent`, `status`, or
`context`. Optional filters enforce `severity`, `min_confidence`, and
`exclude_self` (default `true`). Subscriptions and notifications are scoped to
the plugin instance.

Events include `confidence` for findings, so `min_confidence` and severity
filters reject events that omit matching values.

## RLM & Recursion Runtime

The plugin includes an in-memory per-session RLM runtime adapted from pi-recurse:

- **Handles** — `HandleStore` loads literal text or workspace files/globs into
  bounded handles with byte/handle caps, workspace-root containment, symlink
  rejection, regular-file checks, excludes, binary skipping, line/char slices,
  and per-line grep. Child sessions receive scoped views that borrow assigned
  handles without copying text.
- **Worker adapter** — `Worker` calls OpenCode `ctx.experimental.generate.text`
  with a validated `{providerID, id, variant?}` model reference (or the session
  default), folding system prompts into the prompt text. It enforces max prompt
  chars, a global call budget, and per-worker concurrency, and reports
  text-only `stop_reason`/`truncated`/`empty`/`duration_ms` metadata.
- **Background jobs** — per-session `JobStore` (max 64) supports start/list/
  wait/cancel/dispose for `bb_llm_query`, `bb_llm_query_batched`, and
  `bb_rlm_query`. Uncollected jobs trigger a one-shot idle reminder.
- **Recursive children** — `bb_rlm_query` creates a child session with a
  validated read-only `Permission.Ruleset` (denies edit/write/patch/bash/shell),
  injects assigned handle summaries + task prompt, enforces `childMaxTurns` via
  the `experimental.step` hook + `session.interrupt`, applies timeouts/abort,
  extracts the final assistant text, and removes the child session. A
  `ChildRunner` injection point and `InProcessChildRunner` fallback are
  provided when child session APIs are unavailable.
- **Advisor & steering** — `bb_rlm_advise` (registered only when `advisor` is
  configured) parses an `approve`/`revise`/`unclear` verdict. When `steer` is
  enabled, a `context` hook injects RLM/advisor guidance and an
  `experimental.idle` hook sends at most one review reminder for substantial
  unreviewed work, tracked via tool `execute.after` hooks.
- **Cleanup** — handlers and background jobs are cleared on `session.deleted`
  and plugin unload.

## Search, Grep, and Graph

- `search` uses daemon `SearchRequest` with explicit `search_type: "hybrid"`,
  filtered by blackboard kind tags (and optional instance tag).
- `grep` uses daemon `GrepRequest` with `regex_only`, `match_all_tags`, and
  explicit `max_matches`; results are grouped by document path.
- `bb_connections` resolves entity IDs via metadata, then queries
  `GraphQueryRequest` using `document_hash` (resolved ID/hash), `node_key` (KG
  node key like `entity:einstein`), or `document_name` (path).
- `bb_link`/`bb_unlink` use `GraphLinkRequest`/`GraphUnlinkRequest` with
  namespace `opencode-blackboard` and the plugin workspace directory as `cwd`.
  Blackboard IDs are resolved to document hashes; paths, hash prefixes, and KG
  node keys are passed to the daemon for its own resolution/ambiguity checks.
  `properties.ns` and `properties.note` may not conflict with the namespace or
  `note` argument.

## Legacy Backfill

Documents created before v2 metadata keys existed may have only `owner=opencode`
and a kind tag. Lists/counts filter by `owner=opencode` plus the kind tag so
these documents remain visible. On mutation, missing common metadata (`bb_kind`,
`bb_id`, `bb_instance`, `bb_rev`, `bb_status`, timestamps) is inferred from
tags/content and written once (an unguarded write because YAMS CAS cannot match
an absent key); subsequent updates use normal `bb_rev` CAS. Non-numeric legacy
`bb_rev` normalization is guarded by `expect_metadata` and retries on conflict.

## OpenCode V2 Integration

- `Plugin.define({ id: "yams-blackboard", setup(ctx) })`.
- All 34 tools register in a single `ctx.tool.transform` pass; the returned
  registration and compaction hook registration are disposed during cleanup.
- `ctx.session.hook("compaction", event)` archives session-scoped findings for
  this instance, then appends summary markdown and
  `<!-- BLACKBOARD_MANIFEST:... -->` to `event.system`. Hook errors are swallowed
  so compaction is never blocked.
- The daemon client connects lazily and multiplexes requests by protobuf
  `request_id`, with typed timeout/abort/error handling.
