/**
 * YAMS-backed loop and workflow controller runtime for OpenCode V2.
 * Loop/workflow concepts and cron parsing adapted from pi-loop v0.8.7 (MIT).
 */
import type { Plugin } from "@opencode/plugin"

import type { YamsBlackboard } from "../blackboard.js"
import {
  META,
  metadataValue,
  statusTag,
  type StoredDocument,
} from "../document_store.js"
import {
  DEFAULT_LOOP_EXPIRY_MS,
  cronToNextFire,
  expiresAtFromDuration,
  parseDurationMs,
  parseInterval,
} from "./cron.js"
import {
  MAX_WORKFLOW_EVIDENCE_CHARS,
  applyWorkflowRevision,
  validateWorkflowDefinition,
  workflowStateAvailableOutcomes,
  workflowWakeMessage,
  type WorkflowDefinition,
  type WorkflowRevisionChange,
  type WorkflowRunState,
} from "./workflow.js"

export type LoopTriggerType = "dynamic" | "cron" | "event"

export interface LoopTrigger {
  type: LoopTriggerType
  schedule?: string
  eventType?: string
}

export interface LoopRecord {
  id: string
  prompt: string
  trigger: LoopTrigger
  sessionId: string
  status: string
  nextFireAt?: number
  expiresAt: number
  maxFires?: number
  fireCount: number
  iteration: number
  awaitingUpdate: boolean
  state?: string
  metrics?: string
  lastNudgedIteration?: string
  lastFiredAt?: number
  recurring: boolean
  createdAt: string
}

export interface CreateLoopInput {
  prompt: string
  trigger: LoopTriggerType
  schedule?: string
  event_type?: string
  recurring?: boolean
  max_fires?: number
  expires_in?: string
  state?: string
  metrics?: string
}

export interface UpdateLoopInput {
  id: string
  status: "continue" | "paused" | "completed"
  state?: string
  metrics?: string
  next_interval?: string
}

export interface WorkflowRecord {
  id: string
  goal: string
  sessionId: string
  status: string
  definition: WorkflowDefinition
  definitionRevision: number
  state: WorkflowRunState
  expiresAt: number
  maxFires?: number
  fireCount: number
  nextFireAt?: number
  lastNudgedKey?: string
  createdAt: string
}

export interface CreateWorkflowInput {
  goal: string
  definition: string | WorkflowDefinition
  max_fires?: number
  expires_in?: string
}

export interface ReviseWorkflowInput {
  id: string
  expected_revision: number
  expected_state: string
  expected_transition_seq: number
  reason: string
  changes: string | WorkflowRevisionChange[]
}

const WORKFLOW_LEASE_MS = 15 * 60 * 1000

