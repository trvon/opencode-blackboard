import test from "node:test"
import assert from "node:assert/strict"

import { YamsBlackboard } from "../src/blackboard.js"
import { META } from "../src/document_store.js"
import { FakeYamsRpc } from "./helpers/fake_yams_store.js"

function setup(options: { instanceId?: string; defaultScope?: "session" | "persistent" } = {}) {
  const rpc = new FakeYamsRpc()
  const bb = new YamsBlackboard(rpc.asRpc(), {
    instanceId: options.instanceId ?? "inst-test",
    defaultScope: options.defaultScope ?? "persistent",
  })
  return { rpc, bb }
}

test("agent registration creates metadata-backed document and re-register updates metadata only", async () => {
  const { rpc, bb } = setup()
  const agent = await bb.registerAgent({
    id: "scanner",
    name: "Scanner",
    capabilities: ["security", "audit"],
    status: "active",
  })
  assert.equal(agent.id, "scanner")
  assert.equal(agent.status, "active")
  assert.ok(agent.registered_at)

  const path = "blackboard/agents/scanner.json"
  const original = rpc.peek(path)!
  assert.equal(original.metadata[META.rev], "1")
  assert.equal(original.metadata[META.kind], "agent")
  assert.equal(original.metadata[META.status], "active")
  assert.equal(original.metadata.owner, "opencode")
  assert.ok(original.tags.includes("agent"))
  assert.ok(original.tags.includes("inst:inst-test"))
  assert.ok(original.tags.includes("capability:security"))
  assert.ok(original.tags.includes("status:active"))
  assert.equal(rpc.calls.filter((call) => call.method === "addDocument").length, 1)
  const addInput = rpc.calls.find((call) => call.method === "addDocument")!.input
  assert.equal(addInput.waitForProcessing, true)
  assert.equal(addInput.expectHash, "none")

  const listed = await bb.listAgents()
  assert.equal(listed.length, 1)
  assert.deepEqual(listed[0]!.capabilities, ["security", "audit"])
  assert.equal((await bb.listAgents({ instance_id: "other" })).length, 0)

  const updated = await bb.registerAgent({
    id: "scanner",
    name: "Scanner v2",
    capabilities: ["review"],
    version: "2",
    status: "idle",
  })
  assert.equal(updated.name, "Scanner v2")
  assert.deepEqual(updated.capabilities, ["review"])
  assert.equal(updated.status, "idle")
  const after = rpc.peek(path)!
  assert.equal(after.hash, original.hash, "content must remain immutable")
  assert.equal(after.contentText, original.contentText)
  assert.equal(after.metadata[META.rev], "2")
  assert.equal(after.metadata.bb_name, "Scanner v2")
  assert.equal(after.metadata.bb_status, "idle")
  assert.ok(!after.tags.includes("capability:security"))
  assert.ok(after.tags.includes("capability:review"))
  assert.ok(!after.tags.includes("status:active"))
  assert.ok(after.tags.includes("status:idle"))
  assert.equal(rpc.calls.filter((call) => call.method === "addDocument").length, 1)

  await bb.updateAgentStatus("scanner", "offline")
  assert.equal((await bb.getAgent("scanner"))!.status, "offline")
})

