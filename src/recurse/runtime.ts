/**
 * OpenCode V2 RLM/recurse runtime adapted from trvon/pi-recurse v0.1.7 (MIT License).
 * Copyright (c) 2026 trevon. See THIRD_PARTY_NOTICES.md.
 */
import type { Plugin } from "@opencode/plugin"

import { Advisor, createAdvisor } from "./advisor.js"
import {
  type ChildRequest,
  type ChildResult,
  type ChildRunner,
  InProcessChildRunner,
  OpenCodeChildRunner,
  isReadOnlyDeniedAction,
} from "./child.js"
import type { RecurseConfig } from "./config.js"
import { HandleStore } from "./handles.js"
import { JobStore, type Json } from "./jobs.js"
import {
  ReviewTracker,
  advisorGuideline,
  reminderText,
  steeringGuideline,
  toolBaseName,
} from "./review.js"
import { Worker, type WorkerRuntime, openCodeWorkerRuntime } from "./worker.js"

export interface SessionRecurseState {
  sessionID: string
  rootSessionID: string
  store: HandleStore
  jobs: JobStore
  depth: number
  parentSessionID?: string
  review: ReviewTracker
  jobReminderSent: boolean
  childSessionIDs: Set<string>
}

interface ChildTracking {
  maxTurns: number
  steps: number
  onExceeded: (reason: string) => void
  cancel: (reason: string) => void
}

export interface RecurseRuntimeOptions {
  config: RecurseConfig
  workerRuntime?: WorkerRuntime
  childRunner?: ChildRunner
}

interface Registration {
  dispose?: () => Promise<void> | void
}

function sessionIDFromEvent(event: any): string {
  const raw = event as Record<string, any>
  return String(
    raw?.data?.sessionID ??
      raw?.sessionID ??
      raw?.properties?.sessionID ??
      raw?.data?.info?.id ??
      "",
  )
}

export class RecurseRuntime {
  readonly config: RecurseConfig
  readonly worker: Worker
  readonly advisor?: Advisor
  readonly workerRuntime: WorkerRuntime
  private readonly childRunner: ChildRunner
  private readonly sessions = new Map<string, SessionRecurseState>()
  private readonly childTracking = new Map<string, ChildTracking>()
  private readonly childRuns = new Set<Promise<unknown>>()
  private readonly registrations: Registration[] = []
  private eventAbort?: AbortController
  private stopping = false

  constructor(
    private readonly ctx: Plugin.Context,
    options: RecurseRuntimeOptions,
  ) {
    this.config = options.config
    this.workerRuntime = options.workerRuntime ?? openCodeWorkerRuntime(ctx)
    this.worker = new Worker(this.config, this.workerRuntime)
    this.advisor = createAdvisor(this.config, this.workerRuntime)
    const tracking = {
      registerChild: (input: {
        childSessionID: string
        parentSessionID: string
        depth: number
        store: HandleStore
        maxTurns: number
        onExceeded: (reason: string) => void
        cancel: (reason: string) => void
      }) => this.registerChild(input),
      releaseChild: (childSessionID: string) => this.releaseChild(childSessionID),
    }
    const hasSessionChildApi =
      typeof ctx.session?.create === "function" &&
      typeof ctx.session?.prompt === "function" &&
      typeof ctx.session?.wait === "function" &&
      typeof ctx.session?.context === "function"
    this.childRunner =
      options.childRunner ??
      (hasSessionChildApi
        ? new OpenCodeChildRunner(ctx, this.config, tracking)
        : new InProcessChildRunner(this.worker, this.config))
  }

  get cwd(): string {
    const directory = (this.ctx as { location?: { directory?: unknown } }).location?.directory
    return typeof directory === "string" && directory ? directory : process.cwd()
  }