function numberMeta(metadata: Record<string, string>, key: string): number | undefined {
  const value = metadataValue(metadata, key)
  if (value === undefined) return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function jsonMeta<T>(metadata: Record<string, string>, key: string): T | undefined {
  const value = metadataValue(metadata, key)
  if (value === undefined) return undefined
  try {
    return JSON.parse(value) as T
  } catch {
    return undefined
  }
}

function jsonParse<T>(value: string, label: string): T {
  try {
    return JSON.parse(value) as T
  } catch (error) {
    throw new Error(`Invalid ${label} JSON: ${(error as Error).message}`)
  }
}

function toLoop(doc: StoredDocument<unknown>): LoopRecord {
  const content = (doc.content ?? {}) as {
    id?: string
    prompt?: string
    trigger?: LoopTrigger
    created_at?: string
  }
  const meta = doc.metadata
  return {
    id: content.id ?? metadataValue(meta, META.id) ?? "",
    prompt: content.prompt ?? "",
    trigger: content.trigger ?? { type: "dynamic" },
    sessionId: metadataValue(meta, "bb_session_id") ?? "",
    status: metadataValue(meta, META.status) ?? "active",
    nextFireAt: numberMeta(meta, "bb_next_fire_at"),
    expiresAt: numberMeta(meta, "bb_expires_at") ?? 0,
    maxFires: numberMeta(meta, "bb_max_fires"),
    fireCount: numberMeta(meta, "bb_fire_count") ?? 0,
    iteration: numberMeta(meta, "bb_iteration") ?? 0,
    awaitingUpdate: metadataValue(meta, "bb_awaiting_update") === "1",
    state: metadataValue(meta, "bb_dynamic_state"),
    metrics: metadataValue(meta, "bb_dynamic_metrics"),
    lastNudgedIteration: metadataValue(meta, "bb_last_nudged_iteration"),
    lastFiredAt: numberMeta(meta, "bb_last_fired_at"),
    recurring: metadataValue(meta, "bb_recurring") !== "0",
    createdAt: content.created_at ?? metadataValue(meta, META.createdAt) ?? "",
  }
}

function toWorkflow(doc: StoredDocument<unknown>): WorkflowRecord {
  const content = (doc.content ?? {}) as {
    id?: string
    goal?: string
    created_at?: string
    definition?: WorkflowDefinition
  }
  const meta = doc.metadata
  const definition =
    jsonMeta<WorkflowDefinition>(meta, "bb_definition_json") ?? content.definition
  const state = jsonMeta<WorkflowRunState>(meta, "bb_workflow_state_json")
  if (!definition || !state) {
    throw new Error(`Workflow ${content.id ?? metadataValue(meta, META.id) ?? ""} is missing definition state`)
  }
  return {
    id: content.id ?? metadataValue(meta, META.id) ?? "",
    goal: content.goal ?? "",
    sessionId: metadataValue(meta, "bb_session_id") ?? "",
    status: metadataValue(meta, META.status) ?? "active",
    definition,
    definitionRevision: numberMeta(meta, "bb_definition_revision") ?? 1,
    state,
    expiresAt: numberMeta(meta, "bb_expires_at") ?? 0,
    maxFires: numberMeta(meta, "bb_max_fires"),
    fireCount: numberMeta(meta, "bb_fire_count") ?? 0,
    nextFireAt: numberMeta(meta, "bb_next_fire_at"),
    lastNudgedKey: metadataValue(meta, "bb_last_nudged_key"),
    createdAt: content.created_at ?? metadataValue(meta, META.createdAt) ?? "",
  }
}

function loopWakeText(loop: LoopRecord): string {
  const lines = [`[Blackboard loop #${loop.id}]`, loop.prompt]
  if (loop.state) lines.push(`State: ${loop.state}`)
  if (loop.metrics) lines.push(`Metrics: ${loop.metrics}`)
  if (loop.trigger.type === "dynamic") {
    lines.push("Finish this iteration with bb_loop_update (continue, paused, or completed).")
  }
  return lines.join("\n")
}

function nextWorkflowFireAt(definition: WorkflowDefinition, state: WorkflowRunState, now: number): number | undefined {
  const loop = definition.states[state.currentState]?.loop
  if (!loop) return undefined
  if (loop.startImmediately && (state.stateFireCount ?? 0) === 0) return now
  return cronToNextFire(parseInterval(loop.schedule).cron, new Date(now)).getTime()
}

function isSessionGone(error: unknown): boolean {
  const name = error instanceof Error ? error.name : ""
  const message = error instanceof Error ? error.message : String(error)
  return /SessionNotFound|Session not found|session.*not found/i.test(`${name} ${message}`)
}

export class ControllerRuntime {
  readonly runtimeId: string
  private nextTimer?: NodeJS.Timeout
  private eventAbort?: AbortController
  private eventSignature = ""
  private hookRegistration?: { dispose: () => Promise<void> }
  private stopping = false
  private workflowLeaseOwner(sessionId: string): string {
    return `${sessionId}:${this.runtimeId}`
  }

  constructor(
    private readonly ctx: Plugin.Context,
    private readonly blackboard: YamsBlackboard,
  ) {
    this.runtimeId = `${this.blackboard.instanceId}:${Math.random().toString(36).slice(2, 8)}`
  }

  get store() {
    return this.blackboard.store
  }

  async start(): Promise<void> {
    this.stopping = false
    this.hookRegistration = await this.ctx.session.hook("experimental.idle", async (event) => {
      try {
        await this.handleIdle(event)
      } catch {
        // Daemon outages must not fail idle transitions; the scheduler retries.
      }
    })
    await this.reloadSchedule()
  }

  async stop(): Promise<void> {
    this.stopping = true
    if (this.nextTimer) clearTimeout(this.nextTimer)
    this.nextTimer = undefined
    this.eventAbort?.abort()
    this.eventAbort = undefined
    this.eventSignature = ""
    try {
      await this.hookRegistration?.dispose()
    } finally {
      this.hookRegistration = undefined
    }
  }

  // ---------------------------------------------------------------------------
  // Loops
  // ---------------------------------------------------------------------------

  async createLoop(input: CreateLoopInput, sessionId: string): Promise<LoopRecord> {
    const prompt = input.prompt.trim()
    if (!prompt) throw new Error("Loop prompt must not be empty")
    const now = Date.now()
    if (!sessionId) throw new Error("A session ID is required to create a loop")
    const expiresIn = input.expires_in ?? undefined
    const expiresAt = expiresIn
      ? expiresAtFromDuration(now, parseDurationMs(expiresIn))
      : expiresAtFromDuration(now, DEFAULT_LOOP_EXPIRY_MS)
    if (input.max_fires !== undefined && (!Number.isInteger(input.max_fires) || input.max_fires < 1)) {
      throw new Error("max_fires must be a positive integer")
    }
    let trigger: LoopTrigger
    let nextFireAt: number | undefined
    let awaitingUpdate = false
    if (input.trigger === "dynamic") {
      trigger = { type: "dynamic" }
      nextFireAt = now
      awaitingUpdate = true
    } else if (input.trigger === "cron") {
      if (!input.schedule) throw new Error("schedule is required for cron/interval loops")
      const parsed = parseInterval(input.schedule)
      trigger = { type: "cron", schedule: parsed.cron }
      nextFireAt = cronToNextFire(parsed.cron, new Date(now)).getTime()
    } else if (input.trigger === "event") {
      if (!input.event_type) throw new Error("event_type is required for event loops")
      trigger = { type: "event", eventType: input.event_type }
    } else {
      throw new Error(`Unsupported loop trigger "${String(input.trigger)}"`)
    }
    const recurring = input.recurring ?? true
    const id = `loop-${now}-${Math.random().toString(36).slice(2, 8)}`
    const created = await this.store.createDocument({
      kind: "loop",
      id,
      content: { kind: "loop", id, prompt, trigger, created_at: new Date(now).toISOString() },
      status: "active",
      metadata: {
        bb_session_id: sessionId,
        bb_trigger_type: trigger.type,
        bb_schedule: trigger.schedule,
        bb_event_type: trigger.eventType,
        bb_next_fire_at: nextFireAt !== undefined ? String(nextFireAt) : undefined,
        bb_expires_at: String(expiresAt),
        bb_max_fires: input.max_fires !== undefined ? String(input.max_fires) : undefined,
        bb_fire_count: "0",
        bb_iteration: "0",
        bb_awaiting_update: awaitingUpdate ? "1" : "0",
        bb_dynamic_state: input.state,
        bb_dynamic_metrics: input.metrics,
        bb_recurring: recurring ? "1" : "0",
      },
      tags: ["loop", `session:${sessionId}`],
    })
    await this.reloadSchedule()
    return toLoop(created)
  }

  private parseLoopDocument(doc: StoredDocument<unknown>): LoopRecord {
    return toLoop(doc)
  }

  async listLoops(input: { status?: string; session_id?: string; ownedOnly?: boolean } = {}): Promise<LoopRecord[]> {
    const tags: string[] = []
    if (input.ownedOnly) tags.push(this.store.instanceTag)
    if (input.status) tags.push(statusTag(input.status))
    if (input.session_id) tags.push(`session:${input.session_id}`)
    const result = await this.store.listHydrated<unknown>({
      kind: "loop",
      tags,
      limit: 200,
    })
    return result.documents
      .map((doc) => this.parseLoopDocument(doc))
      .filter((loop) => input.status !== undefined ? loop.status === input.status : loop.status !== "deleted")
  }

  async updateLoop(input: UpdateLoopInput): Promise<LoopRecord> {
    const doc = await this.store.readById<unknown>("loop", input.id)
    if (!doc) throw new Error(`Loop not found: ${input.id}`)
    const now = Date.now()
    const updated = await this.store.mutate(doc, (current) => {
      const loop = this.parseLoopDocument(current)
      if (loop.trigger.type !== "dynamic") {
        throw new Error("bb_loop_update only applies to dynamic goal loops")
      }
      if (loop.status === "completed" || loop.status === "deleted" || loop.status === "expired") {
        throw new Error(`Loop ${loop.id} is already ${loop.status}`)
      }
      if (now >= loop.expiresAt) throw new Error(`Loop ${loop.id} has expired; recreate it explicitly`)
      if (input.status === "continue") {
        const nextIteration = loop.iteration + 1
        const nextFireAt = input.next_interval
          ? now + parseDurationMs(input.next_interval)
          : now
        return {
          metadata: {
            [META.status]: "active",
            bb_iteration: String(nextIteration),
            bb_awaiting_update: "1",
            bb_next_fire_at: String(nextFireAt),
            bb_dynamic_state: input.state ?? loop.state,
            bb_dynamic_metrics: input.metrics ?? loop.metrics,
            bb_last_nudged_iteration: "",
          },
          addTags: [statusTag("active")],
          removeTags: [statusTag(loop.status)],
        }
      }
      if (input.status === "paused") {
        return {
          metadata: {
            [META.status]: "paused",
            bb_awaiting_update: "0",
            bb_next_fire_at: "",
            bb_dynamic_state: input.state ?? loop.state,
            bb_dynamic_metrics: input.metrics ?? loop.metrics,
          },
          addTags: [statusTag("paused")],
          removeTags: [statusTag(loop.status)],
        }
      }
      return {
        metadata: {
          [META.status]: "completed",
          bb_awaiting_update: "0",
          bb_next_fire_at: "",
          bb_dynamic_state: input.state ?? loop.state,
          bb_dynamic_metrics: input.metrics ?? loop.metrics,
        },
        addTags: [statusTag("completed")],
        removeTags: [statusTag(loop.status)],
      }
    })
    if (!updated) throw new Error(`Loop ${input.id} could not be updated`)
    await this.reloadSchedule()
    return this.parseLoopDocument(updated)
  }

  async deleteLoop(id: string, action: "pause" | "delete" = "delete"): Promise<void> {
    const doc = await this.store.readById<unknown>("loop", id)
    if (!doc) throw new Error(`Loop not found: ${id}`)
    const nextStatus = action === "pause" ? "paused" : "deleted"
    await this.store.mutate(doc, (current) => {
      const loop = this.parseLoopDocument(current)
      return {
        metadata: { [META.status]: nextStatus, bb_awaiting_update: "0", bb_next_fire_at: "" },
        addTags: [statusTag(nextStatus)],
        removeTags: [statusTag(loop.status)],
      }
    })
    await this.reloadSchedule()
  }

  private async deliverWake(sessionId: string, text: string, description: string): Promise<void> {
    try {
      await this.ctx.session.synthetic({
        sessionID: sessionId as any,
        text,
        description,
        delivery: "queue",
      })
    } catch (error) {
      if (isSessionGone(error)) {
        await this.pauseSessionControllers(sessionId, "session_deleted")
        return
      }
      // Delivery failures should not crash timers; next iteration will retry.
    }
  }

  private async pauseSessionControllers(sessionId: string, reason: string): Promise<void> {
    const loops = await this.listLoops({ session_id: sessionId, ownedOnly: true }).catch(() => [])
    for (const loop of loops) {
      if (loop.status !== "active") continue
      const doc = await this.store.readById<unknown>("loop", loop.id).catch(() => null)
      if (!doc) continue
      await this.store.mutate(doc, (current) => {
        const fresh = this.parseLoopDocument(current)
        if (fresh.status === "paused" || fresh.status === "completed" || fresh.status === "deleted") return null
        return {
          metadata: { [META.status]: "paused", bb_awaiting_update: "0", bb_next_fire_at: "", bb_pause_reason: reason },
          addTags: [statusTag("paused")],
          removeTags: [statusTag(fresh.status)],
        }
      }).catch(() => null)
    }
    const workflows = await this.listWorkflows({ session_id: sessionId, ownedOnly: true }).catch(() => [])
    for (const workflow of workflows) {
      if (workflow.status !== "active") continue
      const doc = await this.store.readById<unknown>("workflow", workflow.id).catch(() => null)
      if (!doc) continue
      await this.store.mutate(doc, (current) => {
        const fresh = toWorkflow(current)
        if (fresh.status !== "active") return null
        return {
          metadata: { [META.status]: "paused", bb_pause_reason: reason },
          addTags: [statusTag("paused")],
          removeTags: [statusTag(fresh.status)],
        }
      }).catch(() => null)
    }
  }

  // ---------------------------------------------------------------------------
  // Workflows
  // ---------------------------------------------------------------------------

  private parseDefinition(definition: string | WorkflowDefinition): WorkflowDefinition {
    const parsed = typeof definition === "string" ? jsonParse<unknown>(definition, "workflow definition") : definition
    const error = validateWorkflowDefinition(parsed)
    if (error) throw new Error(error)
    return parsed as WorkflowDefinition
  }

  private newWorkflowState(definition: WorkflowDefinition): WorkflowRunState {
    return {
      currentState: definition.initialState,
      transitionSeq: 0,
      executionId: `exec-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      executionStatus: "active",
      attempts: { [definition.initialState]: 1 },
      stateStartedAt: Date.now(),
      stateFireCount: 0,
    }
  }

  async createWorkflow(input: CreateWorkflowInput, sessionId: string): Promise<WorkflowRecord> {
    if (!input.goal.trim()) throw new Error("Workflow goal must not be empty")
    if (!sessionId) throw new Error("A session ID is required to create a workflow")
    const definition = this.parseDefinition(input.definition)
    const now = Date.now()
    const expiresAt = input.expires_in
      ? expiresAtFromDuration(now, parseDurationMs(input.expires_in))
      : expiresAtFromDuration(now, DEFAULT_LOOP_EXPIRY_MS)
    if (input.max_fires !== undefined && (!Number.isInteger(input.max_fires) || input.max_fires < 1)) {
      throw new Error("max_fires must be a positive integer")
    }
    const id = `wf-${now}-${Math.random().toString(36).slice(2, 8)}`
    const state = this.newWorkflowState(definition)
    const nextFireAt = nextWorkflowFireAt(definition, state, now)
    const created = await this.store.createDocument({
      kind: "workflow",
      id,
      content: {
        kind: "workflow",
        id,
        goal: input.goal,
        definition,
        created_at: new Date(now).toISOString(),
      },
      status: "active",
      metadata: {
        bb_session_id: sessionId,
        bb_definition_json: JSON.stringify(definition),
        bb_definition_revision: "1",
        bb_workflow_state_json: JSON.stringify(state),
        bb_expires_at: String(expiresAt),
        bb_max_fires: input.max_fires !== undefined ? String(input.max_fires) : undefined,
        bb_fire_count: "0",
        bb_next_fire_at: nextFireAt !== undefined ? String(nextFireAt) : undefined,
        bb_last_nudged_key: "",
      },
      tags: [
        "workflow",
        `session:${sessionId}`,
        `state:${definition.initialState}`,
      ],
    })
    await this.reloadSchedule()
    return toWorkflow(created)
  }

  async listWorkflows(input: { status?: string; session_id?: string; ownedOnly?: boolean } = {}): Promise<WorkflowRecord[]> {
    const tags: string[] = []
    if (input.ownedOnly) tags.push(this.store.instanceTag)
    if (input.status) tags.push(statusTag(input.status))
    if (input.session_id) tags.push(`session:${input.session_id}`)
    const result = await this.store.listHydrated<unknown>({
      kind: "workflow",
      tags,
      limit: 200,
    })
    return result.documents
      .map((doc) => toWorkflow(doc))
      .filter((workflow) => input.status !== undefined ? workflow.status === input.status : workflow.status !== "deleted")
  }

  async claimWorkflow(id: string, sessionId: string): Promise<WorkflowRecord> {
    const doc = await this.store.readById<unknown>("workflow", id)
    if (!doc) throw new Error(`Workflow not found: ${id}`)
    const owner = this.workflowLeaseOwner(sessionId)
    const now = Date.now()
    const updated = await this.store.mutate(doc, (current) => {
      const workflow = toWorkflow(current)
      if (workflow.status !== "active") throw new Error(`Workflow ${id} is not active`)
      if (now >= workflow.expiresAt) throw new Error(`Workflow ${id} has expired`)
      if (workflow.state.executionStatus !== "active") throw new Error("Workflow execution is not active")
      if (
        workflow.state.leaseOwner &&
        workflow.state.leaseOwner !== owner &&
        (workflow.state.leaseExpiresAt ?? 0) > now
      ) {
        throw new Error(`Workflow ${id} lease is held by ${workflow.state.leaseOwner}`)
      }
      const nextState: WorkflowRunState = {
        ...workflow.state,
        leaseOwner: owner,
        leaseExpiresAt: now + WORKFLOW_LEASE_MS,
      }
      return {
        metadata: { bb_workflow_state_json: JSON.stringify(nextState) },
      }
    })
    if (!updated) throw new Error(`Workflow ${id} could not be claimed`)
    return toWorkflow(updated)
  }

  async transitionWorkflow(
    id: string,
    input: { outcome: string; evidence?: string },
    sessionId: string,
  ): Promise<WorkflowRecord> {
    const doc = await this.store.readById<unknown>("workflow", id)
    if (!doc) throw new Error(`Workflow not found: ${id}`)
    const owner = this.workflowLeaseOwner(sessionId)
    const now = Date.now()
    if (input.evidence && input.evidence.length > MAX_WORKFLOW_EVIDENCE_CHARS) {
      throw new Error(`evidence exceeds ${MAX_WORKFLOW_EVIDENCE_CHARS} characters`)
    }
    const updated = await this.store.mutate(doc, (current) => {
      const workflow = toWorkflow(current)
      if (workflow.status !== "active") throw new Error(`Workflow ${id} is not active`)
      if (now >= workflow.expiresAt) throw new Error(`Workflow ${id} has expired`)
      if (!workflow.state.leaseOwner || workflow.state.leaseOwner !== owner) {
        throw new Error("Workflow lease is not held by this session; call bb_workflow_claim first")
      }
      if ((workflow.state.leaseExpiresAt ?? 0) <= now) {
        throw new Error("Workflow lease expired; call bb_workflow_claim to renew it")
      }
      const currentState = workflow.definition.states[workflow.state.currentState]
      const destinationId = currentState?.on?.[input.outcome]
      if (!destinationId) {
        const allowed = workflowStateAvailableOutcomes(workflow.definition, workflow.state)
        throw new Error(`Outcome "${input.outcome}" is not available; allowed: ${allowed.join(", ") || "none"}`)
      }
      const destination = workflow.definition.states[destinationId]
      if (destination?.maxAttempts !== undefined) {
        const used = workflow.state.attempts[destinationId] ?? 0
        if (used >= destination.maxAttempts) {
          throw new Error(`State "${destinationId}" has reached maxAttempts (${destination.maxAttempts})`)
        }
      }
      const attempts = {
        ...workflow.state.attempts,
        [destinationId]: (workflow.state.attempts[destinationId] ?? 0) + 1,
      }
      const nextState: WorkflowRunState = {
        currentState: destinationId,
        transitionSeq: workflow.state.transitionSeq + 1,
        executionId: `exec-${now}-${Math.random().toString(36).slice(2, 8)}`,
        executionStatus: destination?.terminal ?? "active",
        attempts,
        lastTransition: {
          from: workflow.state.currentState,
          to: destinationId,
          outcome: input.outcome,
          evidence: input.evidence,
          at: now,
        },
        stateStartedAt: now,
        stateFireCount: 0,
      }
      const nextStatus = destination?.terminal === "completed"
        ? "completed"
        : destination?.terminal === "paused"
          ? "paused"
          : "active"
      const pauseKind = destination?.terminal === "paused" ? "semantic_terminal" : undefined
      const nextFireAt = nextWorkflowFireAt(workflow.definition, nextState, now)
      const metadata: Record<string, string> = {
        [META.status]: nextStatus,
        bb_workflow_state_json: JSON.stringify(nextState),
        bb_last_nudged_key: "",
        bb_next_fire_at: nextFireAt !== undefined ? String(nextFireAt) : "",
      }
      if (pauseKind) metadata.bb_pause_kind = pauseKind
      else metadata.bb_pause_kind = ""
      return {
        metadata,
        addTags: [statusTag(nextStatus), `state:${destinationId}`],
        removeTags: [statusTag(workflow.status), `state:${workflow.state.currentState}`],
      }
    })
    if (!updated) throw new Error(`Workflow ${id} transition failed`)
    await this.reloadSchedule()
    return toWorkflow(updated)
  }

  async reviseWorkflow(input: ReviseWorkflowInput, _sessionId: string): Promise<WorkflowRecord> {
    const doc = await this.store.readById<unknown>("workflow", input.id)
    if (!doc) throw new Error(`Workflow not found: ${input.id}`)
    if (!input.reason.trim()) throw new Error("revision reason must not be empty")
    const changes = typeof input.changes === "string"
      ? jsonParse<WorkflowRevisionChange[]>(input.changes, "revision changes")
      : input.changes
    const updated = await this.store.mutate(doc, (current) => {
      const workflow = toWorkflow(current)
      if (workflow.status === "completed" || workflow.status === "deleted" || workflow.status === "expired") {
        throw new Error(`Workflow ${input.id} is terminal (${workflow.status})`)
      }
      if (workflow.definitionRevision !== input.expected_revision) {
        throw new Error(
          `definition revision mismatch: expected ${input.expected_revision}, current ${workflow.definitionRevision}`,
        )
      }
      if (workflow.state.currentState !== input.expected_state) {
        throw new Error(
          `state mismatch: expected ${input.expected_state}, current ${workflow.state.currentState}`,
        )
      }
      if (workflow.state.transitionSeq !== input.expected_transition_seq) {
        throw new Error(
          `transition sequence mismatch: expected ${input.expected_transition_seq}, current ${workflow.state.transitionSeq}`,
        )
      }
      const nextDefinition = applyWorkflowRevision(
        workflow.definition,
        changes,
        workflow.state.currentState,
      )
      const hasReissue = changes.some((change) => change.op === "reissue_state")
      if (hasReissue && workflow.status !== "active") {
        throw new Error("reissue_state requires an active workflow (paused workflows must be resumed first)")
      }
      const nextRevision = workflow.definitionRevision + 1
      const nextState: WorkflowRunState = hasReissue
        ? {
            ...workflow.state,
            executionId: `exec-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            executionStatus: "active",
            leaseOwner: undefined,
            leaseExpiresAt: undefined,
            stateStartedAt: Date.now(),
            stateFireCount: 0,
            reissueCount: (workflow.state.reissueCount ?? 0) + 1,
          }
        : workflow.state
      const nextFireAt = nextWorkflowFireAt(nextDefinition, nextState, Date.now())
      return {
        metadata: {
          bb_definition_json: JSON.stringify(nextDefinition),
          bb_definition_revision: String(nextRevision),
          bb_workflow_state_json: JSON.stringify(nextState),
          bb_last_nudged_key: "",
          bb_next_fire_at: nextFireAt !== undefined ? String(nextFireAt) : "",
        },
        addTags: [statusTag(workflow.status)],
        removeTags: [statusTag(workflow.status)],
      }
    })
    if (!updated) throw new Error(`Workflow ${input.id} could not be revised`)
    const record = toWorkflow(updated)
    await this.store.createDocument({
      kind: "workflow_revision",
      id: `wfrev-${input.id}-${record.definitionRevision}-${Date.now()}`,
      content: {
        kind: "workflow_revision",
        workflow_id: input.id,
        revision: record.definitionRevision,
        goal: record.goal,
        definition: record.definition,
        reason: input.reason,
        changes,
        created_at: new Date().toISOString(),
      },
      status: "published",
      metadata: {
        bb_workflow_id: input.id,
        bb_definition_revision: String(record.definitionRevision),
      },
      tags: ["workflow_revision", `workflow:${input.id}`],
      path: `blackboard/workflows/${encodeURIComponent(input.id)}/revisions/${record.definitionRevision}.json`,
    })
    await this.reloadSchedule()
    return record
  }

  async deleteWorkflow(id: string, action: "pause" | "delete" = "delete"): Promise<void> {
    const doc = await this.store.readById<unknown>("workflow", id)
    if (!doc) throw new Error(`Workflow not found: ${id}`)
    const nextStatus = action === "pause" ? "paused" : "deleted"
    await this.store.mutate(doc, (current) => {
      const workflow = toWorkflow(current)
      if (workflow.status === "completed" || workflow.status === "deleted" || workflow.status === "expired") {
        throw new Error(`Workflow ${id} is already ${workflow.status}`)
      }
      return {
        metadata: { [META.status]: nextStatus, bb_next_fire_at: "" },
        addTags: [statusTag(nextStatus)],
        removeTags: [statusTag(workflow.status)],
      }
    })
    await this.reloadSchedule()
  }

  // ---------------------------------------------------------------------------
  // Scheduling, wake delivery, event subscriptions
  // ---------------------------------------------------------------------------

  private armNextTimer(dueAt: number | undefined): void {
    if (this.nextTimer) clearTimeout(this.nextTimer)
    this.nextTimer = undefined
    if (this.stopping || dueAt === undefined) return
    const delay = Math.max(0, Math.min(dueAt - Date.now(), 60_000))
    const timer = setTimeout(() => {
      void this.tick().catch(() => {
        void this.reloadSchedule().catch(() => {})
      })
    }, delay)
    timer.unref?.()
    this.nextTimer = timer
  }

  async reloadSchedule(): Promise<void> {
    if (this.stopping) return
    const now = Date.now()
    let earliest: number | undefined
    const consider = (at: number | undefined, expiresAt: number) => {
      if (at === undefined) return
      const due = Math.min(at, expiresAt)
      if (earliest === undefined || due < earliest) earliest = due
    }
    let unavailable = false
    const loops = await this.listLoops({ status: "active", ownedOnly: true }).catch(() => {
      unavailable = true
      return []
    })
    for (const loop of loops) {
      consider(loop.expiresAt, loop.expiresAt)
      if (loop.expiresAt <= now) continue
      if (loop.trigger.type === "cron" && loop.nextFireAt !== undefined) {
        consider(loop.nextFireAt, loop.expiresAt)
      } else if (
        loop.trigger.type === "dynamic" &&
        loop.awaitingUpdate &&
        loop.nextFireAt !== undefined &&
        loop.nextFireAt > now &&
        loop.lastNudgedIteration !== String(loop.iteration)
      ) {
        consider(loop.nextFireAt, loop.expiresAt)
      }
    }
    const workflows = await this.listWorkflows({ status: "active", ownedOnly: true }).catch(() => {
      unavailable = true
      return []
    })
    for (const workflow of workflows) {
      consider(workflow.expiresAt, workflow.expiresAt)
      if (workflow.expiresAt <= now) continue
      if (workflow.nextFireAt !== undefined) {
        consider(workflow.nextFireAt, workflow.expiresAt)
      }
    }
    if (unavailable) {
      // Retry loading persisted controllers after the daemon comes back.
      consider(now + 5_000, now + 60_000)
    }
    this.armNextTimer(earliest)
    await this.refreshEventSubscription()
  }

  async tick(now = Date.now()): Promise<void> {
    if (this.stopping) return
    try {
      const loops = await this.listLoops({ status: "active", ownedOnly: true })
      for (const loop of loops) {
        if (loop.expiresAt <= now) {
          await this.expireLoop(loop.id, now)
          continue
        }
        if (loop.trigger.type === "cron" && loop.nextFireAt !== undefined && loop.nextFireAt <= now) {
          await this.fireLoop(loop.id, now, "scheduler")
        } else if (
          loop.trigger.type === "dynamic" &&
          loop.awaitingUpdate &&
          loop.nextFireAt !== undefined &&
          loop.nextFireAt <= now
        ) {
          await this.nudgeDynamicLoop(loop.id, now)
        }
      }
      const workflows = await this.listWorkflows({ status: "active", ownedOnly: true })
      for (const workflow of workflows) {
        if (workflow.expiresAt <= now) {
          await this.expireWorkflow(workflow.id, now)
          continue
        }
        if (workflow.nextFireAt !== undefined && workflow.nextFireAt <= now) {
          await this.fireWorkflowSchedule(workflow.id, now)
        }
      }
    } finally {
      await this.reloadSchedule().catch(() => {})
    }
  }

  private async expireLoop(id: string, now: number): Promise<void> {
    const doc = await this.store.readById<unknown>("loop", id)
    if (!doc) return
    await this.store.mutate(doc, (current) => {
      const loop = this.parseLoopDocument(current)
      if (loop.status !== "active" || loop.expiresAt > now) return null
      return {
        metadata: { [META.status]: "expired", bb_awaiting_update: "0", bb_next_fire_at: "" },
        addTags: [statusTag("expired")],
        removeTags: [statusTag(loop.status)],
      }
    })
  }

  private async expireWorkflow(id: string, now: number): Promise<void> {
    const doc = await this.store.readById<unknown>("workflow", id)
    if (!doc) return
    await this.store.mutate(doc, (current) => {
      const workflow = toWorkflow(current)
      if (workflow.status !== "active" || workflow.expiresAt > now) return null
      return {
        metadata: { [META.status]: "expired", bb_next_fire_at: "" },
        addTags: [statusTag("expired")],
        removeTags: [statusTag(workflow.status)],
      }
    })
  }

  private async nudgeDynamicLoop(id: string, now: number): Promise<boolean> {
    const doc = await this.store.readById<unknown>("loop", id)
    if (!doc) return false
    const ready: { value: LoopRecord | null } = { value: null }
    const after = await this.store.mutate(doc, (current) => {
      ready.value = null
      const fresh = this.parseLoopDocument(current)
      if (fresh.status !== "active" || fresh.trigger.type !== "dynamic" || !fresh.awaitingUpdate) {
        return null
      }
      if (now >= fresh.expiresAt) {
        return {
          metadata: { [META.status]: "expired", bb_awaiting_update: "0", bb_next_fire_at: "" },
          addTags: [statusTag("expired")],
          removeTags: [statusTag(fresh.status)],
        }
      }
      if (fresh.lastNudgedIteration === String(fresh.iteration)) return null
      if (fresh.nextFireAt !== undefined && fresh.nextFireAt > now) return null
      const nextFireCount = fresh.fireCount + 1
      const capReached = fresh.maxFires !== undefined && nextFireCount >= fresh.maxFires
      ready.value = fresh
      const metadata: Record<string, string> = {
        bb_last_nudged_iteration: String(fresh.iteration),
        bb_fire_count: String(nextFireCount),
        bb_last_fired_at: String(now),
      }
      if (capReached) {
        metadata[META.status] = "completed"
        metadata.bb_awaiting_update = "0"
        metadata.bb_next_fire_at = ""
      }
      return {
        metadata,
        addTags: capReached ? [statusTag("completed")] : [],
        removeTags: capReached ? [statusTag(fresh.status)] : [],
      }
    })
    if (!after || !ready.value) return false
    await this.deliverWake(
      ready.value.sessionId,
      loopWakeText(ready.value),
      `Blackboard loop #${ready.value.id}`,
    )
    return true
  }

  private async fireLoop(
    id: string,
    now: number,
    origin: "scheduler" | "event",
    eventType?: string,
  ): Promise<boolean> {
    const doc = await this.store.readById<unknown>("loop", id)
    if (!doc) return false
    const fired: { value: LoopRecord | null } = { value: null }
    const after = await this.store.mutate(doc, (current) => {
      fired.value = null
      const loop = this.parseLoopDocument(current)
      if (loop.status !== "active") return null
      if (now >= loop.expiresAt) {
        return {
          metadata: { [META.status]: "expired", bb_awaiting_update: "0", bb_next_fire_at: "" },
          addTags: [statusTag("expired")],
          removeTags: [statusTag(loop.status)],
        }
      }
      if (origin === "scheduler") {
        if (loop.trigger.type !== "cron" || loop.nextFireAt === undefined || loop.nextFireAt > now) {
          return null
        }
      } else if (origin === "event") {
        if (loop.trigger.type !== "event" || loop.trigger.eventType !== eventType) return null
      }
      const nextFireCount = loop.fireCount + 1
      const finished = !loop.recurring || (loop.maxFires !== undefined && nextFireCount >= loop.maxFires)
      const metadata: Record<string, string> = {
        bb_fire_count: String(nextFireCount),
        bb_last_fired_at: String(now),
      }
      if (finished) {
        metadata[META.status] = "completed"
        metadata.bb_awaiting_update = "0"
        metadata.bb_next_fire_at = ""
      } else if (loop.trigger.type === "cron") {
        metadata.bb_next_fire_at = String(
          cronToNextFire(loop.trigger.schedule ?? "*/5 * * * *", new Date(now)).getTime(),
        )
      }
      fired.value = { ...loop, fireCount: nextFireCount, lastFiredAt: now }
      return {
        metadata,
        addTags: finished ? [statusTag("completed")] : [],
        removeTags: finished ? [statusTag(loop.status)] : [],
      }
    })
    if (!after || !fired.value) return false
    const loop = this.parseLoopDocument(after)
    await this.deliverWake(loop.sessionId, loopWakeText(loop), `Blackboard loop #${loop.id}`)
    return true
  }

  private async fireWorkflowSchedule(id: string, now: number): Promise<void> {
    const doc = await this.store.readById<unknown>("workflow", id)
    if (!doc) return
    const wake: { value: { sessionId: string; text: string } | null } = { value: null }
    const after = await this.store.mutate(doc, (current) => {
      wake.value = null
      const workflow = toWorkflow(current)
      if (workflow.status !== "active" || workflow.nextFireAt === undefined || workflow.nextFireAt > now) {
        return null
      }
      const state = workflow.state
      const stateDef = workflow.definition.states[state.currentState]
      const loop = stateDef?.loop
      if (!loop) return null
      if (now >= workflow.expiresAt) {
        return {
          metadata: { [META.status]: "expired", bb_next_fire_at: "" },
          addTags: [statusTag("expired")],
          removeTags: [statusTag(workflow.status)],
        }
      }
      const nextFireCount = workflow.fireCount + 1
      const workflowCapReached =
        workflow.maxFires !== undefined && nextFireCount >= workflow.maxFires
      const nextFires = (state.stateFireCount ?? 0) + 1
      const stateLimitHit = loop.maxFires !== undefined && nextFires >= loop.maxFires
      const pause = workflowCapReached || stateLimitHit
      const nextState: WorkflowRunState = { ...state, stateFireCount: nextFires }
      const nextFireAt = pause
        ? undefined
        : cronToNextFire(parseInterval(loop.schedule).cron, new Date(now)).getTime()
      wake.value = {
        sessionId: workflow.sessionId,
        text: `${workflowWakeMessage(workflow, workflow.definition, nextState, workflow.definitionRevision)}\nScheduled wake (state fire ${nextFires}).`,
      }
      return {
        metadata: {
          [META.status]: pause ? "paused" : workflow.status,
          bb_fire_count: String(nextFireCount),
          bb_last_fired_at: String(now),
          bb_workflow_state_json: JSON.stringify(nextState),
          bb_next_fire_at: nextFireAt !== undefined ? String(nextFireAt) : "",
          bb_last_nudged_key: "",
          ...(pause ? { bb_pause_kind: "controller_limit" } : {}),
        },
        addTags: pause ? [statusTag("paused")] : [],
        removeTags: pause ? [statusTag(workflow.status)] : [],
      }
    })
    if (after && wake.value) {
      const value = wake.value
      await this.deliverWake(value.sessionId, value.text, `Blackboard workflow #${id}`)
    }
  }

  async handleIdle(event: { sessionID: string; background: readonly unknown[] }): Promise<void> {
    if (this.stopping || event.background.length > 0) return
    const sessionId = String(event.sessionID)
    const now = Date.now()
    const loops = await this.listLoops({ status: "active", session_id: sessionId, ownedOnly: true })
    for (const loop of loops) {
      if (loop.trigger.type !== "dynamic" || !loop.awaitingUpdate) continue
      if (loop.expiresAt <= now) {
        await this.expireLoop(loop.id, now)
        continue
      }
      if (loop.nextFireAt !== undefined && loop.nextFireAt > now) continue
      const iterationKey = String(loop.iteration)
      if (loop.lastNudgedIteration === iterationKey) continue
      await this.nudgeDynamicLoop(loop.id, now)
    }
    const workflows = await this.listWorkflows({
      status: "active",
      session_id: sessionId,
      ownedOnly: true,
    })
    for (const workflow of workflows) {
      if (workflow.expiresAt <= now) {
        await this.expireWorkflow(workflow.id, now)
        continue
      }
      if (workflow.definition.states[workflow.state.currentState]?.terminal) continue
      if (workflow.definition.states[workflow.state.currentState]?.loop) continue
      const key = `${workflow.state.currentState}:${workflow.state.transitionSeq}:${workflow.definitionRevision}:${workflow.state.executionId}`
      if (workflow.lastNudgedKey === key) continue
      const doc = await this.store.readById<unknown>("workflow", workflow.id)
      if (!doc) continue
      const ready: { value: { sessionId: string; text: string } | null } = { value: null }
      const after = await this.store.mutate(doc, (current) => {
        ready.value = null
        const fresh = toWorkflow(current)
        if (fresh.status !== "active") return null
        if (now >= fresh.expiresAt) {
          return {
            metadata: { [META.status]: "expired", bb_next_fire_at: "" },
            addTags: [statusTag("expired")],
            removeTags: [statusTag(fresh.status)],
          }
        }
        const freshKey = `${fresh.state.currentState}:${fresh.state.transitionSeq}:${fresh.definitionRevision}:${fresh.state.executionId}`
        if (
          fresh.definition.states[fresh.state.currentState]?.terminal ||
          fresh.definition.states[fresh.state.currentState]?.loop ||
          fresh.lastNudgedKey === freshKey
        ) {
          return null
        }
        const nextFireCount = fresh.fireCount + 1
        const capReached =
          fresh.maxFires !== undefined && nextFireCount >= fresh.maxFires
        ready.value = {
          sessionId: fresh.sessionId,
          text: workflowWakeMessage(fresh, fresh.definition, fresh.state, fresh.definitionRevision),
        }
        const metadata: Record<string, string> = {
          bb_last_nudged_key: freshKey,
          bb_fire_count: String(nextFireCount),
          bb_last_fired_at: String(now),
        }
        if (capReached) {
          metadata[META.status] = "paused"
          metadata.bb_pause_kind = "controller_limit"
          metadata.bb_next_fire_at = ""
        }
        return {
          metadata,
          addTags: capReached ? [statusTag("paused")] : [],
          removeTags: capReached ? [statusTag(fresh.status)] : [],
        }
      })
      if (after && ready.value) {
        await this.deliverWake(ready.value.sessionId, ready.value.text, `Blackboard workflow #${workflow.id}`)
      }
    }
  }

  private async refreshEventSubscription(): Promise<void> {
    if (this.stopping) return
    const loops = await this.listLoops({ status: "active", ownedOnly: true }).catch(() => [])
    const eventTypes = [...new Set(loops
      .filter((loop) => loop.trigger.type === "event" && loop.trigger.eventType)
      .map((loop) => loop.trigger.eventType!))]
    const types = [...new Set([...eventTypes, "session.deleted"])]
    const signature = types.sort().join(",")
    if (signature === this.eventSignature) return
    this.eventSignature = signature
    this.eventAbort?.abort()
    this.eventAbort = undefined
    if (types.length === 0) return
    const controller = new AbortController()
    this.eventAbort = controller
    const subscribe = this.ctx.event?.subscribe
    if (typeof subscribe !== "function") return
    void (async () => {
      try {
        for await (const event of subscribe({ types: types as never[], signal: controller.signal })) {
          if (controller.signal.aborted) break
          const type = String((event as { type?: string }).type ?? "")
          if (type === "session.deleted") {
            const raw = event as Record<string, any>
            const sessionID =
              raw.data?.sessionID ?? raw.sessionID ?? raw.properties?.sessionID ?? raw.data?.info?.id ?? ""
            if (typeof sessionID === "string" && sessionID) {
              await this.pauseSessionControllers(sessionID, "session_deleted")
            }
            continue
          }
          for (const loop of await this.listLoops({ status: "active", ownedOnly: true }).catch(() => [])) {
            if (loop.trigger.type === "event" && loop.trigger.eventType === type) {
              await this.fireLoop(loop.id, Date.now(), "event", type)
            }
          }
        }
      } catch (error) {
        if ((error as Error)?.name !== "AbortError" && !controller.signal.aborted) {
          // Event streams are best-effort; timers and tool calls still operate.
        }
      }
    })()
  }

  // Convenience views for tools -------------------------------------------------

  workflowView(record: WorkflowRecord): string {
    const stateDef = record.definition.states[record.state.currentState]
    const outcomes = workflowStateAvailableOutcomes(record.definition, record.state)
    const lines = [
      `Workflow #${record.id} [${record.status}]`,
      `Goal: ${record.goal}`,
      `State: ${record.state.currentState} (revision ${record.definitionRevision}, transition ${record.state.transitionSeq})`,
      `Instructions: ${stateDef?.prompt ?? ""}`,
    ]
    if (stateDef?.task) {
      lines.push(`Task: ${stateDef.task.subject}${stateDef.task.description ? ` — ${stateDef.task.description}` : ""}`)
    }
    if (record.state.lastTransition) {
      const last = record.state.lastTransition
      lines.push(
        `Last transition: ${last.from} --${last.outcome}--> ${last.to}${last.evidence ? ` (${last.evidence})` : ""}`,
      )
    }
    lines.push(
      record.state.leaseOwner
        ? `Lease: ${record.state.leaseOwner} until ${new Date(record.state.leaseExpiresAt ?? 0).toISOString()}`
        : "Execution is unowned; call bb_workflow_claim",
      `Allowed outcomes: ${outcomes.length > 0 ? outcomes.join(", ") : "none"}`,
    )
    return lines.join("\n")
  }

  loopView(record: LoopRecord): string {
    const trigger = record.trigger.type === "cron"
      ? `cron:${record.trigger.schedule ?? ""}`
      : record.trigger.type === "event"
        ? `event:${record.trigger.eventType ?? ""}`
        : "dynamic"
    return [
      `Loop #${record.id} [${record.status}]`,
      `Trigger: ${trigger}`,
      `Prompt: ${record.prompt}`,
      `Iteration: ${record.iteration} | Fires: ${record.fireCount}${record.maxFires !== undefined ? `/${record.maxFires}` : ""}`,
      record.state ? `State: ${record.state}` : "",
      record.metrics ? `Metrics: ${record.metrics}` : "",
      record.nextFireAt !== undefined ? `Next fire: ${new Date(record.nextFireAt).toISOString()}` : "",
      `Expires: ${new Date(record.expiresAt).toISOString()}`,
    ].filter(Boolean).join("\n")
  }
}
