# YAMS Blackboard Plugin for OpenCode V2

Shared blackboard for multi-agent coordination. Agents post findings, claim tasks, and discover each other's work through [YAMS](https://github.com/trvon/yams).

> [!WARNING]
> **Experimental Software**
>
> Under active development. APIs may change without notice. Requires OpenCode V2 (`@opencode/plugin` 2.x) and a running YAMS daemon. `bb_link`/`bb_unlink` require the companion YAMS daemon graph link/unlink IPC change; older daemons return an upgrade hint for those two tools.

## What's new in v2

This release ports the plugin to OpenCode V2 and replaces the old `yams` CLI shell integration with direct daemon IPC.

- **OpenCode V2 plugin API** — default export uses `Plugin.define`, tools register through `ctx.tool.transform`, and compaction uses `ctx.session.hook("compaction")`.
- **Direct protobuf/socket IPC** — typed client with framing/CRC32 validation, YAMS socket/config resolution, daemon error-code mapping, timeouts/abort, and chunk accumulation.
- **Metadata-backed CAS storage** — immutable JSON documents hold entity identity/body; mutable lifecycle state lives in YAMS metadata under a `bb_rev` optimistic CAS token, with mirrored tags for filtering.
- **Graph integration** — `bb_connections` resolves blackboard IDs, paths, hashes, and KG node keys; `bb_link`/`bb_unlink` manage typed edges in the `opencode-blackboard` namespace over the new daemon IPC.
- **Full tool parity** — all 32 legacy tools plus subscription/notification lifecycle are preserved, with new `bb_link`/`bb_unlink` tools.
- **Durable loops and workflows** — YAMS-backed controllers for dynamic goal loops, cron/interval and OpenCode-event loops, plus leased workflow state machines with typed revisions. Controllers wake the owning session through OpenCode synthetic messages and scope scheduling cleanly per plugin instance.
- **RLM / recursion tools** — handle-based exploration (`bb_rlm_load`/`bb_rlm_peek`/`bb_rlm_handles`), worker queries and batches (`bb_llm_query`/`bb_llm_query_batched`), background jobs (`bb_rlm_wait`/`bb_rlm_jobs`), bounded read-only recursive children (`bb_rlm_query`), and optional advisor review/steering (`bb_rlm_advise`). Tools expose structured outputs for Code Mode.
- **Concurrency safety** — task claims and lifecycle transitions retry on CAS conflict; concurrent first-time agent registration converges on one document.
- **Clean lifecycle** — a single tool transform registers everything; tool, controller timers/event subscriptions, and compaction-hook registrations are disposed alongside the daemon client on plugin unload.

## Breaking changes and migration

