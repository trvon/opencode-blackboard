import test from "node:test"
import assert from "node:assert/strict"

import { BLACKBOARD_GRAPH_NS, YamsBlackboard } from "../src/blackboard.js"
import { registerBlackboardPlugin } from "../src/runtime.js"
import type { BlackboardToolState } from "../src/tool_runtime.js"
import { createFakePluginContext } from "./helpers/fake_plugin_context.js"
import { FakeYamsRpc } from "./helpers/fake_yams_store.js"

async function setupRuntime(
  options: {
    instanceId?: string
    workspaceCwd?: string
    defaultScope?: "session" | "persistent"
  } = {},
) {
  const rpc = new FakeYamsRpc()
  const blackboard = new YamsBlackboard(rpc.asRpc(), {
    instanceId: options.instanceId ?? "inst-tools",
    workspaceCwd: options.workspaceCwd ?? "/tmp/opencode-project",
    defaultScope: options.defaultScope ?? "persistent",
  })
  const state: BlackboardToolState = {}
  const { ctx, tools, hooks } = createFakePluginContext()
  await registerBlackboardPlugin(ctx, blackboard, state)
  const call = async (
    name: string,
    args: Record<string, unknown> = {},
    sessionID = "session-test",
  ) => {
    const tool = tools.get(name)
    assert.ok(tool, `tool ${name} should be registered`)
    const result = await tool.execute(args, {
      sessionID,
      signal: new AbortController().signal,
    })
    assert.equal(typeof result.content, "string")
    return result.content as string
  }
  return { rpc, blackboard, state, tools, hooks, call }
}

test("registers all legacy blackboard tools plus graph link/unlink tools", async () => {
  const { tools } = await setupRuntime()
  const expected = [
    "bb_register_agent",
    "bb_list_agents",
    "bb_post_finding",
    "bb_query_findings",
    "bb_search_findings",
    "bb_get_finding",
    "bb_acknowledge_finding",
    "bb_resolve_finding",
    "bb_create_task",
    "bb_get_ready_tasks",
    "bb_claim_task",
    "bb_update_task",
    "bb_complete_task",
    "bb_fail_task",
    "bb_query_tasks",
    "bb_search_tasks",
    "bb_search",
    "bb_grep",
    "bb_create_context",
    "bb_get_context_summary",
    "bb_set_context",
    "bb_recent_activity",
    "bb_stats",
    "bb_connections",
    "bb_link",
    "bb_unlink",
    "bb_subscribe",
    "bb_unsubscribe",
    "bb_list_subscriptions",
    "bb_check_notifications",
    "bb_notification_count",
    "bb_mark_notification_read",
    "bb_mark_all_read",
    "bb_dismiss_notification",
    "bb_loop_create",
    "bb_loop_list",
    "bb_loop_update",
    "bb_loop_delete",
    "bb_workflow_create",
    "bb_workflow_list",
    "bb_workflow_delete",
    "bb_workflow_claim",
    "bb_workflow_transition",
    "bb_workflow_revise",
    "bb_rlm_load",
    "bb_rlm_peek",
    "bb_llm_query",
    "bb_llm_query_batched",
    "bb_rlm_handles",
    "bb_rlm_wait",
    "bb_rlm_jobs",
    "bb_rlm_query",
  ]
  for (const name of expected) {
    const tool = tools.get(name)
    assert.ok(tool, `missing tool ${name}`)
    assert.equal(typeof tool.description, "string")
    assert.ok(tool.description.length > 0)
    assert.ok(tool.input)
    assert.equal(typeof tool.execute, "function")
  }
  assert.equal(tools.size, expected.length)
})

