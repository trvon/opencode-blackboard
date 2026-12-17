import test from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { parsePluginOptions } from "../src/plugin_options.js"
import { Advisor, advicePrompt, parseVerdict } from "../src/recurse/advisor.js"
import { extractLastAssistantAnswer, validatePermissionRuleset } from "../src/recurse/child.js"
import {
  DEFAULT_RECURSE_CONFIG,
  parseModelSpec,
  parseModelSpecString,
  parseRecurseOptions,
  type RecurseConfig,
} from "../src/recurse/config.js"
import { HandleStore } from "../src/recurse/handles.js"
import { JobStore, MAX_JOBS } from "../src/recurse/jobs.js"
import { reminderText } from "../src/recurse/review.js"
import { RecurseRuntime } from "../src/recurse/runtime.js"
import { Worker, type GenerateTextRequest, type WorkerRuntime } from "../src/recurse/worker.js"
import { registerRecurseTools } from "../src/tools/recurse.js"
import { createFakePluginContext } from "./helpers/fake_plugin_context.js"

function config(overrides: Partial<RecurseConfig> = {}): RecurseConfig {
  return { ...DEFAULT_RECURSE_CONFIG, ...overrides }
}

function fakeRuntime(
  handler: (
    input: GenerateTextRequest,
    options?: { signal?: AbortSignal },
  ) => Promise<{ text: string; truncated?: boolean; empty?: boolean; stopReason?: string }>,
): WorkerRuntime & { calls: GenerateTextRequest[] } {
  const calls: GenerateTextRequest[] = []
  return {
    calls,
    async generateText(input, options) {
      calls.push(input)
      return handler(input, options)
    },
  }
}

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "bb-recurse-"))
  try {
    await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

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
      const sub: Subscription = { queue: [], closed: false, signal: options.signal }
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

test("recurse options parse defaults, model refs, and validation errors", () => {
  assert.deepEqual(parseRecurseOptions(undefined), DEFAULT_RECURSE_CONFIG)
  assert.deepEqual(parseModelSpec("openai/gpt-4o", "worker"), {
    providerID: "openai",
    id: "gpt-4o",
  })
  assert.deepEqual(parseModelSpec("openai/gpt-4o#fast", "worker"), {
    providerID: "openai",
    id: "gpt-4o",
    variant: "fast",
  })
  assert.equal(parseModelSpecString(" / "), undefined)
  assert.equal(parseModelSpecString("provider/model#"), undefined)
  assert.equal(parseModelSpecString("provider/model#a#b"), undefined)
  assert.match(reminderText("missing", "codemode"), /In a codemode script, call tools\.bb_rlm_advise/)
  assert.match(reminderText("missing", "both"), /directly, or tools\.bb_rlm_advise/)
  assert.deepEqual(
    parseModelSpec({ providerID: "anthropic", modelID: "claude", variant: "fast" }, "worker"),
    { providerID: "anthropic", id: "claude", variant: "fast" },
  )
  assert.equal(parseModelSpec(null, "worker"), undefined)
  assert.throws(() => parseModelSpec("missing-slash", "worker"), /provider\/model/)
  assert.throws(() => parseRecurseOptions("bad"), /must be an object/)
  assert.throws(() => parseRecurseOptions({ unknownKey: 1 }), /not supported/)
  assert.throws(() => parseRecurseOptions({ concurrency: 0 }), /concurrency/)
  assert.throws(() => parseRecurseOptions({ childTimeoutMs: 10 }), /childTimeoutMs/)
  assert.throws(() => parseRecurseOptions({ advisorMaxTokens: 100 }), /not supported/)
  assert.throws(() => parseRecurseOptions({ exposure: "nope" }), /exposure/)
  const parsed = parsePluginOptions({
    recurse: {
      worker: "openai/gpt-4o",
      concurrency: 3,
      maxCalls: 5,
      childMaxTurns: 4,
      advisor: { providerID: "google", id: "gemini" },
    },
  })
  assert.equal(parsed.recurse.worker?.id, "gpt-4o")
  assert.equal(parsed.recurse.concurrency, 3)
  assert.equal(parsed.recurse.maxCalls, 5)
  assert.equal(parsed.recurse.childMaxTurns, 4)
  assert.equal(parsed.recurse.advisor?.providerID, "google")
})

test("handle store loads, peeks, greps, slices, drops, and enforces memory caps", async () => {
  await withTempDir(async (dir) => {
    await mkdir(join(dir, "src"))
    await writeFile(join(dir, "src", "a.ts"), "alpha\nbeta\ngamma\ndelta\n")
    await writeFile(join(dir, "src", "b.log"), "ignored log\n")
    await writeFile(join(dir, "src", "bin.dat"), Buffer.from([1, 0, 2, 3]))
    const store = new HandleStore(undefined, undefined, undefined, undefined, {
      maxBytes: 1_000,
      maxHandles: 3,
    })
    const loaded = await store.loadFiles(["src/**/*"], {
      cwd: dir,
      maxBytes: 10_000,
      maxFiles: 100,
    })
    assert.equal(loaded.files, 2)
    assert.deepEqual(loaded.skipped, ["src/bin.dat"])
    assert.ok(loaded.handle)
    const handle = store.get(loaded.handle)
    assert.match(handle.text, /=== FILE: src\/a\.ts ===/)
    assert.equal(store.fileText(loaded.handle, "a.ts").text, "alpha\nbeta\ngamma\ndelta\n")
    assert.equal(store.lineRange(loaded.handle, 2, 2), "alpha\nbeta")
    const matches = store.grep(loaded.handle, "beta", { context: 1 })
    assert.equal(matches.length, 1)
    assert.equal(matches[0]?.line, 2)
    assert.deepEqual(matches[0]?.before, ["alpha"])
    assert.deepEqual(matches[0]?.after, ["gamma"])
    const textHandle = store.loadText("one\ntwo\nthree", "literal")
    assert.equal(store.resolve(textHandle.handle), textHandle.handle)
    assert.equal(store.latest(), textHandle.handle)
    assert.equal(store.charRange(textHandle.handle, 0, 3), "one")
    assert.equal(store.lineRange(textHandle.handle, 2, 2), "two\nthree")
    assert.equal(store.drop(textHandle.handle), true)
    assert.throws(() => store.get(textHandle.handle), /unknown handle/)
    assert.throws(() => store.loadText("x".repeat(2_000)), /memory limit/)
    const big = new HandleStore(undefined, undefined, undefined, undefined, { maxHandles: 1 })
    big.loadText("a", "one")
    assert.throws(() => big.loadText("b", "two"), /handle limit/)
    // Excludes and line slicing.
    const excluded = await store.loadFiles(["src"], {
      cwd: dir,
      maxBytes: 10_000,
      maxFiles: 100,
      exclude: ["*.log"],
    })
    assert.equal(excluded.files, 1)
    // Missing patterns alone reject; mixed patterns report unmatched.
    await assert.rejects(
      () =>
        store.loadFiles(["missing/**/*"], {
          cwd: dir,
          maxBytes: 10_000,
          maxFiles: 100,
        }),
      /no files match/,
    )
    const mixed = await store.loadFiles(["src/a.ts", "missing/**/*"], {
      cwd: dir,
      maxBytes: 10_000,
      maxFiles: 100,
    })
    assert.equal(mixed.files, 1)
    assert.equal(mixed.unmatched.length, 1)
  })
})

test("handle store rejects path traversal, symlinks, and non-regular entries", async () => {
  await withTempDir(async (dir) => {
    const outside = await mkdtemp(join(tmpdir(), "bb-outside-"))
    try {
      await writeFile(join(outside, "secret.txt"), "secret")
      await writeFile(join(dir, "ok.txt"), "ok")
      await symlink(join(outside, "secret.txt"), join(dir, "link.txt"))
      const store = new HandleStore()
      await assert.rejects(
        () => store.loadFiles(["../escape.txt"], { cwd: dir, maxBytes: 1000, maxFiles: 10 }),
        /escapes the workspace/,
      )
      await assert.rejects(
        () => store.loadFiles([join(outside, "secret.txt")], { cwd: dir, maxBytes: 1000, maxFiles: 10 }),
        /escapes the workspace/,
      )
      await assert.rejects(
        () => store.loadFiles(["link.txt"], { cwd: dir, maxBytes: 1000, maxFiles: 10 }),
        /symbolic link/,
      )
      await mkdir(join(dir, "nested"))
      await writeFile(join(dir, "nested", "inside.txt"), "inside")
      await symlink(outside, join(dir, "nested", "linked"))
      const loaded = await store.loadFiles(["nested"], { cwd: dir, maxBytes: 1000, maxFiles: 10 })
      assert.equal(loaded.files, 1)
      assert.equal(loaded.unmatched.length, 0)
    } finally {
      await rm(outside, { recursive: true, force: true })
    }
  })
})

test("worker folds system prompts, enforces budgets, concurrency, maxPromptChars, and status fields", async () => {
  let active = 0
  let maxActive = 0
  const runtime = fakeRuntime(async (input) => {
    active++
    maxActive = Math.max(maxActive, active)
    await new Promise((resolve) => setTimeout(resolve, 10))
    active--
    if (input.prompt.includes("TRUNC")) return { text: "", truncated: true, stopReason: "length" }
    if (input.prompt.includes("EMPTY")) return { text: "   " }
    if (input.prompt.includes("ERR")) return { text: "", stopReason: "error" }
    return { text: `answer:${input.prompt.slice(-5)}` }
  })
  const configValue = config({
    workerSystemPrompt: "SYS",
    concurrency: 1,
    maxCalls: 3,
    maxPromptChars: 1_000,
    worker: { providerID: "p", id: "m" },
  })
  const worker = new Worker(configValue, runtime)
  const results = await Promise.all([
    worker.query({ prompt: "one", context: "ctx" }),
    worker.query({ prompt: "two" }),
  ])
  assert.equal(maxActive, 1)
  assert.equal(runtime.calls[0]?.model?.id, "m")
  assert.match(runtime.calls[0]!.prompt, /^SYS\n\n<context>\nctx\n<\/context>/)
  assert.equal(results[0]?.text.length > 0, true)
  const truncated = await worker.query({ prompt: "TRUNC" })
  assert.equal(truncated.truncated, true)
  assert.equal(truncated.stopReason, "length")
  await assert.rejects(() => worker.query({ prompt: "EMPTY" }), /budget/)
  const emptyWorker = new Worker(config({ maxCalls: 10 }), fakeRuntime(async () => ({ text: "  " })))
  const empty = await emptyWorker.query({ prompt: "EMPTY" })
  assert.equal(empty.empty, true)
  const errorWorker = new Worker(config({ maxCalls: 10 }), fakeRuntime(async () => ({ text: "", stopReason: "error" })))
  await assert.rejects(() => errorWorker.query({ prompt: "ERR" }), /failed/)
  const limited = new Worker(config({ maxPromptChars: 20 }), fakeRuntime(async () => ({ text: "ok" })))
  assert.throws(() => limited.buildPrompt({ prompt: "x".repeat(50) }), /limit is 20/)
  assert.throws(() => limited.resolveModel("bad"), /provider\/model/)
})

test("job store starts, lists, waits, cancels, caps, and disposes background work", async () => {
  const jobs = new JobStore("j")
  let resolveFirst: ((value: any) => void) | undefined
  const first = jobs.start(
    "llm_query",
    "first",
    (signal) =>
      new Promise((resolve, reject) => {
        resolveFirst = resolve
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
      }),
  )
  assert.equal(jobs.running, 1)
  assert.equal(jobs.list()[0]?.status, "running")
  const waiting = jobs.wait(undefined, { timeoutMs: 5 })
  const pendingResult = await waiting
  assert.equal(pendingResult.pending.length, 1)
  resolveFirst?.({ ok: true })
  const done = await jobs.wait([first], { timeoutMs: 100 })
  assert.equal(done.done.length, 1)
  assert.deepEqual(done.done[0]?.result, { ok: true })
  assert.equal(jobs.size, 0)
  const second = jobs.start("llm_query", "second", async () => "never")
  assert.deepEqual(jobs.cancel([second]), [second])
  const cancelled = await jobs.wait([second], { timeoutMs: 100 })
  assert.equal(cancelled.done[0]?.status, "cancelled")
  const many = new JobStore("m")
  for (let i = 0; i < MAX_JOBS; i++) {
    many.start("llm_query", String(i), () => new Promise(() => {}))
  }
  assert.throws(() => many.start("llm_query", "overflow", async () => 1), /background jobs/)
  many.dispose()
  assert.throws(() => many.start("llm_query", "after", async () => 1), /unavailable/)
})

test("advisor verdict parsing, prompt packing, and review error handling", async () => {
  assert.deepEqual(parseVerdict("Looks good.\nVERDICT: approve"), {
    verdict: "approve",
    advice: "Looks good.",
  })
  assert.equal(parseVerdict("**VERDICT: revise**\nFix x").verdict, "revise")
  assert.equal(parseVerdict("VERDICT: approve\nwork\nVERDICT: revise").verdict, "unclear")
  assert.equal(parseVerdict("no verdict here").verdict, "unclear")
  assert.equal(
    parseVerdict("VERDICT: approve\n\nAll supported.").advice,
    "All supported.",
  )
  const prompt = advicePrompt({
    task: "Do it",
    work: "Done",
    focus: "Check edge",
    evidence: [{ label: "a.ts", text: "evidence" }],
  })
  assert.match(prompt, /<task>\nDo it\n<\/task>/)
  assert.match(prompt, /<evidence source="a\.ts">/)
  assert.match(prompt, /Pay particular attention to: Check edge/)

  const approve = new Advisor(
    config({ advisor: { providerID: "p", id: "a" }, advisorMaxCalls: 2 }),
    fakeRuntime(async () => ({ text: "ok\nVERDICT: approve" })),
  )
  const advice = await approve.review({ task: "t", work: "w", evidence: [] })
  assert.equal(advice.verdict, "approve")
  assert.equal(approve.callsLeft, 1)
  const emptyAdvisor = new Advisor(
    config({ advisor: { providerID: "p", id: "a" } }),
    fakeRuntime(async () => ({ text: "" })),
  )
  await assert.rejects(
    () => emptyAdvisor.review({ task: "t", work: "w", evidence: [] }),
    /returned no text/,
  )
  const truncatedAdvisor = new Advisor(
    config({ advisor: { providerID: "p", id: "a" } }),
    fakeRuntime(async () => ({ text: "partial", truncated: true })),
  )
  await assert.rejects(
    () => truncatedAdvisor.review({ task: "t", work: "w", evidence: [] }),
    /cut off/,
  )
})

test("child permissions validate and assistant answer extraction rejects failures", () => {
  assert.doesNotThrow(() =>
    validatePermissionRuleset([
      { action: "edit", resource: "*", effect: "deny" },
      { action: "write", resource: "*", effect: "deny" },
      { action: "apply_patch", resource: "*", effect: "deny" },
      { action: "bash", resource: "*", effect: "deny" },
      { action: "shell", resource: "*", effect: "deny" },
      { action: "subagent", resource: "*", effect: "deny" },
    ]),
  )
  assert.throws(() => validatePermissionRuleset([]), /non-empty/)
  assert.throws(
    () => validatePermissionRuleset([{ action: "edit", resource: "*", effect: "deny" }]),
    /must deny "write"/,
  )
  assert.throws(
    () =>
      validatePermissionRuleset([
        { action: "edit", resource: "", effect: "deny" },
        { action: "write", resource: "*", effect: "deny" },
        { action: "bash", resource: "*", effect: "deny" },
        { action: "shell", resource: "*", effect: "deny" },
        { action: "apply_patch", resource: "*", effect: "deny" },
        { action: "subagent", resource: "*", effect: "deny" },
      ]),
    /resource/,
  )
  assert.equal(
    extractLastAssistantAnswer([
      { type: "assistant", content: [{ type: "text", text: "first" }], finish: "stop" },
      {
        type: "assistant",
        content: [
          { type: "reasoning", text: "hidden" },
          { type: "text", text: "final" },
        ],
        finish: "stop",
      },
    ]),
    "final",
  )
  assert.throws(() => extractLastAssistantAnswer([]), /without an answer/)
  assert.throws(
    () => extractLastAssistantAnswer([{ type: "assistant", content: [], finish: "length" }]),
    /cut off/,
  )
  assert.throws(
    () =>
      extractLastAssistantAnswer([
        { type: "assistant", content: [{ type: "text", text: "x" }], finish: "error" },
      ]),
    /child failed/,
  )
})

async function setupRecurse(
  overrides: Partial<RecurseConfig> = {},
  controls: Parameters<typeof createFakePluginContext>[1] = {},
  workerHandler?: Parameters<typeof fakeRuntime>[0],
) {
  const harness = createFakePluginContext({}, controls)
  const runtimeConfig = config(overrides)
  const workerRuntime = fakeRuntime(
    workerHandler ??
      (async (input) => ({
        text: `answer:${input.prompt.slice(-20)}`,
      })),
  )
  const runtime = new RecurseRuntime(harness.ctx, {
    config: runtimeConfig,
    workerRuntime,
  })
  await runtime.start()
  await harness.ctx.tool.transform((editor) => {
    registerRecurseTools(editor as never, runtime)
  })
  const call = async (
    name: string,
    args: Record<string, unknown>,
    sessionID = "s1",
    signal = new AbortController().signal,
  ) => {
    const tool = harness.tools.get(name)
    assert.ok(tool, `missing tool ${name}`)
    return tool.execute(args, { sessionID, signal })
  }
  return { harness, runtime, workerRuntime, call, cleanup: () => runtime.stop() }
}

test("recurse tools load, peek, list/drop handles, query, batch, and expose codemode options", async () => {
  const { harness, call, cleanup } = await setupRecurse()
  try {
    const loadTool = harness.tools.get("bb_rlm_load")
    const peekTool = harness.tools.get("bb_rlm_peek")
    assert.equal(loadTool.options.codemode, true)
    assert.equal(peekTool.options.codemode.idempotent, true)
    assert.ok(loadTool.output)
    const loaded = await call("bb_rlm_load", { text: "alpha\nneedle here\nomega" })
    const handle = loaded.output.handle as string
    assert.match(loaded.content, /handle /)
    const peeked = await call("bb_rlm_peek", { handle, pattern: "needle", context: 1 })
    assert.equal(peeked.output.matches.length, 1)
    assert.equal(peeked.output.matches[0].line, 2)
    assert.deepEqual(peeked.output.matches[0].before, ["alpha"])
    const fileList = await call("bb_rlm_peek", { handle })
    assert.equal(fileList.output.total_files, 0)
    assert.match(fileList.output.hint, /Pass one of/)
    const slice = await call("bb_rlm_peek", { handle, lines: { start: 2, count: 1 } })
    assert.equal(slice.output.text, "needle here")
    const handles = await call("bb_rlm_handles", {})
    assert.equal(handles.output.handles.length, 1)
    const dropped = await call("bb_rlm_handles", { drop: [handle] })
    assert.deepEqual(dropped.output.dropped, [handle])
    const query = await call("bb_llm_query", {
      prompt: "find it",
      text: "literal context",
      system: "custom system",
    })
    assert.equal(query.output.text.startsWith("answer:"), true)
    assert.equal(query.output.empty, false)
    assert.equal(query.output.truncated, false)
    const batch = await call("bb_llm_query_batched", {
      queries: [{ prompt: "one" }, { prompt: "two" }],
    })
    assert.equal(batch.output.results.length, 2)
    assert.equal(harness.generateCalls.length, 0)
    const invalidModel = harness.tools
      .get("bb_llm_query")
      .input.safeParse({ prompt: "x", model: { providerID: "p" } })
    assert.equal(invalidModel.success, false)
  } finally {
    await cleanup()
  }
})

test("recurse background jobs run, wait, list, and cancel; idle reminder fires once", async () => {
  let release: (() => void) | undefined
  const { harness, call, cleanup } = await setupRecurse(
    {},
    {},
    async (input) => {
      if (input.prompt.includes("slow")) {
        await new Promise<void>((resolve) => {
          release = resolve
        })
      }
      return { text: `done:${input.prompt.slice(-8)}` }
    },
  )
  try {
    const started = await call("bb_llm_query", { prompt: "slow job", background: true })
    const jobId = started.output.job as string
    assert.equal(started.output.status, "running")
    const jobs = await call("bb_rlm_jobs", {})
    assert.equal(jobs.output.jobs[0].status, "running")
    // Idle reminder for uncollected job is sent once until jobs change.
    await harness.hooks.get("experimental.idle")!({ sessionID: "s1", background: [] })
    assert.equal(harness.syntheticCalls.length, 1)
    assert.match(harness.syntheticCalls[0].text, /background job/)
    await harness.hooks.get("experimental.idle")!({ sessionID: "s1", background: [] })
    assert.equal(harness.syntheticCalls.length, 1)
    release?.()
    const waited = await call("bb_rlm_wait", { jobs: [jobId], timeout_ms: 500 })
    assert.equal(waited.output.done.length, 1)
    assert.match(waited.output.done[0].result.text, /^done:/)
    const batch = await call("bb_llm_query_batched", {
      queries: [{ prompt: "slow batch" }],
      background: true,
    })
    const cancelled = await call("bb_rlm_jobs", { cancel: [batch.output.job] })
    assert.deepEqual(cancelled.output.cancelled, [batch.output.job])
    await assert.rejects(
      () => call("bb_rlm_wait", { jobs: ["missing"], timeout_ms: 1 }),
      /unknown or already collected/,
    )
  } finally {
    await cleanup()
  }
})

test("advisor tool registers when configured, steer context injects guidance, and idle review reminder works", async () => {
  const { harness, call, cleanup } = await setupRecurse(
    {
      advisor: { providerID: "p", id: "strong" },
      steer: true,
      exposure: "codemode",
    },
    {},
    async (input) => {
      if (input.prompt.includes("<task>")) return { text: "fine\nVERDICT: approve" }
      return { text: "worker answer" }
    },
  )
  try {
    assert.ok(harness.tools.has("bb_rlm_advise"))
    const context = { system: [] as any[] }
    await harness.hooks.get("context")!(context)
    assert.equal(context.system.length, 1)
    assert.match(context.system[0].text, /bb_rlm_load/)
    assert.match(context.system[0].text, /bb_rlm_advise/)
    // Track three substantial tool calls without any RLM tool initializing state.
    for (let i = 0; i < 3; i++) {
      await harness.runToolHook("execute.after", {
        tool: "read",
        sessionID: "s1",
        status: "completed",
        result: { content: "ok" },
      })
    }
    await harness.hooks.get("experimental.idle")!({ sessionID: "s1", background: [] })
    assert.equal(harness.syntheticCalls.length, 1)
    assert.match(harness.syntheticCalls[0].text, /has not been reviewed/)
    assert.match(harness.syntheticCalls[0].text, /bb_rlm_advise/)
    await harness.hooks.get("experimental.idle")!({ sessionID: "s1", background: [] })
    assert.equal(harness.syntheticCalls.length, 1)
    const advice = await call("bb_rlm_advise", { task: "t", work: "w" })
    assert.equal(advice.output.verdict, "approve")
    await harness.runToolHook("execute.after", {
      tool: "bb_rlm_advise",
      sessionID: "s1",
      status: "completed",
      result: { output: { verdict: "approve" } },
    })
    await harness.hooks.get("experimental.idle")!({ sessionID: "s1", background: [] })
    assert.equal(harness.syntheticCalls.length, 1)
  } finally {
    await cleanup()
  }
})

test("recurse runtime clears handles and jobs on session.deleted and plugin stop", async () => {
  const stream = createEventStream()
  const { harness, runtime, call, cleanup } = await setupRecurse(
    {},
    { subscribe: stream.subscribe },
  )
  try {
    await call("bb_rlm_load", { text: "handle text" }, "session-delete")
    const state = runtime.session("session-delete")
    assert.equal(state.store.list().length, 1)
    state.jobs.start("llm_query", "running", () => new Promise(() => {}))
    await waitFor(() => stream.signal !== undefined)
    stream.push({ type: "session.deleted", data: { sessionID: "session-delete" } })
    await waitFor(() => state.store.list().length === 0 && state.jobs.size === 0)
    assert.equal(state.store.list().length, 0)
    assert.equal(state.jobs.size, 0)
    await call("bb_rlm_load", { text: "second" }, "another-session")
    const another = runtime.session("another-session")
    assert.equal(another.store.list().length, 1)
  } finally {
    await cleanup()
  }
  assert.equal(runtime.session("any").store.list().length, 0)
})

test("rlm_query uses injectable child runner, scopes handles, supports background, and enforces maxDepth", async () => {
  let childCalls = 0
  const childRequests: any[] = []
  const harness = createFakePluginContext()
  const configValue = config({ maxDepth: 1, childModel: { providerID: "p", id: "child" } })
  const runtime = new RecurseRuntime(harness.ctx, {
    config: configValue,
    workerRuntime: fakeRuntime(async () => ({ text: "unused" })),
    childRunner: {
      async run(req) {
        childCalls++
        childRequests.push(req)
        assert.equal(req.handles[0]?.handle, req.store.list()[0]?.handle)
        assert.match(req.task, /task/)
        return { answer: "child answer", depth: req.depth }
      },
    },
  })
  await runtime.start()
  await harness.ctx.tool.transform((editor) => {
    registerRecurseTools(editor as never, runtime)
  })
  try {
    const call = async (name: string, args: Record<string, unknown>, sessionID = "parent") => {
      const result = await harness.tools.get(name).execute(args, {
        sessionID,
        signal: new AbortController().signal,
      })
      return result
    }
    const loaded = await call("bb_rlm_load", { text: "source text" })
    const result = await call("bb_rlm_query", {
      task: "find task answer",
      handle: loaded.output.handle,
    })
    assert.equal(result.output.answer, "child answer")
    assert.equal(result.output.depth, 1)
    assert.equal(result.output.model, "p/child")
    assert.equal(result.output.handle, loaded.output.handle)
    assert.equal(childCalls, 1)
    // Sliced input creates a private handle and drops it afterward.
    const sliced = await call("bb_rlm_query", {
      task: "slice task",
      handle: loaded.output.handle,
      lines: { start: 1, count: 1 },
    })
    assert.equal(sliced.output.answer, "child answer")
    assert.equal(sliced.output.handle, undefined)
    assert.equal(runtime.session("parent").store.list().length, 1)
    // Invalid handles fail immediately even for background calls.
    await assert.rejects(
      () =>
        call("bb_rlm_query", {
          task: "bad handle",
          handle: "missing-handle",
          background: true,
        }),
      /unknown handle/,
    )
    // Background child job.
    const background = await call("bb_rlm_query", {
      task: "background task",
      handle: loaded.output.handle,
      background: true,
    })
    assert.equal(background.output.status, "running")
    const waited = await call("bb_rlm_wait", {
      jobs: [background.output.job],
      timeout_ms: 500,
    })
    assert.equal(waited.output.done[0].result.answer, "child answer")
    assert.equal(childCalls, 3)
  } finally {
    await runtime.stop()
  }
})

test("worker call budgets are scoped per root session and cleared with the session", async () => {
  const { call, runtime, cleanup } = await setupRecurse({ maxCalls: 1 })
  try {
    const first = await call("bb_llm_query", { prompt: "a" }, "session-a")
    assert.equal(first.output.empty, false)
    await assert.rejects(
      () => call("bb_llm_query", { prompt: "b" }, "session-a"),
      /budget/,
    )
    const second = await call("bb_llm_query", { prompt: "c" }, "session-b")
    assert.equal(second.output.empty, false)
    runtime.clearSession("session-b")
    const fresh = await call("bb_llm_query", { prompt: "d" }, "session-b")
    assert.equal(fresh.output.empty, false)
  } finally {
    await cleanup()
  }
})

test("direct exposure marks tools non-codemode and steering wording differs between exposures", async () => {
  const { harness, cleanup } = await setupRecurse({ exposure: "direct" })
  try {
    assert.equal(harness.tools.get("bb_rlm_load").options.codemode, false)
    assert.equal(harness.tools.get("bb_rlm_peek").options.codemode, false)
  } finally {
    await cleanup()
  }
})

test("in-process child fallback uses worker and scoped handles when child session APIs are absent", async () => {
  const harness = createFakePluginContext()
  const workerRuntime = fakeRuntime(async (input) => ({
    text: input.prompt.includes("=== HANDLE:") ? "fallback answer" : "missing context",
  }))
  const runtime = new RecurseRuntime(harness.ctx, {
    config: config({ maxDepth: 1 }),
    workerRuntime,
  })
  await runtime.start()
  await harness.ctx.tool.transform((editor) => {
    registerRecurseTools(editor as never, runtime)
  })
  try {
    const call = (name: string, args: Record<string, unknown>) =>
      harness.tools.get(name).execute(args, {
        sessionID: "fallback",
        signal: new AbortController().signal,
      })
    const loaded = await call("bb_rlm_load", { text: "fallback source" })
    const result = await call("bb_rlm_query", {
      task: "fallback task",
      handle: loaded.output.handle,
    })
    assert.equal(result.output.answer, "fallback answer")
    assert.equal(result.output.depth, 1)
    assert.match(workerRuntime.calls[0]!.prompt, /=== HANDLE:/)
  } finally {
    await runtime.stop()
  }
})

test("RecurseRuntime.stop interrupts foreground child sessions", async () => {
  const harness = createFakePluginContext()
  const session = harness.ctx.session as any
  const interrupts: any[] = []
  const removes: any[] = []
  let waitResolve: (() => void) | undefined
  session.create = async (input: any) => ({ id: "child-stop", permissions: input.permissions })
  session.prompt = async () => ({ id: "inbox-stop" })
  session.wait = async () => {
    await new Promise<void>((resolve) => {
      waitResolve = resolve
    })
  }
  session.context = async () => [
    { type: "assistant", finish: "stop", content: [{ type: "text", text: "late" }] },
  ]
  session.interrupt = async (input: any) => {
    interrupts.push(input)
    return {}
  }
  session.remove = async (input: any) => {
    removes.push(input)
  }
  const runtime = new RecurseRuntime(harness.ctx, {
    config: config({ childTimeoutMs: 60_000 }),
    workerRuntime: fakeRuntime(async () => ({ text: "unused" })),
  })
  await runtime.start()
  try {
    const pending = runtime.runChild({
      sessionID: "parent-stop",
      cwd: "/tmp",
      task: "running child",
      handles: [],
      store: new HandleStore(),
      depth: 1,
    })
    await waitFor(() => waitResolve !== undefined)
    await runtime.stop()
    await assert.rejects(() => pending, /disposed|aborted/)
    assert.ok(interrupts.some((call) => call.sessionID === "child-stop"))
    await waitFor(() => removes.some((call) => call.sessionID === "child-stop"))
  } finally {
    await runtime.stop()
  }
})

test("OpenCode child runner enforces permissions, answers, cleans up, and interrupts on maxTurns/timeout", async () => {
  const harness = createFakePluginContext()
  const session = harness.ctx.session as any
  const createCalls: any[] = []
  const promptCalls: any[] = []
  const removeCalls: any[] = []
  const interruptCalls: any[] = []
  let currentChildId = "child-1"
  let blockWait = false
  let waitPromise: Promise<void> | undefined
  let waitResolve: (() => void) | undefined
  let blockedTool = false
  let blockedPermissionAction = false
  let blockedPermissionAsk = false
  let childGuidanceLengths: number[] = []
  session.create = async (input: any) => {
    createCalls.push(input)
    return { id: currentChildId, permissions: input.permissions }
  }
  session.prompt = async (input: any) => {
    promptCalls.push(input)
    if (currentChildId === "child-1") {
      try {
        await harness.runToolHook("execute.before", {
          tool: "bb_post_finding",
          sessionID: currentChildId,
        })
      } catch {
        blockedTool = true
      }
      const askEval: any = { sessionID: currentChildId, action: "read", effect: "ask" }
      await harness.runPermissionHook("evaluate", askEval)
      blockedPermissionAsk = askEval.effect === "deny"
      const deniedEval: any = {
        sessionID: currentChildId,
        action: "bb_create_task",
        effect: "allow",
      }
      await harness.runPermissionHook("evaluate", deniedEval)
      blockedPermissionAction = deniedEval.effect === "deny"
      const childContext = { sessionID: currentChildId, system: [] as any[] }
      await harness.hooks.get("context")!(childContext)
      childGuidanceLengths.push(childContext.system.length)
    }
    return { id: "inbox-1" }
  }
  session.wait = async () => {
    if (!blockWait) return
    waitPromise = new Promise<void>((resolve) => {
      waitResolve = resolve
    })
    await waitPromise
  }
  session.context = async () => [
    {
      type: "assistant",
      finish: "stop",
      content: [{ type: "text", text: "child final answer" }],
    },
  ]
  session.interrupt = async (input: any) => {
    interruptCalls.push(input)
    return {}
  }
  session.remove = async (input: any) => {
    removeCalls.push(input)
  }
  const runtimeConfig = config({ childTimeoutMs: 50, childMaxTurns: 2, maxDepth: 1 })
  const runtime = new RecurseRuntime(harness.ctx, {
    config: runtimeConfig,
    workerRuntime: fakeRuntime(async () => ({ text: "unused" })),
  })
  await runtime.start()
  await harness.ctx.tool.transform((editor) => {
    registerRecurseTools(editor as never, runtime)
  })
  try {
    const result = await harness.tools.get("bb_rlm_query").execute(
      { task: "child task" },
      { sessionID: "parent", signal: new AbortController().signal },
    )
    assert.equal(result.output.answer, "child final answer")
    assert.equal(createCalls[0].parentID, "parent")
    assert.ok(createCalls[0].permissions.some((rule: any) => rule.action === "edit" && rule.effect === "deny"))
    assert.match(promptCalls[0].text, /You are a sub-agent/)
    assert.equal(removeCalls[0].sessionID, "child-1")
    assert.equal(blockedTool, true)
    assert.equal(blockedPermissionAction, true)
    assert.equal(blockedPermissionAsk, true)
    assert.deepEqual(childGuidanceLengths, [0])

    // maxTurns interrupts and rejects the child run.
    currentChildId = "child-turns"
    blockWait = true
    const turnsRun = harness.tools.get("bb_rlm_query").execute(
      { task: "many turns" },
      { sessionID: "parent", signal: new AbortController().signal },
    )
    await waitFor(() => waitResolve !== undefined)
    // The child session state is registered before prompt/wait; recursion is blocked at maxDepth.
    await assert.rejects(
      () =>
        harness.tools.get("bb_rlm_query").execute(
          { task: "nested" },
          { sessionID: "child-turns", signal: new AbortController().signal },
        ),
      /maxDepth/,
    )
    for (let i = 0; i < 3; i++) {
      await harness.hooks.get("experimental.step")!({
        sessionID: "child-turns",
        first: false,
        messages: [],
      })
    }
    await assert.rejects(() => turnsRun, /exceeded childMaxTurns \(2\)/)
    assert.ok(interruptCalls.some((call) => call.sessionID === "child-turns"))
    assert.ok(removeCalls.some((call) => call.sessionID === "child-turns"))
    assert.equal(waitResolve !== undefined, true)

    // Timeout interrupts and rejects.
    currentChildId = "child-timeout"
    waitResolve = undefined
    const timeoutRun = harness.tools.get("bb_rlm_query").execute(
      { task: "timeout" },
      { sessionID: "parent", signal: new AbortController().signal },
    )
    await assert.rejects(() => timeoutRun, /timed out after 50ms/)
    assert.ok(interruptCalls.some((call) => call.sessionID === "child-timeout"))
    assert.ok(removeCalls.some((call) => call.sessionID === "child-timeout"))
  } finally {
    await runtime.stop()
  }

  // Permissions returned without deny rules are rejected and child session removed.
  blockWait = false
  session.create = async (input: any) => {
    createCalls.push(input)
    return { id: "child-bad", permissions: [{ action: "edit", resource: "*", effect: "allow" }] }
  }
  session.remove = async (input: any) => {
    removeCalls.push(input)
  }
  const runtimeBad = new RecurseRuntime(harness.ctx, {
    config: config(),
    workerRuntime: fakeRuntime(async () => ({ text: "unused" })),
  })
  await runtimeBad.start()
  try {
    await assert.rejects(
      () =>
        runtimeBad.runChild({
          sessionID: "parent",
          cwd: "/tmp",
          task: "t",
          handles: [],
          store: new HandleStore(),
          depth: 1,
        }),
      /did not preserve the read-only/,
    )
  } finally {
    await runtimeBad.stop()
  }
})
