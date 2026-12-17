/**
 * Workflow definition validation and typed revision helpers adapted from
 * trvon/pi-loop v0.8.7 (MIT License). See THIRD_PARTY_NOTICES.md.
 */
import { isValidCronExpression, parseInterval } from "./cron.js"

export interface WorkflowTask {
  subject: string
  description?: string
}

export interface WorkflowStateLoop {
  schedule: string
  maxFires?: number
  startImmediately?: boolean
}

export interface WorkflowStateDefinition {
  prompt: string
  task?: WorkflowTask
  on?: Record<string, string>
  terminal?: "completed" | "paused"
  maxAttempts?: number
  loop?: WorkflowStateLoop
}

export interface WorkflowDefinition {
  version: 1
  initialState: string
  states: Record<string, WorkflowStateDefinition>
}

export interface WorkflowLastTransition {
  from: string
  to: string
  outcome: string
  evidence?: string
  at: number
}

export interface WorkflowRunState {
  currentState: string
  transitionSeq: number
  executionId: string
  executionStatus: "active" | "completed" | "paused"
  leaseOwner?: string
  leaseExpiresAt?: number
  attempts: Record<string, number>
  lastTransition?: WorkflowLastTransition
  stateStartedAt: number
  stateFireCount?: number
  reissueCount?: number
}

export type WorkflowRevisionChange =
  | { op: "add_state"; stateId: string; state: WorkflowStateDefinition }
  | {
      op: "revise_state"
      stateId: string
      prompt?: string
      task?: WorkflowTask
      on?: Record<string, string>
      maxAttempts?: number
      loop?: WorkflowStateLoop
    }
  | { op: "redirect_transition"; from: string; outcome: string; expectedTo: string; to: string }
  | { op: "reissue_state"; stateId: string; prompt?: string; task?: WorkflowTask }

export const MAX_WORKFLOW_DEFINITION_BYTES = 65_536
export const MAX_WORKFLOW_EVIDENCE_CHARS = 16_384

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function validStateId(id: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id)
}

function validateLoopSpec(loop: unknown): string | null {
  if (!isObject(loop)) return "loop must be an object"
  if (typeof loop.schedule !== "string" || !loop.schedule.trim()) {
    return "loop.schedule must be a cron or interval string"
  }
  try {
    parseInterval(loop.schedule)
  } catch (error) {
    return (error as Error).message
  }
  if (loop.maxFires !== undefined && (!Number.isInteger(loop.maxFires) || (loop.maxFires as number) < 1)) {
    return "loop.maxFires must be a positive integer"
  }
  if (loop.startImmediately !== undefined && typeof loop.startImmediately !== "boolean") {
    return "loop.startImmediately must be a boolean"
  }
  return null
}

export function validateWorkflowDefinition(input: unknown): string | null {
  if (!isObject(input)) return "Workflow definition must be a JSON object"
  if (input.version !== 1) return "Workflow definition version must be 1"
  if (typeof input.initialState !== "string" || !validStateId(input.initialState)) {
    return "initialState must be a valid state identifier"
  }
  if (!isObject(input.states) || Object.keys(input.states).length === 0) {
    return "states must be a non-empty object"
  }
  if (Buffer.byteLength(JSON.stringify(input), "utf8") > MAX_WORKFLOW_DEFINITION_BYTES) {
    return `Workflow definition exceeds ${MAX_WORKFLOW_DEFINITION_BYTES} bytes`
  }
  const states = input.states as Record<string, unknown>
  const ids = new Set(Object.keys(states))
  const initial = states[input.initialState]
  if (!isObject(initial)) return `initial state "${input.initialState}" is missing`
  if (initial.terminal !== undefined) return "initial state must not be terminal"

  for (const [stateId, raw] of Object.entries(states)) {
    if (!validStateId(stateId)) return `invalid state identifier "${stateId}"`
    if (!isObject(raw)) return `state "${stateId}" must be an object`
    if (typeof raw.prompt !== "string" || !raw.prompt.trim()) {
      return `state "${stateId}" requires a non-empty prompt`
    }
    if (raw.task !== undefined) {
      if (!isObject(raw.task) || typeof raw.task.subject !== "string" || !raw.task.subject.trim()) {
        return `state "${stateId}" task.subject must be a non-empty string`
      }
      if (raw.task.description !== undefined && typeof raw.task.description !== "string") {
        return `state "${stateId}" task.description must be a string`
      }
    }
    const terminal = raw.terminal
    if (terminal !== undefined && terminal !== "completed" && terminal !== "paused") {
      return `state "${stateId}" terminal must be "completed" or "paused"`
    }
    if (raw.on !== undefined && !isObject(raw.on)) return `state "${stateId}" on must be an object`
    const on = (raw.on ?? {}) as Record<string, unknown>
    if (terminal !== undefined && Object.keys(on).length > 0) {
      return `terminal state "${stateId}" must not declare outcomes`
    }
    if (terminal === undefined && Object.keys(on).length === 0) {
      return `non-terminal state "${stateId}" requires at least one outcome`
    }
    for (const [outcome, destination] of Object.entries(on)) {
      if (!outcome.trim()) return `state "${stateId}" has an empty outcome name`
      if (typeof destination !== "string" || !ids.has(destination)) {
        return `state "${stateId}" outcome "${outcome}" targets missing state "${String(destination)}"`
      }
      if (destination === stateId && raw.maxAttempts === undefined) {
        return `self-loop state "${stateId}" requires maxAttempts`
      }
    }
    if (
      raw.maxAttempts !== undefined &&
      (!Number.isInteger(raw.maxAttempts) || (raw.maxAttempts as number) < 1)
    ) {
      return `state "${stateId}" maxAttempts must be a positive integer`
    }
    if (raw.loop !== undefined) {
      const error = validateLoopSpec(raw.loop)
      if (error) return `state "${stateId}" ${error}`
    }
  }
  return null
}

