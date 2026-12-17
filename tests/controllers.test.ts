import test from "node:test"
import assert from "node:assert/strict"

import { YamsBlackboard } from "../src/blackboard.js"
import {
  cronToNextFire,
  parseDurationMs,
  parseInterval,
} from "../src/controllers/cron.js"
import { ControllerRuntime } from "../src/controllers/runtime.js"
import { registerBlackboardPlugin } from "../src/runtime.js"
import { createFakePluginContext } from "./helpers/fake_plugin_context.js"
import { FakeYamsRpc } from "./helpers/fake_yams_store.js"

const workflowDefinition = {
  version: 1,
  initialState: "investigate",
  states: {
    investigate: {
      prompt: "Find and verify the root cause.",
      task: { subject: "Investigate regression", description: "Find root cause" },
      on: { found: "fix", blocked: "blocked" },
    },
    fix: {
      prompt: "Implement and validate the fix.",
      on: { pass: "validate", regressed: "investigate" },
      maxAttempts: 2,
    },
    validate: { prompt: "Validate the fix.", on: { validated: "done" } },
    done: { prompt: "Report completion.", terminal: "completed" },
    blocked: { prompt: "Report the blocker.", terminal: "paused" },
  },
}

async function setupControllerRuntime() {
  const rpc = new FakeYamsRpc()
  const blackboard = new YamsBlackboard(rpc.asRpc(), { instanceId: "inst-ctrl" })
  const harness = createFakePluginContext()
  const runtime = new ControllerRuntime(harness.ctx, blackboard)
  await runtime.start()
  return { rpc, blackboard, harness, runtime }
}

test("loop tools create, list, nudge once per iteration, update, pause, and delete", async () => {
  const rpc = new FakeYamsRpc()
  const blackboard = new YamsBlackboard(rpc.asRpc(), { instanceId: "inst-loop" })
  const harness = createFakePluginContext()
  const cleanup = await registerBlackboardPlugin(harness.ctx, blackboard, {})
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const tool = harness.tools.get(name)
    assert.ok(tool, `missing tool ${name}`)
    const result = await tool.execute(args, {
      sessionID: "session-loop",
      signal: new AbortController().signal,
    })
    return result.content as string
  }
  try {
    const created = await call("bb_loop_create", {
      prompt: "Check the build",
      trigger: "dynamic",
      state: "starting",
    })
    assert.match(created, /Loop #loop-.*\[active\]/)
    const id = /Loop #(\S+)/.exec(created)![1]!
    assert.match(await call("bb_loop_list"), /Check the build/)

    const idle = harness.hooks.get("experimental.idle")!
    await idle({ sessionID: "session-loop", background: [] })
    assert.equal(harness.syntheticCalls.length, 1)
    assert.match(harness.syntheticCalls[0].text, /Check the build/)
    assert.equal(harness.syntheticCalls[0].delivery, "queue")

    // Same iteration does not nudge again.
    await idle({ sessionID: "session-loop", background: [] })
    assert.equal(harness.syntheticCalls.length, 1)

    // Background work suppresses idle nudges.
    await call("bb_loop_update", {
      id,
      status: "continue",
      state: "tests passing",
      metrics: "2/3",
    })
    await idle({ sessionID: "session-loop", background: [{ kind: "shell" }] })
    assert.equal(harness.syntheticCalls.length, 1)
    await idle({ sessionID: "session-loop", background: [] })
    assert.equal(harness.syntheticCalls.length, 2)
    assert.match(harness.syntheticCalls[1].text, /tests passing/)
    assert.match(harness.syntheticCalls[1].text, /2\/3/)

    const paused = await call("bb_loop_update", { id, status: "paused", state: "waiting" })
    assert.match(paused, /\[paused\]/)
    const deleted = await call("bb_loop_delete", { id })
    assert.match(deleted, /deleted/)
    assert.equal(await call("bb_loop_list"), "No loops found.")
  } finally {
    await cleanup()
  }
})