test("finding lifecycle updates metadata and tags with CAS while content stays immutable", async () => {
  const { rpc, bb } = setup()
  const finding = await bb.postFinding({
    agent_id: "scanner",
    topic: "security",
    title: "Injection finding",
    content: "needle content in body",
    confidence: 0.9,
    severity: "high",
    scope: "persistent",
    context_id: "ctx-a",
  })
  assert.match(finding.id, /^f-/)
  assert.equal(finding.status, "published")
  const path = `blackboard/findings/${encodeURIComponent(finding.id)}.json`
  const original = rpc.peek(path)!
  assert.ok(original.tags.includes("finding"))
  assert.ok(original.tags.includes("topic:security"))
  assert.ok(original.tags.includes("agent:scanner"))
  assert.ok(original.tags.includes("severity:high"))
  assert.ok(original.tags.includes("ctx:ctx-a"))
  assert.ok(original.tags.includes("status:published"))

  const fetched = await bb.getFinding(finding.id)
  assert.equal(fetched?.content, "needle content in body")

  const byTopic = await bb.queryFindings({ topic: "security", limit: 10, offset: 0 })
  assert.equal(byTopic.length, 1)
  const bySeverity = await bb.queryFindings({
    severity: ["high", "critical"],
    min_confidence: 0.8,
    limit: 10,
    offset: 0,
  })
  assert.equal(bySeverity.length, 1)
  assert.equal(
    (await bb.queryFindings({ severity: ["low"], limit: 10, offset: 0 })).length,
    0,
  )

  await bb.acknowledgeFinding(finding.id, "reviewer")
  const acknowledged = await bb.getFinding(finding.id)
  assert.equal(acknowledged?.status, "acknowledged")
  assert.equal(acknowledged?.acknowledged_by, "reviewer")
  assert.ok(acknowledged?.acknowledged_at)
  const ackDoc = rpc.peek(path)!
  assert.equal(ackDoc.hash, original.hash)
  assert.ok(!ackDoc.tags.includes("status:published"))
  assert.ok(ackDoc.tags.includes("status:acknowledged"))

  await bb.resolveFinding(finding.id, "fixer", "patched")
  const resolved = await bb.getFinding(finding.id)
  assert.equal(resolved?.status, "resolved")
  assert.equal(resolved?.resolved_by, "fixer")
  assert.equal(resolved?.resolution, "patched")
  assert.ok(resolved?.resolved_at)
  const resolvedDoc = rpc.peek(path)!
  assert.equal(resolvedDoc.hash, original.hash)
  assert.equal(resolvedDoc.metadata[META.rev], "3")
  assert.ok(resolvedDoc.tags.includes("status:resolved"))
  assert.ok(!resolvedDoc.tags.includes("status:acknowledged"))

  assert.equal((await bb.queryFindings({ status: "published" })).length, 0)
  assert.equal((await bb.queryFindings({ status: "resolved" })).length, 1)

  const searched = await bb.searchFindings("needle", { topic: "security", limit: 5 })
  assert.equal(searched.length, 1)
  const searchCall = rpc.calls.filter((call) => call.method === "searchDocuments").at(-1)!
  assert.equal(searchCall.input.searchType, "hybrid")
  assert.deepEqual(searchCall.input.tags, ["finding", "topic:security"])

  const grepped = await bb.grep("needle content")
  assert.equal(grepped.length, 1)
  assert.ok(grepped[0]!.matches.some((line) => line.includes("needle content")))
})

test("findings share across instances by default and filter by instance tag explicitly", async () => {
  const first = setup({ instanceId: "inst-one" })
  const second = new YamsBlackboard(first.rpc.asRpc(), { instanceId: "inst-two" })
  await first.bb.postFinding({
    agent_id: "a",
    topic: "bug",
    title: "First",
    content: "first",
    confidence: 0.8,
    scope: "persistent",
  })
  await second.postFinding({
    agent_id: "b",
    topic: "bug",
    title: "Second",
    content: "second",
    confidence: 0.8,
    scope: "persistent",
  })
  assert.equal((await first.bb.queryFindings({ limit: 10, offset: 0 })).length, 2)
  const one = await first.bb.queryFindings({ instance_id: "inst-one", limit: 10, offset: 0 })
  assert.equal(one.length, 1)
  assert.equal(one[0]!.title, "First")

  const unified = await first.bb.search("second", { limit: 10 })
  assert.equal(unified.findings.length, 1)
})