test("agent, finding, task, context, search, grep, and utility tools execute end to end", async () => {
  const { rpc, blackboard, state, call } = await setupRuntime()
  assert.match(await call("bb_register_agent", {
    id: "scanner",
    name: "Scanner",
    capabilities: ["security", "audit"],
  }), /Agent registered: scanner/)
  assert.match(await call("bb_list_agents"), /scanner \(active\)/)

  assert.match(await call("bb_create_context", {
    id: "ctx-1",
    name: "Audit",
    description: "Security audit",
  }), /Context created: ctx-1/)
  assert.equal(state.currentContextBySession?.get("session-test"), "ctx-1")
  assert.match(await call("bb_get_context_summary"), /Context: ctx-1/)
  await call("bb_set_context", { context_id: "ctx-2" })
  assert.equal(state.currentContextBySession?.get("session-test"), "ctx-2")
  assert.match(await call("bb_get_context_summary"), /Context: ctx-2/)
  await call("bb_set_context", { context_id: "ctx-1" })

  const postOutput = await call("bb_post_finding", {
    agent_id: "scanner",
    topic: "security",
    title: "SQL injection",
    content: "needle body in auth",
    confidence: 0.9,
    severity: "high",
  })
  assert.match(postOutput, /Finding posted: f-/)
  const findingId = /Finding posted: (\S+)/.exec(postOutput)![1]!
  const finding = (await blackboard.getFinding(findingId))!
  assert.equal(finding.context_id, "ctx-1")

  assert.match(await call("bb_query_findings", { topic: "security" }), /SQL injection/)
  assert.match(await call("bb_search_findings", { query: "needle" }), /SQL injection/)
  assert.match(await call("bb_get_finding", { finding_id: findingId }), /needle body in auth/)
  assert.match(await call("bb_acknowledge_finding", {
    finding_id: findingId,
    agent_id: "reviewer",
  }), /acknowledged by reviewer/)
  assert.match(await call("bb_resolve_finding", {
    finding_id: findingId,
    agent_id: "fixer",
    resolution: "parameterized query",
  }), /resolved by fixer/)

  const taskOutput = await call("bb_create_task", {
    title: "Fix SQL injection",
    description: "Patch auth query",
    type: "fix",
    priority: 1,
    created_by: "scanner",
  })
  const taskId = /Task created: (\S+)/.exec(taskOutput)![1]!
  assert.equal((await blackboard.getTask(taskId))!.context_id, "ctx-1")
  assert.match(await call("bb_get_ready_tasks"), /Fix SQL injection/)
  assert.match(await call("bb_claim_task", {
    task_id: taskId,
    agent_id: "fixer",
  }), /Task claimed: /)
  assert.match(await call("bb_update_task", {
    task_id: taskId,
    status: "working",
    error: "retrying",
  }), /updated to status: working/)
  await call("bb_update_task", { task_id: taskId, error: "" })
  assert.equal((await blackboard.getTask(taskId))!.error, undefined)
  assert.match(await call("bb_complete_task", {
    task_id: taskId,
    findings: [findingId],
    artifacts: [{ name: "report", type: "report", path: "report.md" }],
  }), /Task completed: /)

  const failedTaskOutput = await call("bb_create_task", {
    title: "Fail task",
    type: "test",
    created_by: "scanner",
  })
  const failedTaskId = /Task created: (\S+)/.exec(failedTaskOutput)![1]!
  assert.match(await call("bb_fail_task", {
    task_id: failedTaskId,
    error: "broken",
  }), /Task failed: .*\nError: broken/)
  assert.match(await call("bb_query_tasks", { status: "failed" }), /Fail task/)
  assert.match(await call("bb_search_tasks", { query: "Fix SQL" }), /Fix SQL injection/)
  assert.match(await call("bb_search", { query: "needle" }), /Findings/)
  assert.match(await call("bb_grep", { pattern: "needle body", entity: "finding" }), /needle body/)

  assert.match(await call("bb_recent_activity"), /Recent Activity/)
  const stats = await call("bb_stats")
  assert.match(stats, /Agents: 1/)
  assert.match(stats, /Contexts: 1/)
})