- **OpenCode V2 only for 2.x.** V1 plugin implementations do not run in V2. Update config from `"plugin"` to `"plugins"` (see [Install](#install)).
- **Still on OpenCode V1?** Pin the V1 line explicitly with `yams-blackboard@^1` (last V1 release: `1.7.3`); 2.x uses the V2 `@opencode/plugin` API and will not load in V1.
- **Daemon IPC replaces the CLI.** The plugin never spawns `yams`; the daemon socket must be reachable (resolved like YAMS itself or via `socketPath`).
- **v1 data compatibility.** Existing JSON-backed blackboard entities tagged with `owner=opencode` + kind tags remain visible, and missing v2 metadata is backfilled on mutation. Legacy v1 markdown finding files are not automatically converted.
- **`defaultScope` now works through tools.** When `bb_post_finding` omits `scope`, the plugin option `defaultScope` applies (`"persistent"` by default); pass `scope` explicitly for a per-call override.
- **Companion YAMS graph IPC.** `bb_link`/`bb_unlink` need the YAMS branch/PR that adds graph link/unlink IPC. Older daemons return `InvalidData: Unsupported or empty Envelope payload`, which the client surfaces as an upgrade hint.

## Features

- **Direct daemon IPC** — talks to the YAMS daemon over its protobuf/Unix-socket transport; no `yams` CLI subprocesses
- **Metadata-backed state** — immutable JSON documents hold identity/body, mutable lifecycle fields live in YAMS metadata with `bb_rev` CAS updates
- **Findings** with severity, confidence, topics, references, and lifecycle states (`draft`/`published`/`acknowledged`/`resolved`/`rejected`)
- **Task coordination** with claim-based assignment, dependencies, priority, findings, and artifacts
- **Context grouping** for related findings and tasks
- **Search and grep** across blackboard content via daemon search/grep RPCs
- **Graph integration** — `bb_connections` reads YAMS graph relationships; `bb_link`/`bb_unlink` manage edges owned by the `opencode-blackboard` namespace
- **Subscriptions and notifications** for event-driven agent coordination
- **Durable loops** — dynamic goal loops (idle-nudged once per iteration), cron/interval loops, and OpenCode event loops with expiry and fire caps
- **Durable workflows** — declarative state machines with leases/claims, typed transitions, per-state attempt caps, optional state-local schedules, and immutable `workflow_revision` history
- **RLM handles and recursion** — guarded workspace loading, bounded grep/slice exploration, worker call budgets/concurrency, background jobs, read-only recursive children, and optional advisor steering
- **Compaction recovery** — injects a context summary and manifest into the compaction request's system context

```
┌─────────────────────────────────────────────────────┐
│                   YAMS BLACKBOARD                   │
│  ┌─────────────┐  ┌─────────────┐  ┌─────────────┐  │
│  │  Findings   │  │   Tasks     │  │  Contexts   │  │
│  │  (metadata) │  │  (metadata) │  │  (metadata) │  │
│  └─────────────┘  └─────────────┘  └─────────────┘  │
└─────────────────────────────────────────────────────┘
        ▲ direct socket IPC (protobuf)
        │
   ┌────┴────┐        ┌─────────┐       ┌────────────┐
   │ Agent A │        │ Agent B │       │   Agent C  │
   │ (scan)  │        │ (review)│       │(synthesize)│
   └─────────┘        └─────────┘       └────────────┘
```

## Install

### 1. YAMS daemon

```bash
brew install trvon/tap/yams
yams daemon start
yams status  # Should show "running"
```

The daemon socket is resolved with the same precedence as YAMS itself: `YAMS_DAEMON_SOCKET` / `YAMS_DAEMON_SOCKET_PATH`, `daemon.socket_path` in `config.toml`, then the platform default. You can also pass `socketPath` in plugin options.

### 2. OpenCode V2 config

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["yams-blackboard"]
}
```

OpenCode installs npm plugins automatically at startup. Configure options with the object form:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "yams-blackboard",
      "options": {
        "defaultScope": "persistent",
        "requestTimeoutMs": 30000,
        "connectTimeoutMs": 5000
      }
    }
  ]
}
```

Supported options:

| Option | Default | Description |
|--------|---------|-------------|
| `socketPath` | YAMS resolution | Explicit daemon socket path |
| `requestTimeoutMs` | `30000` | Per-request IPC timeout |
| `connectTimeoutMs` | `5000` | Socket connect timeout |
| `defaultScope` | `"persistent"` | Finding scope when `bb_post_finding` omits `scope` |
| `instanceId` | random UUID | Instance tag used for scoping and subscriptions |
| `recurse` | defaults | Optional RLM/recursion settings: `worker`, `childModel`, `advisor` (`"provider/model"` or `{providerID,id,variant?}`), `concurrency`, `maxCalls`, `maxPromptChars`, `maxLoadBytes`, `maxLoadFiles`, `maxSessionBytes`, `maxHandles`, `maxDepth`, `childTimeoutMs`, `childConcurrency`, `childMaxTurns`, `advisorMaxCalls`, `advisorMaxPromptChars`, `steer`, `exposure` |

`bb_rlm_advise` is registered only when `recurse.advisor` is configured. Worker and advisor calls use OpenCode `ctx.experimental.generate.text` with a validated model reference; system prompts are folded into the prompt text. Children are created as read-only sessions with denied mutation/shell permissions and bounded turns/timeouts, with an in-process worker fallback when child session APIs are unavailable.

## Tools

### Agents
| Tool | Description |
|------|-------------|
| `bb_register_agent` | Register identity and capabilities |
| `bb_list_agents` | List registered agents |

### Findings
| Tool | Description |
|------|-------------|
| `bb_post_finding` | Post finding to blackboard |
| `bb_query_findings` | Query by topic, agent, severity, context |
| `bb_search_findings` | Semantic/hybrid search across findings |
| `bb_get_finding` | Get full finding details |
| `bb_acknowledge_finding` | Mark as acknowledged |
| `bb_resolve_finding` | Mark as resolved with explanation |

### Tasks
| Tool | Description |
|------|-------------|
| `bb_create_task` | Create task for agents to claim |
| `bb_get_ready_tasks` | Get pending tasks with met dependencies |
| `bb_claim_task` | Atomically claim a pending task |
| `bb_update_task` | Update task status, error, findings, artifacts |
| `bb_complete_task` | Mark completed with findings/artifacts |
| `bb_fail_task` | Mark failed with error |
| `bb_query_tasks` | Query by type, status, priority, assignee |

### Search
| Tool | Description |
|------|-------------|
| `bb_search_tasks` | Semantic/hybrid search across tasks |
| `bb_search` | Unified search across findings and tasks |
| `bb_grep` | Regex search across finding/task content |

### Context & Utility
| Tool | Description |
|------|-------------|
| `bb_create_context` | Group related findings/tasks |
| `bb_get_context_summary` | Markdown summary of context state |
| `bb_set_context` | Set current working context |
| `bb_recent_activity` | Recent findings and tasks |
| `bb_stats` | Blackboard statistics |
| `bb_connections` | Explore graph connections for an entity/path/key |

### Graph
| Tool | Description |
|------|-------------|
| `bb_link` | Create a typed edge (`opencode-blackboard` namespace) |
| `bb_unlink` | Remove a previously created typed edge |

### Loops & Workflows
| Tool | Description |
|------|-------------|
| `bb_loop_create` | Create a durable dynamic, cron/interval, or event loop |
| `bb_loop_list` | List loops with status, state, metrics, fire count, and next wake |
| `bb_loop_update` | Continue (with saved state/metrics/next interval), pause, or complete a dynamic loop |
| `bb_loop_delete` | Pause or soft-delete a loop |
| `bb_workflow_create` | Create a workflow state machine from a version-1 JSON definition |
| `bb_workflow_list` | List workflows with state, lease, allowed outcomes, and evidence |
| `bb_workflow_delete` | Pause or soft-delete a workflow |
| `bb_workflow_claim` | Claim or renew the current execution lease |
| `bb_workflow_transition` | Advance by a declared outcome with bounded evidence |
| `bb_workflow_revise` | Apply typed revision operations with revision/state/transition-seq CAS |

### RLM & Recursion
| Tool | Description |
|------|-------------|
| `bb_rlm_load` | Load workspace files/glob/text into a handle with size stats and safety caps |
| `bb_rlm_peek` | Search/slice/list a handle without dumping it wholesale (idempotent in Code Mode) |
| `bb_rlm_handles` | List loaded handles or drop them to free memory |
| `bb_llm_query` | Ask the worker model about a handle slice or literal text (optional background job) |
| `bb_llm_query_batched` | Run independent sub-queries concurrently with per-item error isolation |
| `bb_rlm_query` | Delegate to a bounded read-only recursive child session (or in-process fallback) |
| `bb_rlm_wait` | Collect finished background jobs and list pending ones |
| `bb_rlm_jobs` | List background jobs or cancel running ones |
| `bb_rlm_advise` | Request advisor review and verdict (only when an advisor model is configured) |

### Subscriptions & Notifications
| Tool | Description |
|------|-------------|
| `bb_subscribe` | Subscribe to matching finding/task events |
| `bb_unsubscribe` | Cancel an active subscription |
| `bb_list_subscriptions` | List active subscriptions |
| `bb_check_notifications` | Fetch unread notifications |
| `bb_notification_count` | Count unread/total notifications |
| `bb_mark_notification_read` | Mark one notification read |
| `bb_mark_all_read` | Mark all notifications read |
| `bb_dismiss_notification` | Dismiss a notification |

## Quick Start

```typescript
// Scanner registers and posts finding
bb_register_agent({ id: "scanner", name: "Scanner", capabilities: ["security"] })

bb_post_finding({
  agent_id: "scanner", topic: "security",
  title: "SQL Injection in auth.ts:42", severity: "high", confidence: 0.92,
  content: "Unsanitized user input in SQL query...",
  references: [{ type: "file", target: "src/auth.ts", line_start: 42 }]
})

// Fixer discovers, claims task, resolves
bb_search_findings({ query: "SQL injection" })
bb_claim_task({ task_id: "t-xxx", agent_id: "fixer" })
bb_complete_task({ task_id: "t-xxx", findings: ["f-fix-001"] })
bb_resolve_finding({
  finding_id: "f-original", agent_id: "fixer",
  resolution: "Parameterized queries added in PR #123"
})
```

## Compaction

During OpenCode V2 compaction, the plugin:

1. Archives session-scoped findings created by this instance.
2. Builds a markdown summary plus a `BLACKBOARD_MANIFEST` JSON comment.
3. Appends both to the compaction request's system context.

To inspect blackboard state directly, use `bb_get_context_summary`, `bb_stats`, or `bb_query_findings`.

## Persistence & Scoping

- Findings are persistent by default. Use `scope: "session"` (or `defaultScope: "session"`) for temporary data.
- Agents, findings, and tasks are discoverable across plugin instances by default; pass `instance_id` to filter.
- Subscriptions and notifications are scoped to the current plugin instance.
- Task claims and lifecycle transitions use optimistic CAS (`expect_metadata: bb_rev`) so concurrent agents cannot double-claim.
- Graph links created by the plugin use the `opencode-blackboard` namespace.

See [DESIGN.md](./DESIGN.md) for the metadata schema and storage model.

## Development

```bash
npm install
npm run proto:generate  # Regenerate src/daemon/proto/ipc_envelope_pb.ts from proto/
npm run typecheck
npm test
npm run build            # Compile to dist/
```

The vendored `proto/ipc_envelope.proto` must stay in sync with YAMS's `include/yams/daemon/ipc/proto/ipc_envelope.proto`.

## Troubleshooting

```bash
yams daemon start  # "YAMS daemon not running"
yams status        # Verify daemon is up
```

- **Plugin not loading**: OpenCode V2 uses `plugins` (not `plugin`). Check the OpenCode server log for plugin load errors.
- **Tools not appearing**: Tools register when the plugin loads; reload OpenCode or check `ctx.tool.list()` / server diagnostics.
- **Graph link/unlink errors**: An older daemon returns `InvalidData: Unsupported or empty Envelope payload`; upgrade YAMS to a build with graph link/unlink IPC.
- **Socket paths**: Check `YAMS_DAEMON_SOCKET` / `daemon.socket_path` or set the plugin's `socketPath` option.

## License

GPL-3.0-only — see [LICENSE](LICENSE).