test("task lifecycle, dependencies, metadata arrays, and concurrent claim CAS", async () => {
  const { rpc, bb } = setup()
  const task = await bb.createTask({
    title: "Fix injection",
    description: "Patch query",
    type: "fix",
    priority: 1,
    created_by: "agent-a",
    context_id: "ctx-a",
  })
  assert.equal(task.status, "pending")
  assert.equal(task.priority, 1)
  const path = `blackboard/tasks/${encodeURIComponent(task.id)}.json`
  const original = rpc.peek(path)!
  assert.ok(original.tags.includes("task"))
  assert.ok(original.tags.includes("type:fix"))
  assert.ok(original.tags.includes("priority:1"))
  assert.ok(original.tags.includes("creator:agent-a"))
  assert.ok(original.tags.includes("status:pending"))

  const [firstClaim, secondClaim] = await Promise.all([
    bb.claimTask(task.id, "agent-a"),
    bb.claimTask(task.id, "agent-b"),
  ])
  const winners = [firstClaim, secondClaim].filter((claimed) => claimed !== null)
  assert.equal(winners.length, 1)
  assert.equal(winners[0]!.status, "claimed")
  assert.ok(winners[0]!.assigned_to === "agent-a" || winners[0]!.assigned_to === "agent-b")
  const claimedDoc = rpc.peek(path)!
  assert.equal(claimedDoc.hash, original.hash)
  assert.ok(claimedDoc.tags.includes("status:claimed"))
  assert.ok(!claimedDoc.tags.includes("status:pending"))
  assert.ok(claimedDoc.tags.some((tag) => tag.startsWith("assignee:agent-")))

  const dependent = await bb.createTask({
    title: "Verify fix",
    type: "test",
    priority: 0,
    created_by: "agent-a",
    depends_on: [task.id],
  })
  assert.equal((await bb.getReadyTasks()).some((candidate) => candidate.id === dependent.id), false)

  const completed = await bb.completeTask(task.id, {
    findings: ["f-1", "f-2"],
    artifacts: [{ name: "report", type: "report", path: "r.md" }],
  })
  assert.equal(completed?.status, "completed")
  assert.deepEqual(completed?.findings, ["f-1", "f-2"])
  assert.equal(completed?.artifacts?.[0]?.name, "report")
  assert.ok(completed?.completed_at)
  const completedDoc = rpc.peek(path)!
  assert.equal(completedDoc.metadata[META.rev], "3")
  assert.ok(completedDoc.tags.includes("status:completed"))
  assert.ok(!completedDoc.tags.includes("status:claimed"))
  assert.ok(completedDoc.tags.some((tag) => tag.startsWith("assignee:agent-")))
  assert.equal(completedDoc.hash, original.hash)

  const ready = await bb.getReadyTasks()
  assert.equal(ready[0]!.id, dependent.id)

  const working = await bb.updateTask(task.id, { status: "working", error: "retry" })
  assert.equal(working?.status, "working")
  assert.equal(working?.error, "retry")
  const failed = await bb.failTask(task.id, "broken")
  assert.equal(failed?.status, "failed")
  assert.equal(failed?.error, "broken")

  const queried = await bb.queryTasks({ status: "failed", assigned_to: "nobody" })
  assert.equal(queried.length, 0)
  const byType = await bb.queryTasks({ type: "fix", limit: 10, offset: 0 })
  assert.equal(byType.length, 1)
})

test("context summary, compaction manifest, hydration, and session archive", async () => {
  const { rpc, bb } = setup()
  const ctx = await bb.createContext("audit-1", "Audit", "Full audit")
  assert.equal(ctx.status, "active")
  assert.deepEqual(ctx.findings, [])
  assert.equal((await bb.getContext("audit-1"))?.name, "Audit")

  const finding = await bb.postFinding({
    agent_id: "scanner",
    topic: "security",
    title: "Found issue",
    content: "details",
    confidence: 0.9,
    context_id: "audit-1",
    scope: "persistent",
  })
  const task = await bb.createTask({
    title: "Fix issue",
    type: "fix",
    priority: 1,
    created_by: "scanner",
    context_id: "audit-1",
  })

  const summary = await bb.getContextSummary("audit-1")
  assert.match(summary, /Blackboard Summary \(Context: audit-1\)/)
  assert.match(summary, /Agents Active/)
  assert.match(summary, /Key Findings/)

  const { manifest, markdown } = await bb.getContextSummaryWithManifest("audit-1")
  assert.match(markdown, /Blackboard Summary/)
  assert.equal(manifest.contextId, "audit-1")
  assert.equal(manifest.findingIds[0]?.id, finding.id)
  assert.equal(manifest.taskIds[0]?.id, task.id)
  assert.equal(manifest.stats.totalFindings, 1)
  assert.equal(manifest.stats.activeTasks, 0)

  const loaded = await bb.getCompactionManifest("audit-1")
  assert.equal(loaded?.timestamp, manifest.timestamp)
  const hydrated = await bb.hydrateFromManifest(manifest)
  assert.equal(hydrated.findings[0]?.id, finding.id)
  assert.equal(hydrated.tasks[0]?.id, task.id)

  const sessionFinding = await bb.postFinding({
    agent_id: "scanner",
    topic: "bug",
    title: "Temporary",
    content: "temp",
    confidence: 0.5,
    scope: "session",
    session_id: "sess-1",
  })
  const sessionPath = `blackboard/findings/${encodeURIComponent(sessionFinding.id)}.json`
  const beforeArchive = rpc.peek(sessionPath)!
  await bb.archiveSessionFindings("sess-1")
  const archived = await bb.getFinding(sessionFinding.id)
  assert.equal(archived?.scope, "persistent")
  const afterArchive = rpc.peek(sessionPath)!
  assert.equal(afterArchive.hash, beforeArchive.hash)
  assert.ok(afterArchive.tags.includes("archived:sess-1"))
  assert.ok(afterArchive.tags.includes("scope:persistent"))
  assert.ok(!afterArchive.tags.includes("scope:session"))
  assert.ok(afterArchive.tags.includes("status:published"))
  assert.equal((await bb.queryFindings({ scope: "session" })).length, 0)
})