  async start(): Promise<void> {
    this.stopping = false
    if (typeof this.ctx.session?.hook === "function") {
      this.registrations.push(
        await this.ctx.session.hook("context", (event: any) => {
          if (!this.config.steer) return
          const sessionID = sessionIDFromEvent(event)
          if (
            sessionID &&
            (this.childTracking.has(sessionID) || this.getDepth(sessionID) > 0)
          ) {
            return
          }
          const scope = this.rootSessionID(sessionID || "default")
          const parts = [steeringGuideline(this.config.exposure)]
          if (this.advisor) {
            const left = this.advisor.callsLeftFor(scope)
            if (left === undefined || left > 0) {
              parts.push(advisorGuideline(this.config.exposure))
            }
          }
          event.system.push({ type: "text", text: parts.join("\n\n") })
        }),
        await this.ctx.session.hook("prompt", (event: any) => {
          const sessionID = sessionIDFromEvent(event)
          const state = sessionID ? this.sessions.get(sessionID) : undefined
          if (!state) return
          state.review = new ReviewTracker()
          state.jobReminderSent = false
        }),
        await this.ctx.session.hook("experimental.idle", async (event: any) => {
          try {
            await this.handleIdle(event)
          } catch {
            // Idle reminder delivery must never fail the session transition.
          }
        }),
        await this.ctx.session.hook("experimental.step", (event: any) => {
          this.handleStep(event)
        }),
      )
    }
    if (typeof this.ctx.tool?.hook === "function") {
      this.registrations.push(
        await this.ctx.tool.hook("execute.before", (event: any) => {
          const sessionID = sessionIDFromEvent(event)
          if (!sessionID || !this.childTracking.has(sessionID)) return
          const tool = toolBaseName(String(event?.tool ?? ""))
          if (isReadOnlyDeniedAction(tool)) {
            throw new Error(`read-only recursive child cannot call ${tool}`)
          }
        }),
        await this.ctx.tool.hook("execute.after", (event: any) => {
          this.handleToolAfter(event)
        }),
      )
    }
    const permission = (
      this.ctx as {
        permission?: {
          hook?: (
            name: string,
            callback: (event: any) => Promise<void> | void,
          ) => Promise<Registration>
        }
      }
    ).permission
    if (typeof permission?.hook === "function") {
      this.registrations.push(
        await permission.hook("evaluate", (event: any) => {
          const sessionID = sessionIDFromEvent(event)
          if (!sessionID || !this.childTracking.has(sessionID)) return
          const action = String(event?.action ?? "")
          if (
            isReadOnlyDeniedAction(action) ||
            isReadOnlyDeniedAction(toolBaseName(action)) ||
            event?.effect === "ask"
          ) {
            event.effect = "deny"
            event.message = `read-only recursive child cannot perform ${action || "this action"}`
          }
        }),
      )
    }
    await this.subscribeSessionDeleted()
  }

  private cancelTrackedChildren(reason: string): void {
    for (const tracking of [...this.childTracking.values()]) {
      try {
        tracking.cancel(reason)
      } catch {
        // Continue cancelling other children.
      }
    }
  }