test("cron loop tick CAS-fires once and retires at max_fires", async () => {
  const { harness, runtime } = await setupControllerRuntime()
  try {
    const loop = await runtime.createLoop(
      {
        prompt: "Scheduled check",
        trigger: "cron",
        schedule: "*/5 * * * *",
        max_fires: 2,
      },
      "session-cron",
    )
    assert.ok(loop.nextFireAt && loop.nextFireAt > Date.now())
    const firstDue = loop.nextFireAt!
    await runtime.tick(firstDue + 1)
    assert.equal(harness.syntheticCalls.length, 1)
    assert.match(harness.syntheticCalls[0].text, /Scheduled check/)
    await runtime.tick(firstDue + 1)
    assert.equal(harness.syntheticCalls.length, 1)
    const afterFirst = (await runtime.listLoops({ session_id: "session-cron" }))[0]!
    assert.equal(afterFirst.fireCount, 1)
    assert.equal(afterFirst.status, "active")
    assert.ok(afterFirst.nextFireAt && afterFirst.nextFireAt > firstDue)
    await runtime.tick(afterFirst.nextFireAt! + 1)
    assert.equal(harness.syntheticCalls.length, 2)
    const completed = (await runtime.listLoops({ session_id: "session-cron" }))[0]!
    assert.equal(completed.status, "completed")
    assert.equal(completed.fireCount, 2)
  } finally {
    await runtime.stop()
  }
})

test("workflow requires claim, enforces outcome attempts, transitions atomically, and nudges once", async () => {
  const { harness, runtime } = await setupControllerRuntime()
  try {
    const workflow = await runtime.createWorkflow(
      { goal: "Fix regression", definition: JSON.stringify(workflowDefinition) },
      "session-wf",
    )
    assert.equal(workflow.status, "active")
    assert.equal(workflow.state.currentState, "investigate")
    assert.equal(workflow.state.leaseOwner, undefined)
    assert.deepEqual(
      runtime.workflowView(workflow).match(/Allowed outcomes: .*/)?.[0],
      "Allowed outcomes: found, blocked",
    )

    await assert.rejects(
      () => runtime.transitionWorkflow(workflow.id, { outcome: "found", evidence: "x" }, "session-wf"),
      /bb_workflow_claim/,
    )
    const claimed = await runtime.claimWorkflow(workflow.id, "session-wf")
    assert.equal(claimed.state.leaseOwner, `session-wf:${runtime.runtimeId}`)
    await assert.rejects(
      () => runtime.claimWorkflow(workflow.id, "session-other"),
      /lease is held/,
    )

    const fix = await runtime.transitionWorkflow(
      workflow.id,
      { outcome: "found", evidence: "null config reaches parser" },
      "session-wf",
    )
    assert.equal(fix.state.currentState, "fix")
    assert.equal(fix.state.transitionSeq, 1)
    assert.equal(fix.state.lastTransition?.evidence, "null config reaches parser")
    assert.equal(fix.state.leaseOwner, undefined)

    // Idle nudge once for the new state.
    await runtime.handleIdle({ sessionID: "session-wf", background: [] })
    assert.equal(harness.syntheticCalls.length, 1)
    assert.match(harness.syntheticCalls[0].text, /Implement and validate the fix/)
    await runtime.handleIdle({ sessionID: "session-wf", background: [] })
    assert.equal(harness.syntheticCalls.length, 1)

    await runtime.claimWorkflow(workflow.id, "session-wf")
    const validate = await runtime.transitionWorkflow(
      workflow.id,
      { outcome: "pass", evidence: "tests pass" },
      "session-wf",
    )
    assert.equal(validate.state.currentState, "validate")
    await runtime.claimWorkflow(workflow.id, "session-wf")
    const done = await runtime.transitionWorkflow(
      workflow.id,
      { outcome: "validated", evidence: "verified" },
      "session-wf",
    )
    assert.equal(done.status, "completed")
    assert.equal(done.state.currentState, "done")
    await assert.rejects(
      () => runtime.claimWorkflow(workflow.id, "session-wf"),
      /not active/,
    )
  } finally {
    await runtime.stop()
  }
})