test("subscriptions trigger notifications and mailbox lifecycle works", async () => {
  const { bb } = setup()
  const subscription = await bb.createSubscription({
    subscriber_id: "agent-b",
    pattern_type: "topic",
    pattern_value: "security",
    filters: { severity: ["high"], exclude_self: true },
  })
  await bb.createSubscription({
    subscriber_id: "agent-a",
    pattern_type: "topic",
    pattern_value: "security",
    filters: { exclude_self: true },
  })
  assert.equal((await bb.listSubscriptions("agent-b")).length, 1)

  const finding = await bb.postFinding({
    agent_id: "agent-a",
    topic: "security",
    title: "High issue",
    content: "details",
    confidence: 0.9,
    severity: "high",
  })
  assert.equal((await bb.getNotificationCount("agent-a")).total, 0)
  assert.deepEqual(await bb.getNotificationCount("agent-b"), { unread: 1, total: 1 })
  const unread = await bb.getUnreadNotifications("agent-b")
  assert.equal(unread.length, 1)
  assert.equal(unread[0]!.event_type, "finding_created")
  assert.equal(unread[0]!.source_id, finding.id)
  assert.equal(unread[0]!.subscription_id, subscription.id)

  assert.equal(await bb.markNotificationRead("agent-b", unread[0]!.id), true)
  assert.deepEqual(await bb.getNotificationCount("agent-b"), { unread: 0, total: 1 })
  assert.equal((await bb.getUnreadNotifications("agent-b")).length, 0)
  assert.equal(await bb.dismissNotification("agent-b", unread[0]!.id), true)

  await bb.postFinding({
    agent_id: "agent-a",
    topic: "security",
    title: "Another high issue",
    content: "details 2",
    confidence: 0.8,
    severity: "high",
  })
  assert.equal(await bb.markAllNotificationsRead("agent-b"), 1)
  assert.equal(await bb.cancelSubscription("agent-b", subscription.id), true)
  assert.equal((await bb.listSubscriptions("agent-b")).length, 0)

  assert.equal((await bb.searchTasks("Fix", { limit: 5 })).length, 0)
  assert.equal((await bb.grep("High issue", { entity: "finding", limit: 5 })).length, 1)
})

test("legacy documents without bb_rev backfill common metadata on mutation", async () => {
  const { rpc, bb } = setup({ instanceId: "inst-test" })
  const legacyFinding = {
    id: "legacy-1",
    agent_id: "scanner",
    topic: "bug",
    title: "Legacy finding",
    content: "legacy body",
    confidence: 0.7,
    status: "published",
    scope: "persistent",
    created_at: "2026-01-01T00:00:00.000Z",
  }
  const path = "blackboard/findings/legacy-1.json"
  const before = rpc.insertRaw({
    path,
    content: JSON.stringify(legacyFinding),
    metadata: { owner: "opencode" },
    tags: ["finding", "inst:old", "topic:bug", "scope:persistent", "status:published"],
  })
  const found = await bb.getFinding("legacy-1")
  assert.equal(found?.title, "Legacy finding")
  const listedLegacy = await bb.queryFindings({ topic: "bug", limit: 10, offset: 0 })
  assert.equal(listedLegacy.some((entry) => entry.id === "legacy-1"), true)
  await bb.resolveFinding("legacy-1", "fixer", "done")
  const after = rpc.peek(path)!
  assert.equal(after.hash, before.hash)
  assert.equal(after.metadata[META.rev], "2")
  assert.equal(after.metadata[META.kind], "finding")
  assert.equal(after.metadata[META.id], "legacy-1")
  assert.equal(after.metadata[META.status], "resolved")
  assert.ok(after.tags.includes("status:resolved"))
  assert.ok(!after.tags.includes("status:published"))
  const resolved = await bb.getFinding("legacy-1")
  assert.equal(resolved?.status, "resolved")
  assert.equal(resolved?.resolution, "done")
})

