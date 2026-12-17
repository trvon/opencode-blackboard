/**
 * Recursive child-session semantics adapted from trvon/pi-recurse v0.1.7 (MIT License).
 * Copyright (c) 2026 trevon. See THIRD_PARTY_NOTICES.md.
 */
import type { Plugin } from "@opencode/plugin"

import type { ModelSpec, RecurseConfig } from "./config.js"
import type { HandleStore } from "./handles.js"
import type { Worker } from "./worker.js"

export const CHILD_SYSTEM_PROMPT = `You are a sub-agent of a Recursive Language Model.
Answer one task about input held by a handle, not pasted into this conversation.
Use bb_rlm_peek to search/select relevant slices. Prefer one combined bb_llm_query when it fits.
Batch only independent shards. Reserve bb_rlm_query for branches needing their own search loop.
Check error/truncated/empty before using worker answers. A slow worker can run in the background
(background: true, then bb_rlm_wait); collect every job before you answer. Keep script output small.
Your default handle is the assigned input; other sessions' handles are unavailable.
Reply with the answer only: no preamble, no description of your process.`

export const READ_ONLY_DENIED_ACTIONS: readonly string[] = [
  "edit",
  "write",
  "apply_patch",
  "patch",
  "bash",
  "shell",
  "delete",
  "remove",
  "move",
  "subagent",
  "task",
  "bb_register_agent",
  "bb_post_finding",
  "bb_acknowledge_finding",
  "bb_resolve_finding",
  "bb_create_task",
  "bb_claim_task",
  "bb_update_task",
  "bb_complete_task",
  "bb_fail_task",
  "bb_create_context",
  "bb_set_context",
  "bb_link",
  "bb_unlink",
  "bb_subscribe",
  "bb_unsubscribe",
  "bb_mark_notification_read",
  "bb_mark_all_read",
  "bb_dismiss_notification",
  "bb_loop_create",
  "bb_loop_update",
  "bb_loop_delete",
  "bb_workflow_create",
  "bb_workflow_delete",
  "bb_workflow_claim",
  "bb_workflow_transition",
  "bb_workflow_revise",
  "bb_rlm_advise",
]

const READ_ONLY_DENIED_ACTION_SET = new Set(READ_ONLY_DENIED_ACTIONS)

export function isReadOnlyDeniedAction(action: string): boolean {
  return READ_ONLY_DENIED_ACTION_SET.has(action)
}

export const READ_ONLY_CHILD_PERMISSIONS: ReadonlyArray<{
  action: string
  resource: string
  effect: "allow" | "deny" | "ask"
}> = READ_ONLY_DENIED_ACTIONS.map((action) => ({
  action,
  resource: "*",
  effect: "deny" as const,
}))

const REQUIRED_DENY_ACTIONS = [
  "edit",
  "write",
  "apply_patch",
  "bash",
  "shell",
  "subagent",
] as const

export function validatePermissionRuleset(
  rules: ReadonlyArray<{ action: string; resource: string; effect: string }>,
): void {
  if (!Array.isArray(rules) || rules.length === 0) {
    throw new Error("child permission ruleset must be a non-empty Permission.Ruleset")
  }
  for (const rule of rules) {
    if (!rule || typeof rule !== "object") {
      throw new Error("each child permission rule must be an object")
    }
    if (typeof rule.action !== "string" || !rule.action.trim()) {
      throw new Error("child permission rule action must be a non-empty string")
    }
    if (typeof rule.resource !== "string" || !rule.resource.trim()) {
      throw new Error("child permission rule resource must be a non-empty string")
    }
    if (rule.effect !== "allow" && rule.effect !== "deny" && rule.effect !== "ask") {
      throw new Error('child permission rule effect must be "allow", "deny", or "ask"')
    }
  }
  for (const action of REQUIRED_DENY_ACTIONS) {
    const denied = rules.some(
      (rule) =>
        rule.action === action &&
        rule.effect === "deny" &&
        (rule.resource === "*" || rule.resource.length > 0),
    )
    if (!denied) {
      throw new Error(`child permission ruleset must deny "${action}"`)
    }
  }
}

function verifyCreatedPermissions(
  actual: ReadonlyArray<{ action: string; resource: string; effect: string }> | null | undefined,
): void {
  if (!actual || actual.length === 0) return
  for (const action of REQUIRED_DENY_ACTIONS) {
    const denied = actual.some(
      (rule) => rule.action === action && rule.effect === "deny",
    )
    if (!denied) {
      throw new Error(`child session did not preserve the read-only "${action}" deny rule`)
    }
  }
}

export interface ChildHandleSummary {
  handle: string
  label: string
  files: number
  lines: number
  chars: number
}

export interface ChildRequest {
  sessionID: string
  cwd: string
  task: string
  /** Scoped view: only assigned input and this child's own allocations. */
  store: HandleStore
  handles: ChildHandleSummary[]
  depth: number
  model?: ModelSpec
  maxTurns?: number
  signal?: AbortSignal
  /** Root session budget scope for worker calls (children charge their root session). */
  budgetScope?: string
}

export interface ChildResult {
  answer: string
  depth: number
}

export interface ChildRunner {
  run(req: ChildRequest): Promise<ChildResult>
}

export function childPrompt(
  req: Pick<ChildRequest, "task" | "handles">,
): string {
  const lines = req.handles.map(
    (handle) =>
      `- handle "${handle.handle}" (${handle.label}): ${handle.files} files, ${handle.lines} lines, ${handle.chars} chars`,
  )
  return `${lines.length ? `Input:\n${lines.join("\n")}\n\n` : ""}Task: ${req.task}`
}