test("cron and duration helpers validate intervals and compute future fires", () => {
  assert.equal(parseInterval("5m").cron, "*/5 * * * *")
  assert.equal(parseInterval("30s").cron, "*/1 * * * *")
  assert.equal(parseInterval("*/7 * * * *").cron, "*/7 * * * *")
  assert.throws(() => parseInterval("0m"), /greater than zero/)
  assert.throws(() => parseInterval("0s"), /greater than zero/)
  assert.throws(() => parseInterval("bogus"), /Cannot parse/)
  assert.equal(parseDurationMs("2m"), 120_000)
  assert.throws(() => parseDurationMs("0m"), /Invalid duration/)
  const now = new Date("2026-01-01T12:03:10Z")
  const next = cronToNextFire("*/5 * * * *", now)
  assert.equal(next.toISOString(), "2026-01-01T12:05:00.000Z")
  assert.ok(next.getTime() > now.getTime())
})

test("experimental.idle hook swallows daemon failures and schedules retry", async () => {
  const rpc = new FakeYamsRpc()
  const originalList = rpc.listDocuments.bind(rpc) as (...args: any[]) => any
  let failLists = true
  ;(rpc as any).listDocuments = async (...args: any[]) => {
    if (failLists) throw new Error("daemon unavailable")
    return originalList(...args)
  }
  const blackboard = new YamsBlackboard(rpc.asRpc(), { instanceId: "inst-offline" })
  const harness = createFakePluginContext({}, {
    subscribe: () => (async function* () {})(),
  })
  const runtime = new ControllerRuntime(harness.ctx, blackboard)
  await runtime.start()
  try {
    const idle = harness.hooks.get("experimental.idle")!
    await idle({ sessionID: "session-offline", background: [] })
    failLists = false
    await runtime.reloadSchedule()
  } finally {
    await runtime.stop()
  }
})

test("controller runtime isolates schedulers and cleanup to its own instance", async () => {
  const rpc = new FakeYamsRpc()
  const blackboardA = new YamsBlackboard(rpc.asRpc(), { instanceId: "inst-a" })
  const blackboardB = new YamsBlackboard(rpc.asRpc(), { instanceId: "inst-b" })
  const harnessA = createFakePluginContext()
  const harnessB = createFakePluginContext()
  const runtimeA = new ControllerRuntime(harnessA.ctx, blackboardA)
  const runtimeB = new ControllerRuntime(harnessB.ctx, blackboardB)
  await runtimeA.start()
  await runtimeB.start()
  try {
    const loop = await runtimeA.createLoop(
      { prompt: "A loop", trigger: "cron", schedule: "*/5 * * * *" },
      "session-a",
    )
    await runtimeB.tick((loop.nextFireAt ?? Date.now()) + 60_000)
    assert.equal(harnessA.syntheticCalls.length, 0)
    assert.equal(harnessB.syntheticCalls.length, 0)
    const [stillActive] = await runtimeA.listLoops({ session_id: "session-a" })
    assert.equal(stillActive?.status, "active")
    await runtimeA.tick((loop.nextFireAt ?? Date.now()) + 1)
    assert.equal(harnessA.syntheticCalls.length, 1)
    assert.equal(harnessB.syntheticCalls.length, 0)
  } finally {
    await runtimeA.stop()
    await runtimeB.stop()
  }
})

test("dynamic loop with next_interval is skipped on immediate idle and woken when due", async () => {
  const { harness, runtime } = await setupControllerRuntime()
  try {
    const loop = await runtime.createLoop(
      { prompt: "Delayed dynamic check", trigger: "dynamic" },
      "session-delay",
    )
    await runtime.updateLoop({ id: loop.id, status: "continue", next_interval: "2m" })
    await runtime.handleIdle({ sessionID: "session-delay", background: [] })
    assert.equal(harness.syntheticCalls.length, 0)
    const [updated] = await runtime.listLoops({ session_id: "session-delay" })
    assert.ok(updated?.nextFireAt && updated.nextFireAt > Date.now())
    await runtime.tick(updated.nextFireAt! + 1)
    assert.equal(harness.syntheticCalls.length, 1)
    assert.match(harness.syntheticCalls[0].text, /Delayed dynamic check/)
    const [after] = await runtime.listLoops({ session_id: "session-delay" })
    assert.equal(after?.fireCount, 1)
  } finally {
    await runtime.stop()
  }
})