test("queryFindings filters client-side without truncating older matching rows", async () => {
  const { bb } = setup()
  const matching = await bb.postFinding({
    agent_id: "scanner",
    topic: "security",
    title: "Matching older",
    content: "matching",
    confidence: 0.95,
    severity: "high",
    scope: "persistent",
  })
  for (let i = 0; i < 4; i += 1) {
    await bb.postFinding({
      agent_id: "scanner",
      topic: "security",
      title: `Newer low ${i}`,
      content: "low",
      confidence: 0.2,
      severity: "low",
      scope: "persistent",
    })
  }
  const byMinConfidence = await bb.queryFindings({
    min_confidence: 0.8,
    limit: 1,
    offset: 0,
  })
  assert.equal(byMinConfidence.length, 1)
  assert.equal(byMinConfidence[0]!.id, matching.id)

  const byMultiSeverity = await bb.queryFindings({
    severity: ["high", "critical"],
    limit: 5,
    offset: 0,
  })
  assert.equal(byMultiSeverity.length, 1)
  assert.equal(byMultiSeverity[0]!.id, matching.id)
})

test("concurrent agent registration converges on one immutable document", async () => {
  const { rpc, bb } = setup()
  const [a, b] = await Promise.all([
    bb.registerAgent({
      id: "racer",
      name: "Racer",
      capabilities: ["a"],
      status: "active",
    }),
    bb.registerAgent({
      id: "racer",
      name: "Racer",
      capabilities: ["a"],
      status: "active",
    }),
  ])
  assert.equal(a.id, "racer")
  assert.equal(b.id, "racer")
  assert.equal((await bb.listAgents()).length, 1)
  assert.ok(rpc.calls.filter((call) => call.method === "addDocument").length <= 2)
  const doc = rpc.peek("blackboard/agents/racer.json")!
  assert.ok(Number(doc.metadata[META.rev]) >= 2)
})

test("notification filters require matching severity/confidence and stay instance-scoped", async () => {
  const { rpc, bb } = setup({ instanceId: "inst-one" })
  const other = new YamsBlackboard(rpc.asRpc(), { instanceId: "inst-two" })
  await bb.createSubscription({
    subscriber_id: "watcher",
    pattern_type: "topic",
    pattern_value: "security",
    filters: { severity: ["high"], min_confidence: 0.8, exclude_self: true },
  })
  await other.createSubscription({
    subscriber_id: "watcher",
    pattern_type: "topic",
    pattern_value: "security",
    filters: { severity: ["high"], min_confidence: 0.8, exclude_self: true },
  })
  await other.postFinding({
    agent_id: "agent-a",
    topic: "security",
    title: "Other instance high",
    content: "details",
    confidence: 0.95,
    severity: "high",
  })
  assert.equal((await other.getUnreadNotifications("watcher")).length, 1)
  assert.equal((await bb.getUnreadNotifications("watcher")).length, 0)
  assert.equal((await bb.getNotificationCount("watcher")).unread, 0)

  await bb.postFinding({
    agent_id: "agent-a",
    topic: "security",
    title: "Missing severity",
    content: "details",
    confidence: 0.95,
  })
  await bb.postFinding({
    agent_id: "agent-a",
    topic: "security",
    title: "Low confidence",
    content: "details",
    confidence: 0.4,
    severity: "high",
  })
  await bb.postFinding({
    agent_id: "agent-a",
    topic: "security",
    title: "Low severity",
    content: "details",
    confidence: 0.95,
    severity: "low",
  })
  assert.equal((await bb.getNotificationCount("watcher")).total, 0)
  await bb.postFinding({
    agent_id: "agent-a",
    topic: "security",
    title: "Accepted",
    content: "details",
    confidence: 0.9,
    severity: "high",
  })
  assert.deepEqual(await bb.getNotificationCount("watcher"), { unread: 1, total: 1 })
})