test("graph tools resolve entity IDs, use the plugin namespace, and format responses", async () => {
  const { rpc, blackboard, tools, call } = await setupRuntime()
  assert.equal(
    tools
      .get("bb_link")!
      .input.safeParse({
        src: "a",
        dst: "b",
        relation: "supports",
        weight: 0,
      }).success,
    true,
  )
  const finding = await blackboard.postFinding({
    agent_id: "scanner",
    topic: "security",
    title: "Finding",
    content: "body",
    confidence: 0.8,
  })
  const task = await blackboard.createTask({
    title: "Task",
    type: "fix",
    created_by: "scanner",
  })
  const findingDoc = (await blackboard.store.readById("finding", finding.id))!
  const taskDoc = (await blackboard.store.readById("task", task.id))!

  const linked = await call("bb_link", {
    src: finding.id,
    dst: task.id,
    relation: "derived_from",
    weight: 1.5,
    note: "context",
    properties: { scope: "review" },
  })
  assert.match(linked, /Link created: /)
  const graphLinkCall = rpc.calls.filter((entry) => entry.method === "graphLink").at(-1)!
  assert.equal(graphLinkCall.input.src, findingDoc.hash)
  assert.equal(graphLinkCall.input.dst, taskDoc.hash)
  assert.equal(graphLinkCall.input.ns, BLACKBOARD_GRAPH_NS)
  assert.equal(graphLinkCall.input.weight, 1.5)
  assert.equal(graphLinkCall.input.note, "context")
  assert.equal(graphLinkCall.input.cwd, "/tmp/opencode-project")
  assert.deepEqual(graphLinkCall.input.properties, { scope: "review" })

  assert.match(await call("bb_unlink", {
    src: finding.id,
    dst: task.id,
    relation: "derived_from",
  }), /Link removed: /)
  const graphUnlinkCall = rpc.calls.filter((entry) => entry.method === "graphUnlink").at(-1)!
  assert.equal(graphUnlinkCall.input.ns, BLACKBOARD_GRAPH_NS)
  assert.equal(graphUnlinkCall.input.dryRun, false)

  assert.equal(await call("bb_connections", { path: finding.id }), "No connections found.")

  ;(rpc as any).graphQuery = async (input: any) => ({
    originNode: {
      nodeId: 1n,
      nodeKey: "doc:origin",
      label: finding.title,
      type: "document",
      documentHash: input.documentHash,
      documentPath: "",
      snapshotId: "",
      distance: 0,
      properties: "",
    },
    connectedNodes: [
      {
        nodeId: 2n,
        nodeKey: "doc:peer",
        label: "Peer",
        type: "document",
        documentHash: taskDoc.hash,
        documentPath: taskDoc.path,
        snapshotId: "",
        distance: 1,
        properties: '{"ns":"opencode-blackboard"}',
      },
    ],
    edges: [
      {
        edgeId: 3n,
        srcNodeId: 1n,
        dstNodeId: 2n,
        relation: "derived_from",
        weight: 1,
        properties: "{}",
      },
    ],
    totalNodesFound: 1n,
    totalEdgesTraversed: 1n,
    truncated: false,
    maxDepthReached: 1,
    queryTimeMs: 1n,
    kgAvailable: true,
    warning: "",
    nodeTypeCounts: [],
    relationTypeCounts: [],
  })
  const connections = await call("bb_connections", { path: finding.id, depth: 2 })
  assert.match(connections, /Found 1 connected nodes and 1 edges/)
  assert.match(connections, /Peer/)
  assert.match(connections, /derived_from/)
})

test("graph tools pass non-blackboard paths and KG keys through without scanning documents", async () => {
  const { rpc, call } = await setupRuntime()
  rpc.calls.length = 0
  assert.match(await call("bb_link", {
    src: "entity:einstein",
    dst: "./src/auth.ts",
    relation: "references",
  }), /Link created: /)
  assert.deepEqual(rpc.calls.map((entry) => entry.method), ["graphLink"])
  const linkCall = rpc.calls[0]!.input
  assert.equal(linkCall.src, "entity:einstein")
  assert.equal(linkCall.dst, "./src/auth.ts")
  assert.equal(linkCall.ns, BLACKBOARD_GRAPH_NS)

  let queryInput: any
  ;(rpc as any).graphQuery = async (input: any) => {
    queryInput = input
    rpc.calls.push({ method: "graphQuery", input })
    return {
      originNode: {
        nodeId: 0n,
        nodeKey: "",
        label: "",
        type: "",
        documentHash: "",
        documentPath: "",
        snapshotId: "",
        distance: 0,
        properties: "",
      },
      connectedNodes: [],
      edges: [],
      totalNodesFound: 0n,
      totalEdgesTraversed: 0n,
      truncated: false,
      maxDepthReached: 0,
      queryTimeMs: 0n,
      kgAvailable: true,
      warning: "",
      nodeTypeCounts: [],
      relationTypeCounts: [],
    }
  }
  rpc.calls.length = 0
  assert.equal(await call("bb_connections", { path: "entity:einstein" }), "No connections found.")
  assert.deepEqual(rpc.calls.map((entry) => entry.method), ["graphQuery"])
  assert.equal(queryInput.nodeKey, "entity:einstein")
  assert.equal(queryInput.documentName, "")
  assert.equal(queryInput.documentHash, "")

  await assert.rejects(
    () =>
      call("bb_link", {
        src: "entity:einstein",
        dst: "./src/auth.ts",
        relation: "references",
        properties: { ns: "other" },
      }),
    /conflicts with plugin namespace/,
  )
  await assert.rejects(
    () =>
      call("bb_link", {
        src: "entity:einstein",
        dst: "./src/auth.ts",
        relation: "references",
        note: "one",
        properties: { note: "two" },
      }),
    /conflicts with the note argument/,
  )
})

test("defaultScope option applies when bb_post_finding omits scope", async () => {
  const { blackboard, call } = await setupRuntime({ defaultScope: "session" })
  const output = await call("bb_post_finding", {
    agent_id: "scanner",
    topic: "bug",
    title: "Scoped finding",
    content: "body",
  })
  const id = /Finding posted: (\S+)/.exec(output)![1]!
  assert.equal((await blackboard.getFinding(id))!.scope, "session")
})