function createEventStream() {
  interface Subscription {
    queue: any[]
    wake?: () => void
    closed: boolean
    signal?: AbortSignal
  }
  const subscriptions: Subscription[] = []
  const notify = (sub: Subscription) => {
    const resolve = sub.wake
    sub.wake = undefined
    resolve?.()
  }
  return {
    subscribe(options: any) {
      const sub: Subscription = {
        queue: [],
        closed: false,
        signal: options.signal,
      }
      subscriptions.push(sub)
      options.signal?.addEventListener(
        "abort",
        () => {
          sub.closed = true
          notify(sub)
        },
        { once: true },
      )
      return (async function* () {
        while (!sub.closed) {
          if (sub.queue.length === 0) {
            await new Promise<void>((resolve) => {
              sub.wake = resolve
            })
          }
          if (sub.closed) return
          yield sub.queue.shift()
        }
      })()
    },
    push(event: any) {
      const sub = [...subscriptions].reverse().find((candidate) => !candidate.closed)
      if (!sub) return
      sub.queue.push(event)
      notify(sub)
    },
    get signal() {
      return [...subscriptions].reverse().find((candidate) => !candidate.closed)?.signal
    },
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition")
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

test("event loop fires on subscribed event and pauses on session.deleted", async () => {
  const rpc = new FakeYamsRpc()
  const blackboard = new YamsBlackboard(rpc.asRpc(), { instanceId: "inst-events" })
  const stream = createEventStream()
  const harness = createFakePluginContext({}, { subscribe: stream.subscribe })
  const runtime = new ControllerRuntime(harness.ctx, blackboard)
  await runtime.start()
  try {
    const loop = await runtime.createLoop(
      { prompt: "React to build", trigger: "event", event_type: "build.finished" },
      "session-events",
    )
    await waitFor(() => stream.signal !== undefined)
    assert.ok(harness.eventSubscriptions.some((options) => options.types.includes("build.finished")))
    stream.push({ type: "build.finished" })
    await waitFor(() => harness.syntheticCalls.length === 1)
    assert.match(harness.syntheticCalls[0].text, /React to build/)
    const [fired] = await runtime.listLoops({ session_id: "session-events" })
    assert.equal(fired?.fireCount, 1)
    stream.push({ type: "session.deleted", data: { sessionID: "session-events" } })
    let paused = false
    for (let i = 0; i < 100; i++) {
      const [current] = await runtime.listLoops({ session_id: "session-events" })
      if (current?.status === "paused") {
        paused = true
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    assert.equal(paused, true)
  } finally {
    await runtime.stop()
  }
})

test("delivery to a gone session auto-pauses its controllers", async () => {
  const rpc = new FakeYamsRpc()
  const blackboard = new YamsBlackboard(rpc.asRpc(), { instanceId: "inst-gone" })
  const harness = createFakePluginContext(
    {},
    {
      onSynthetic: () => {
        const error = new Error("Session not found")
        error.name = "SessionNotFoundError"
        throw error
      },
    },
  )
  const runtime = new ControllerRuntime(harness.ctx, blackboard)
  await runtime.start()
  try {
    const loop = await runtime.createLoop(
      { prompt: "Check gone", trigger: "dynamic" },
      "session-gone",
    )
    await runtime.handleIdle({ sessionID: "session-gone", background: [] })
    const [paused] = await runtime.listLoops({ session_id: "session-gone" })
    assert.equal(paused?.id, loop.id)
    assert.equal(paused?.status, "paused")
    assert.equal(harness.syntheticCalls.length, 0)
  } finally {
    await runtime.stop()
  }
})

test("workflow state-local loop schedules wakes and pauses at its fire limit", async () => {
  const { harness, runtime } = await setupControllerRuntime()
  try {
    const definition = {
      version: 1,
      initialState: "poll",
      states: {
        poll: {
          prompt: "Poll checks",
          loop: { schedule: "*/5 * * * *", maxFires: 1 },
          on: { done: "done" },
        },
        done: { prompt: "Done", terminal: "completed" },
      },
    }
    const workflow = await runtime.createWorkflow(
      { goal: "Poll once", definition: JSON.stringify(definition) },
      "session-poll",
    )
    assert.ok(workflow.nextFireAt && workflow.nextFireAt > Date.now())
    await runtime.tick(workflow.nextFireAt! + 1)
    assert.equal(harness.syntheticCalls.length, 1)
    assert.match(harness.syntheticCalls[0].text, /Poll checks/)
    const [after] = await runtime.listWorkflows({ session_id: "session-poll" })
    assert.equal(after?.status, "paused")
    assert.equal(after?.fireCount, 1)
    assert.equal(after?.state.stateFireCount, 1)
    // Paused workflows do not idle-nudge.
    await runtime.handleIdle({ sessionID: "session-poll", background: [] })
    assert.equal(harness.syntheticCalls.length, 1)
  } finally {
    await runtime.stop()
  }
})

test("workflow-wide max_fires pauses after the final idle nudge", async () => {
  const { harness, runtime } = await setupControllerRuntime()
  try {
    const workflow = await runtime.createWorkflow(
      { goal: "One nudge", definition: JSON.stringify(workflowDefinition), max_fires: 1 },
      "session-max",
    )
    await runtime.handleIdle({ sessionID: "session-max", background: [] })
    assert.equal(harness.syntheticCalls.length, 1)
    const [after] = await runtime.listWorkflows({ session_id: "session-max" })
    assert.equal(after?.status, "paused")
    assert.equal(after?.fireCount, 1)
    await runtime.handleIdle({ sessionID: "session-max", background: [] })
    assert.equal(harness.syntheticCalls.length, 1)
    await assert.rejects(
      () => runtime.claimWorkflow(workflow.id, "session-max"),
      /not active/,
    )
  } finally {
    await runtime.stop()
  }
})

test("terminal paused workflows set executionStatus paused and reject reissue", async () => {
  const { runtime } = await setupControllerRuntime()
  try {
    const definition = {
      version: 1,
      initialState: "work",
      states: {
        work: { prompt: "Work", on: { blocked: "blocked", done: "done" } },
        blocked: { prompt: "Blocked", terminal: "paused" },
        done: { prompt: "Done", terminal: "completed" },
      },
    }
    const workflow = await runtime.createWorkflow(
      { goal: "Blocked flow", definition: JSON.stringify(definition) },
      "session-paused",
    )
    await runtime.claimWorkflow(workflow.id, "session-paused")
    const paused = await runtime.transitionWorkflow(
      workflow.id,
      { outcome: "blocked", evidence: "waiting on dependency" },
      "session-paused",
    )
    assert.equal(paused.status, "paused")
    assert.equal(paused.state.executionStatus, "paused")
    await assert.rejects(
      () =>
        runtime.reviseWorkflow(
          {
            id: workflow.id,
            expected_revision: 1,
            expected_state: "blocked",
            expected_transition_seq: 1,
            reason: "resume",
            changes: [{ op: "reissue_state", stateId: "blocked", prompt: "Try again" }],
          },
          "session-paused",
        ),
      /terminal state cannot be reissued|requires an active workflow/,
    )
  } finally {
    await runtime.stop()
  }
})

test("expired loops and workflows transition to expired without waking", async () => {
  const { harness, runtime } = await setupControllerRuntime()
  try {
    await runtime.createLoop(
      { prompt: "Short loop", trigger: "dynamic", expires_in: "1s" },
      "session-expire",
    )
    await runtime.createWorkflow(
      { goal: "Short workflow", definition: JSON.stringify(workflowDefinition), expires_in: "1s" },
      "session-expire",
    )
    await runtime.tick(Date.now() + 5_000)
    assert.equal(harness.syntheticCalls.length, 0)
    const [loop] = await runtime.listLoops({ session_id: "session-expire" })
    const [workflow] = await runtime.listWorkflows({ session_id: "session-expire" })
    assert.equal(loop?.status, "expired")
    assert.equal(workflow?.status, "expired")
    await runtime.handleIdle({ sessionID: "session-expire", background: [] })
    assert.equal(harness.syntheticCalls.length, 0)
  } finally {
    await runtime.stop()
  }
})

test("workflow delete pauses or soft-deletes workflows", async () => {
  const { runtime } = await setupControllerRuntime()
  try {
    const workflow = await runtime.createWorkflow(
      { goal: "Retire me", definition: JSON.stringify(workflowDefinition) },
      "session-retire",
    )
    await runtime.deleteWorkflow(workflow.id, "pause")
    const [paused] = await runtime.listWorkflows({ session_id: "session-retire" })
    assert.equal(paused?.status, "paused")
    await runtime.deleteWorkflow(workflow.id, "delete")
    assert.equal((await runtime.listWorkflows({ session_id: "session-retire" })).length, 0)
  } finally {
    await runtime.stop()
  }
})

test("workflow revision CAS validates snapshots and retains immutable revision docs", async () => {
  const { blackboard, runtime } = await setupControllerRuntime()
  try {
    const workflow = await runtime.createWorkflow(
      { goal: "Fix regression", definition: JSON.stringify(workflowDefinition) },
      "session-rev",
    )
    await assert.rejects(
      () =>
        runtime.reviseWorkflow(
          {
            id: workflow.id,
            expected_revision: 2,
            expected_state: "investigate",
            expected_transition_seq: 0,
            reason: "wrong revision",
            changes: [{ op: "redirect_transition", from: "fix", outcome: "pass", expectedTo: "validate", to: "done" }],
          },
          "session-rev",
        ),
      /revision mismatch/,
    )
    await assert.rejects(
      () =>
        runtime.reviseWorkflow(
          {
            id: workflow.id,
            expected_revision: 1,
            expected_state: "investigate",
            expected_transition_seq: 0,
            reason: "current state rewrite",
            changes: [{ op: "revise_state", stateId: "investigate", prompt: "rewritten" }],
          },
          "session-rev",
        ),
      /current state is immutable/,
    )

    const revised = await runtime.reviseWorkflow(
      {
        id: workflow.id,
        expected_revision: 1,
        expected_state: "investigate",
        expected_transition_seq: 0,
        reason: "Add validation stage",
        changes: [
          {
            op: "add_state",
            stateId: "review",
            state: { prompt: "Review the fix", on: { approved: "done" } },
          },
          {
            op: "redirect_transition",
            from: "fix",
            outcome: "pass",
            expectedTo: "validate",
            to: "review",
          },
        ],
      },
      "session-rev",
    )
    assert.equal(revised.definitionRevision, 2)
    assert.ok(revised.definition.states.review)
    assert.equal(revised.definition.states.fix?.on?.pass, "review")

    const reissued = await runtime.reviseWorkflow(
      {
        id: workflow.id,
        expected_revision: 2,
        expected_state: "investigate",
        expected_transition_seq: 0,
        reason: "Replace active instructions",
        changes: [{ op: "reissue_state", stateId: "investigate", prompt: "New investigation instructions" }],
      },
      "session-rev",
    )
    assert.equal(reissued.definitionRevision, 3)
    assert.equal(reissued.definition.states.investigate.prompt, "New investigation instructions")
    assert.equal(reissued.state.leaseOwner, undefined)
    assert.equal(reissued.state.reissueCount, 1)

    const revisions = await blackboard.store.listHydrated<unknown>({
      kind: "workflow_revision",
      tags: [`workflow:${workflow.id}`],
      limit: 10,
    })
    assert.equal(revisions.documents.length, 2)
    assert.deepEqual(
      revisions.documents.map((doc) => (doc.content as { revision: number }).revision).sort(),
      [2, 3],
    )
  } finally {
    await runtime.stop()
  }
})