test("session archive only affects the archiving instance", async () => {
  const { rpc, bb } = setup({ instanceId: "inst-one" })
  const other = new YamsBlackboard(rpc.asRpc(), { instanceId: "inst-two" })
  const own = await bb.postFinding({
    agent_id: "a",
    topic: "bug",
    title: "Own session finding",
    content: "own",
    confidence: 0.8,
    scope: "session",
    session_id: "sess-one",
  })
  const sibling = await bb.postFinding({
    agent_id: "a",
    topic: "bug",
    title: "Other session finding in same instance",
    content: "sibling",
    confidence: 0.8,
    scope: "session",
    session_id: "sess-two",
  })
  const foreign = await other.postFinding({
    agent_id: "b",
    topic: "bug",
    title: "Foreign session finding",
    content: "foreign",
    confidence: 0.8,
    scope: "session",
    session_id: "sess-one",
  })
  await bb.archiveSessionFindings("sess-one")
  assert.equal((await bb.getFinding(own.id))!.scope, "persistent")
  assert.equal((await bb.getFinding(sibling.id))!.scope, "session")
  assert.equal((await other.getFinding(foreign.id))!.scope, "session")
})

test("legacy non-finding documents infer kind from tags during backfill and list by owner", async () => {
  const { rpc, bb } = setup()
  const legacyTask = {
    id: "legacy-task",
    title: "Legacy task",
    type: "fix",
    priority: 2,
    status: "pending",
    created_by: "creator",
  }
  const path = "blackboard/tasks/legacy-task.json"
  rpc.insertRaw({
    path,
    content: JSON.stringify(legacyTask),
    metadata: { owner: "opencode" },
    tags: [
      "task",
      "inst:old",
      "type:fix",
      "status:pending",
      "priority:2",
      "creator:creator",
    ],
  })
  const listed = await bb.queryTasks({ status: "pending", limit: 10, offset: 0 })
  assert.equal(listed.length, 1)
  assert.equal(listed[0]!.id, "legacy-task")
  const claimed = await bb.claimTask("legacy-task", "agent-x")
  assert.equal(claimed?.status, "claimed")
  const after = rpc.peek(path)!
  assert.equal(after.metadata[META.kind], "task")
  assert.equal(after.metadata[META.rev], "2")
})

test("concurrent task completion emits one completion notification", async () => {
  const { bb } = setup()
  await bb.createSubscription({
    subscriber_id: "watcher",
    pattern_type: "status",
    pattern_value: "completed",
    filters: { exclude_self: true },
  })
  const task = await bb.createTask({
    title: "Complete once",
    type: "fix",
    priority: 1,
    created_by: "creator",
  })
  const results = await Promise.all([bb.completeTask(task.id), bb.completeTask(task.id)])
  assert.equal(results.filter((result) => result !== null).length, 2)
  assert.equal((await bb.getNotificationCount("watcher")).total, 1)
})

test("stats aggregate agents, findings, tasks, and contexts", async () => {
  const { bb } = setup()
  await bb.registerAgent({
    id: "scanner",
    name: "Scanner",
    capabilities: ["security"],
  })
  await bb.postFinding({
    agent_id: "scanner",
    topic: "security",
    title: "Issue",
    content: "details",
    confidence: 0.8,
    severity: "high",
  })
  await bb.createTask({ title: "Task", type: "fix", created_by: "scanner" })
  await bb.createContext("ctx", "Context")
  const stats = await bb.getStats()
  assert.equal(stats.agents, 1)
  assert.equal(stats.findings.total, 1)
  assert.equal(stats.findings.by_topic["security"], 1)
  assert.equal(stats.findings.by_severity["high"], 1)
  assert.equal(stats.tasks.total, 1)
  assert.equal(stats.tasks.by_type["fix"], 1)
  assert.equal(stats.contexts, 1)
})