export interface ChildTrackingHooks {
  registerChild(input: {
    childSessionID: string
    parentSessionID: string
    depth: number
    store: HandleStore
    maxTurns: number
    onExceeded: (reason: string) => void
    cancel: (reason: string) => void
  }): void
  releaseChild(childSessionID: string): void
}

export class OpenCodeChildRunner implements ChildRunner {
  constructor(
    private readonly ctx: Plugin.Context,
    private readonly config: RecurseConfig,
    private readonly tracking: ChildTrackingHooks,
  ) {}

  async run(req: ChildRequest): Promise<ChildResult> {
    req.signal?.throwIfAborted()
    validatePermissionRuleset(READ_ONLY_CHILD_PERMISSIONS)
    const sessionApi = this.ctx.session
    if (
      !sessionApi ||
      typeof sessionApi.create !== "function" ||
      typeof sessionApi.prompt !== "function" ||
      typeof sessionApi.wait !== "function" ||
      typeof sessionApi.context !== "function"
    ) {
      throw new Error("OpenCode child session APIs are unavailable")
    }
    const maxTurns = req.maxTurns ?? this.config.childMaxTurns
    const created = await sessionApi.create({
      parentID: req.sessionID,
      title: `bb_rlm_query: ${req.task.slice(0, 60)}`,
      ...(req.model
        ? {
            model: {
              providerID: req.model.providerID,
              id: req.model.id,
              ...(req.model.variant ? { variant: req.model.variant } : {}),
            },
          }
        : {}),
      permissions: [...READ_ONLY_CHILD_PERMISSIONS],
      metadata: { rlm_depth: req.depth },
    })
    const childSessionID = String(created.id)
    let stopped: Error | undefined
    let rejectStopped: ((error: Error) => void) | undefined
    const cancelled = new Promise<never>((_resolve, reject) => {
      rejectStopped = reject
    })
    // Prevent unhandled rejection when cancellation wins the race.
    cancelled.catch(() => {})
    let registered = false
    const stop = (message: string) => {
      if (stopped) return
      stopped = new Error(message)
      rejectStopped?.(stopped)
      void Promise.resolve(sessionApi.interrupt({ sessionID: childSessionID })).catch(() => {})
    }
    const abort = () => stop("bb_rlm_query aborted")
    req.signal?.addEventListener("abort", abort, { once: true })
    const timer = setTimeout(
      () => stop(`bb_rlm_query timed out after ${this.config.childTimeoutMs}ms`),
      this.config.childTimeoutMs,
    )
    timer.unref?.()
    try {
      if (req.signal?.aborted) abort()
      if (stopped) throw stopped
      verifyCreatedPermissions(created.permissions as never)
      if (stopped) throw stopped
      this.tracking.registerChild({
        childSessionID,
        parentSessionID: req.sessionID,
        depth: req.depth,
        store: req.store,
        maxTurns,
        onExceeded: (reason) => stop(reason),
        cancel: (reason) => stop(reason),
      })
      registered = true
      await Promise.race([
        (async () => {
          await sessionApi.prompt({
            sessionID: childSessionID,
            text: `${CHILD_SYSTEM_PROMPT}\n\n${childPrompt(req)}`,
            delivery: "queue",
          })
          if (stopped) throw stopped
          await sessionApi.wait({ sessionID: childSessionID })
        })(),
        cancelled,
      ])
      if (stopped) throw stopped
      const messages = await sessionApi.context({ sessionID: childSessionID })
      const answer = extractLastAssistantAnswer(messages)
      return { answer, depth: req.depth }
    } finally {
      clearTimeout(timer)
      req.signal?.removeEventListener("abort", abort)
      if (registered) this.tracking.releaseChild(childSessionID)
      if (typeof sessionApi.remove === "function") {
        await Promise.resolve(sessionApi.remove({ sessionID: childSessionID })).catch(() => {})
      }
    }
  }
}

export function extractLastAssistantAnswer(
  messages: ReadonlyArray<any>,
): string {
  const assistant = [...messages].reverse().find((message) => message?.type === "assistant")
  if (!assistant) throw new Error("child finished without an answer")
  if (assistant.error || assistant.finish === "error" || assistant.finish === "content-filter") {
    throw new Error(`child failed: ${assistant.error?.message ?? assistant.finish ?? "error"}`)
  }
  if (assistant.finish === "length") {
    throw new Error("child answer was cut off at the model's token limit")
  }
  const text = Array.isArray(assistant.content)
    ? assistant.content
        .filter((part: any) => part?.type === "text" && typeof part.text === "string")
        .map((part: any) => part.text)
        .join("")
        .trim()
    : ""
  if (!text) throw new Error("child finished without an answer")
  return text
}

/** Fallback runner using only the worker and scoped handles (no child session APIs). */
export class InProcessChildRunner implements ChildRunner {
  constructor(
    private readonly worker: Worker,
    private readonly config: RecurseConfig,
  ) {}

  async run(req: ChildRequest): Promise<ChildResult> {
    req.signal?.throwIfAborted()
    const chunks: string[] = []
    for (const summary of req.handles) {
      try {
        const handle = req.store.get(summary.handle)
        chunks.push(`=== HANDLE: ${handle.label} ===\n${handle.text}`)
      } catch {
        // A missing borrowed handle is left out; the task still runs.
      }
    }
    const result = await this.worker.query(
      {
        prompt: req.task,
        context: chunks.length > 0 ? chunks.join("\n\n") : undefined,
        model: req.model ?? this.config.childModel ?? this.config.worker,
      },
      req.signal,
      req.budgetScope ?? req.sessionID,
    )
    if (result.truncated) {
      throw new Error("in-process child answer was cut off at the model's token limit")
    }
    if (result.empty) throw new Error("in-process child returned no answer")
    return { answer: result.text.trim(), depth: req.depth }
  }
}