  async stop(): Promise<void> {
    this.stopping = true
    this.cancelTrackedChildren("bb_rlm runtime disposed")
    this.eventAbort?.abort()
    this.eventAbort = undefined
    for (const registration of this.registrations.splice(0)) {
      try {
        await registration.dispose?.()
      } catch {
        // Continue disposing remaining registrations.
      }
    }
    for (const sessionID of [...this.sessions.keys()]) this.clearSession(sessionID)
    this.sessions.clear()
    this.childTracking.clear()
    if (this.childRuns.size > 0) {
      let timer: NodeJS.Timeout | undefined
      try {
        await Promise.race([
          Promise.allSettled([...this.childRuns]),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 2_000)
            timer.unref?.()
          }),
        ])
      } finally {
        if (timer) clearTimeout(timer)
      }
    }
    this.worker.resetBudgets()
    this.advisor?.resetBudgets()
  }

  private async subscribeSessionDeleted(): Promise<void> {
    if (this.stopping) return
    const subscribe = this.ctx.event?.subscribe
    if (typeof subscribe !== "function") return
    const controller = new AbortController()
    this.eventAbort = controller
    void (async () => {
      try {
        for await (const event of subscribe({
          types: ["session.deleted"] as never[],
          signal: controller.signal,
        })) {
          if (controller.signal.aborted) break
          const type = String((event as { type?: string })?.type ?? "")
          if (type === "session.deleted") {
            const sessionID = sessionIDFromEvent(event)
            if (sessionID) this.clearSession(sessionID)
          }
        }
      } catch (error) {
        if ((error as Error)?.name !== "AbortError" && !controller.signal.aborted) {
          // Event streams are best-effort; cleanup still happens on stop().
        }
      }
    })()
  }

  private newStore(): HandleStore {
    return new HandleStore(
      new Map(),
      new Set(),
      undefined,
      undefined,
      { maxBytes: this.config.maxSessionBytes, maxHandles: this.config.maxHandles },
    )
  }

  session(sessionID: string): SessionRecurseState {
    const existing = this.sessions.get(sessionID)
    if (existing) return existing
    const state: SessionRecurseState = {
      sessionID,
      rootSessionID: sessionID,
      store: this.newStore(),
      jobs: new JobStore("j"),
      depth: 0,
      review: new ReviewTracker(),
      jobReminderSent: false,
      childSessionIDs: new Set(),
    }
    this.sessions.set(sessionID, state)
    return state
  }

  getDepth(sessionID: string): number {
    return this.sessions.get(sessionID)?.depth ?? 0
  }

  rootSessionID(sessionID: string): string {
    return this.sessions.get(sessionID)?.rootSessionID ?? sessionID
  }

  private registerChild(input: {
    childSessionID: string
    parentSessionID: string
    depth: number
    store: HandleStore
    maxTurns: number
    onExceeded: (reason: string) => void
    cancel: (reason: string) => void
  }): void {
    const parent = this.sessions.get(input.parentSessionID)
    const rootSessionID = parent?.rootSessionID ?? input.parentSessionID
    const state: SessionRecurseState = {
      sessionID: input.childSessionID,
      rootSessionID,
      store: input.store,
      jobs: new JobStore(`d${input.depth}j`),
      depth: input.depth,
      parentSessionID: input.parentSessionID,
      review: new ReviewTracker(),
      jobReminderSent: false,
      childSessionIDs: new Set(),
    }
    this.sessions.set(input.childSessionID, state)
    this.childTracking.set(input.childSessionID, {
      maxTurns: input.maxTurns,
      steps: 0,
      onExceeded: input.onExceeded,
      cancel: input.cancel,
    })
    parent?.childSessionIDs.add(input.childSessionID)
  }

  private releaseChild(childSessionID: string): void {
    this.childTracking.delete(childSessionID)
    const state = this.sessions.get(childSessionID)
    if (!state) return
    if (state.parentSessionID) {
      this.sessions.get(state.parentSessionID)?.childSessionIDs.delete(childSessionID)
    }
    this.disposeState(state)
    this.sessions.delete(childSessionID)
  }

  private disposeState(state: SessionRecurseState): void {
    try {
      state.jobs.dispose()
    } catch {
      // Ignore cleanup errors.
    }
    try {
      state.store.dispose()
    } catch {
      // Ignore cleanup errors.
    }
  }

  clearSession(sessionID: string): void {
    const state = this.sessions.get(sessionID)
    if (!state) return
    const isRoot = state.rootSessionID === sessionID
    for (const childID of [...state.childSessionIDs]) {
      const tracking = this.childTracking.get(childID)
      if (tracking) {
        try {
          tracking.cancel("parent session ended")
        } catch {
          // Ignore child cancellation failure while clearing the session.
        }
      }
      this.releaseChild(childID)
    }
    if (isRoot) {
      for (const childID of [...this.childTracking.keys()]) {
        if (this.sessions.get(childID)?.rootSessionID === sessionID) {
          const tracking = this.childTracking.get(childID)
          try {
            tracking?.cancel("parent session ended")
          } catch {
            // Ignore cancellation failure.
          }
          this.releaseChild(childID)
        }
      }
    }
    this.sessions.delete(sessionID)
    this.childTracking.delete(sessionID)
    this.disposeState(state)
    if (isRoot) {
      this.worker.clearBudget(sessionID)
      this.advisor?.clearBudget(sessionID)
    }
  }

  async runChild(req: ChildRequest): Promise<ChildResult> {
    const run = this.worker.runChild(
      req.depth,
      () => this.childRunner.run(req),
      req.signal,
    )
    this.childRuns.add(run)
    try {
      return await run
    } finally {
      this.childRuns.delete(run)
    }
  }

  private handleStep(event: any): void {
    const sessionID = sessionIDFromEvent(event)
    const tracking = this.childTracking.get(sessionID)
    if (!tracking) return
    tracking.steps++
    if (tracking.steps > tracking.maxTurns) {
      tracking.onExceeded(
        `bb_rlm_query exceeded childMaxTurns (${tracking.maxTurns})`,
      )
    }
  }

  private handleToolAfter(event: any): void {
    if (this.stopping) return
    const sessionID = sessionIDFromEvent(event)
    if (!sessionID) return
    let state = this.sessions.get(sessionID)
    if (!state) {
      if (!this.advisor || !this.config.steer) return
      state = this.session(sessionID)
    }
    if (state.depth > 0) return
    const tool = String(event?.tool ?? "")
    const isError = event?.status !== "completed"
    const output =
      event?.status === "completed"
        ? (event?.result?.output ?? event?.result?.metadata)
        : undefined
    state.review.record(tool, isError, output)
  }

  private async handleIdle(event: any): Promise<void> {
    if (this.stopping) return
    if (Array.isArray(event?.background) && event.background.length > 0) return
    const sessionID = sessionIDFromEvent(event)
    const state = sessionID ? this.sessions.get(sessionID) : undefined
    if (!state || state.depth > 0) return
    const messages: string[] = []
    if (state.jobs.size > 0 && !state.jobReminderSent) {
      state.jobReminderSent = true
      const views = state.jobs.list()
      const running = views.filter((view) => view.status === "running").length
      const list = views
        .map((view) => `${view.job} (${view.kind}, ${view.status}): ${view.label}`)
        .join("\n")
      const waitRef =
        this.config.exposure === "direct"
          ? "bb_rlm_wait"
          : this.config.exposure === "codemode"
            ? "tools.bb_rlm_wait"
            : "bb_rlm_wait (or tools.bb_rlm_wait in Code Mode)"
      const jobsRef =
        this.config.exposure === "direct"
          ? "bb_rlm_jobs"
          : this.config.exposure === "codemode"
            ? "tools.bb_rlm_jobs"
            : "bb_rlm_jobs (or tools.bb_rlm_jobs in Code Mode)"
      messages.push(
        `bb_rlm: ${views.length} background job${views.length > 1 ? "s are" : " is"} not collected (${running} still running):\n${list}\n` +
          `Collect them with ${waitRef} before answering, or cancel the ones you no longer need with ${jobsRef}({ cancel: [...] }).`,
      )
    }
    if (this.advisor && this.config.steer) {
      const due = state.review.next()
      if (due) messages.push(reminderText(due, this.config.exposure))
    }
    if (messages.length === 0) return
    try {
      await this.ctx.session.synthetic({
        sessionID: sessionID as never,
        text: messages.join("\n\n"),
        description: "bb_rlm reminder",
        delivery: "queue",
      })
    } catch {
      // Session may have gone away; ignore delivery failure.
    }
  }

  /** Current unapproved reason for a session, if any (used by tests/diagnostics). */
  unapprovedReason(sessionID: string): string | undefined {
    return this.sessions.get(sessionID)?.review.unapproved()
  }

  jsonJobList(sessionID: string): Json {
    return this.session(sessionID).jobs.list() as unknown as Json
  }
}