test("subscription and notification tools work with filters and mailbox actions", async () => {
  const { blackboard, call } = await setupRuntime()
  assert.match(await call("bb_subscribe", {
    agent_id: "watcher",
    pattern_type: "topic",
    pattern_value: "security",
    severity_filter: ["high"],
    min_confidence: 0.8,
    exclude_self: true,
  }), /Subscription created: sub-/)
  assert.match(await call("bb_list_subscriptions", { agent_id: "watcher" }), /topic:security/)

  assert.match(await call("bb_post_finding", {
    agent_id: "scanner",
    topic: "security",
    title: "High severity issue",
    content: "details",
    confidence: 0.95,
    severity: "high",
  }), /Finding posted/)
  assert.match(await call("bb_notification_count", { agent_id: "watcher" }), /Unread: 1 \| Total: 1/)
  const check = await call("bb_check_notifications", { agent_id: "watcher" })
  assert.match(check, /High severity issue/)
  const notification = (await blackboard.getUnreadNotifications("watcher"))[0]!
  assert.match(await call("bb_mark_notification_read", {
    agent_id: "watcher",
    notification_id: notification.id,
  }), /marked as read/)
  assert.match(await call("bb_notification_count", { agent_id: "watcher" }), /Unread: 0 \| Total: 1/)

  await blackboard.postFinding({
    agent_id: "scanner",
    topic: "security",
    title: "Second issue",
    content: "details",
    confidence: 0.9,
    severity: "high",
  })
  assert.match(await call("bb_mark_all_read", { agent_id: "watcher" }), /Marked 1 notification as read/)
  await blackboard.postFinding({
    agent_id: "scanner",
    topic: "security",
    title: "Third issue",
    content: "details",
    confidence: 0.9,
    severity: "high",
  })
  const third = (await blackboard.getUnreadNotifications("watcher"))[0]!
  assert.match(await call("bb_dismiss_notification", {
    agent_id: "watcher",
    notification_id: third.id,
  }), /dismissed/)
  const subscriptions = await blackboard.listSubscriptions("watcher")
  assert.match(await call("bb_unsubscribe", {
    agent_id: "watcher",
    subscription_id: subscriptions[0]!.id,
  }), /cancelled/)
  assert.equal(await call("bb_list_subscriptions", { agent_id: "watcher" }), "No active subscriptions.")
})

test("current context and default context_id are isolated per session", async () => {
  const { call, state } = await setupRuntime()
  await call("bb_create_context", { id: "ctx-a", name: "A" }, "session-a")
  await call("bb_create_context", { id: "ctx-b", name: "B" }, "session-b")
  assert.equal(state.currentContextBySession?.get("session-a"), "ctx-a")
  assert.equal(state.currentContextBySession?.get("session-b"), "ctx-b")
  assert.match(await call("bb_get_context_summary", {}, "session-a"), /Context: ctx-a/)
  assert.match(await call("bb_get_context_summary", {}, "session-b"), /Context: ctx-b/)

  await call("bb_post_finding", {
    agent_id: "scanner",
    topic: "bug",
    title: "A finding",
    content: "in session a",
  }, "session-a")
  await call("bb_post_finding", {
    agent_id: "scanner",
    topic: "bug",
    title: "B finding",
    content: "in session b",
  }, "session-b")
  const inA = await call("bb_query_findings", {}, "session-a")
  const inB = await call("bb_query_findings", {}, "session-b")
  assert.match(inA, /A finding/)
  assert.doesNotMatch(inA, /B finding/)
  assert.match(inB, /B finding/)
  assert.doesNotMatch(inB, /A finding/)
})

test("compaction hook archives only current-session findings and injects session context", async () => {
  const { blackboard, hooks, call } = await setupRuntime()
  await call("bb_set_context", { context_id: "ctx-compact" }, "session-1")
  await call("bb_create_context", { id: "ctx-compact", name: "Compaction" }, "session-1")
  const sessionFinding = await blackboard.postFinding({
    agent_id: "scanner",
    topic: "bug",
    title: "Session finding",
    content: "temporary",
    confidence: 0.8,
    scope: "session",
    session_id: "session-1",
  })
  const otherFinding = await blackboard.postFinding({
    agent_id: "scanner",
    topic: "bug",
    title: "Other session finding",
    content: "still temporary",
    confidence: 0.8,
    scope: "session",
    session_id: "session-2",
  })
  const hook = hooks.get("compaction")
  assert.ok(hook)
  const event = { sessionID: "session-1", system: [] as Array<{ type: "text"; text: string }> }
  await hook(event as any)
  assert.equal(event.system.length, 1)
  assert.match(event.system[0]!.text, /Blackboard Summary \(Context: ctx-compact\)/)
  assert.match(event.system[0]!.text, /BLACKBOARD_MANIFEST:/)
  assert.equal((await blackboard.getFinding(sessionFinding.id))!.scope, "persistent")
  assert.equal((await blackboard.getFinding(otherFinding.id))!.scope, "session")
})