export function workflowStateAvailableOutcomes(
  definition: WorkflowDefinition,
  state: WorkflowRunState,
): string[] {
  const current = definition.states[state.currentState]
  if (!current?.on || current.terminal) return []
  return Object.entries(current.on)
    .filter(([, destination]) => {
      const target = definition.states[destination]
      if (!target?.maxAttempts) return true
      return (state.attempts[destination] ?? 0) < target.maxAttempts
    })
    .map(([outcome]) => outcome)
}

export function nextStateSchedule(
  definition: WorkflowDefinition,
  state: WorkflowRunState,
): { schedule: string; maxFires?: number; startImmediately?: boolean } | undefined {
  return definition.states[state.currentState]?.loop
}

export function applyWorkflowRevision(
  definition: WorkflowDefinition,
  changes: WorkflowRevisionChange[],
  currentState: string,
): WorkflowDefinition {
  if (!Array.isArray(changes) || changes.length === 0) {
    throw new Error("changes must be a non-empty array")
  }
  const next = structuredClone(definition)
  for (const change of changes) {
    if (!isObject(change) || typeof change.op !== "string") {
      throw new Error("each revision change requires an op")
    }
    switch (change.op) {
      case "add_state": {
        if (!validStateId(change.stateId)) throw new Error(`invalid state identifier "${change.stateId}"`)
        if (next.states[change.stateId]) throw new Error(`state "${change.stateId}" already exists`)
        next.states[change.stateId] = structuredClone(change.state)
        break
      }
      case "revise_state": {
        if (change.stateId === currentState) {
          throw new Error("current state is immutable; use reissue_state for active instructions")
        }
        const state = next.states[change.stateId]
        if (!state) throw new Error(`state "${change.stateId}" does not exist`)
        if (change.prompt !== undefined) state.prompt = change.prompt
        if (change.task !== undefined) state.task = structuredClone(change.task)
        if (change.on !== undefined) state.on = { ...change.on }
        if (change.maxAttempts !== undefined) state.maxAttempts = change.maxAttempts
        if (change.loop !== undefined) state.loop = { ...change.loop }
        break
      }
      case "redirect_transition": {
        const state = next.states[change.from]
        if (!state?.on) throw new Error(`state "${change.from}" has no outgoing transitions`)
        if (state.on[change.outcome] === undefined) {
          throw new Error(`state "${change.from}" has no outcome "${change.outcome}"`)
        }
        if (state.on[change.outcome] !== change.expectedTo) {
          throw new Error(
            `outcome "${change.outcome}" currently targets "${state.on[change.outcome]}", expected "${change.expectedTo}"`,
          )
        }
        state.on[change.outcome] = change.to
        break
      }
      case "reissue_state": {
        if (change.stateId !== currentState) {
          throw new Error("reissue_state may only replace the current state")
        }
        const state = next.states[change.stateId]
        if (!state) throw new Error(`state "${change.stateId}" does not exist`)
        if (state.terminal) throw new Error("terminal state cannot be reissued")
        if (change.prompt !== undefined) state.prompt = change.prompt
        if (change.task !== undefined) state.task = structuredClone(change.task)
        break
      }
      default:
        throw new Error(`unsupported revision op "${String((change as { op?: unknown }).op)}"`)
    }
  }
  const validationError = validateWorkflowDefinition(next)
  if (validationError) throw new Error(validationError)
  return next
}

export function workflowWakeMessage(
  workflow: { id: string; goal: string },
  definition: WorkflowDefinition,
  state: WorkflowRunState,
  revision: number,
): string {
  const current = definition.states[state.currentState]
  const outcomes = workflowStateAvailableOutcomes(definition, state)
  const lines = [
    `[Blackboard workflow #${workflow.id}]`,
    `Goal: ${workflow.goal}`,
    `State: ${state.currentState} (definition revision ${revision}, transition ${state.transitionSeq})`,
    `Instructions: ${current?.prompt ?? ""}`,
  ]
  if (current?.task) {
    lines.push(`Task: ${current.task.subject}${current.task.description ? ` — ${current.task.description}` : ""}`)
  }
  if (state.lastTransition) {
    lines.push(
      `Last transition: ${state.lastTransition.from} --${state.lastTransition.outcome}--> ${state.lastTransition.to}${state.lastTransition.evidence ? ` (${state.lastTransition.evidence})` : ""}`,
    )
  }
  lines.push(
    state.leaseOwner
      ? `Lease: ${state.leaseOwner} until ${new Date(state.leaseExpiresAt ?? 0).toISOString()}`
      : "Execution is unowned. Call bb_workflow_claim before transitioning.",
    `Allowed outcomes: ${outcomes.length > 0 ? outcomes.join(", ") : "none"}`,
    "Use bb_workflow_claim, bb_workflow_transition, or bb_workflow_revise to continue.",
  )
  return lines.join("\n")
}

export { isValidCronExpression, parseInterval }
