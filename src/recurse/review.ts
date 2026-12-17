/**
 * Steering guidance and review reminders adapted from trvon/pi-recurse v0.1.7 (MIT License).
 * Copyright (c) 2026 trevon. See THIRD_PARTY_NOTICES.md.
 */
import type { Verdict } from "./advisor.js"
import type { RecurseExposure } from "./config.js"

export const REVIEW_AFTER_CALLS = 3
const CHANGES_FILES = new Set(["edit", "write", "apply_patch", "patch"])
const NOT_WORK = new Set([
  "codemode",
  "execute",
  "bb_rlm_load",
  "bb_rlm_peek",
  "bb_rlm_handles",
  "bb_rlm_advise",
  "bb_rlm_wait",
  "bb_rlm_jobs",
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
])

export function toolBaseName(tool: string): string {
  const parts = tool.split(/[.:/]/)
  return parts[parts.length - 1] ?? tool
}

export type Reminder = "missing" | "rejected"

export class ReviewTracker {
  private calls = 0
  private changed = false
  private verdict: Verdict | undefined
  private failed = false
  private reminded = false

  record(tool: string, isError: boolean, output: unknown): void {
    const name = toolBaseName(tool)
    if (name === "bb_rlm_advise") {
      this.failed = isError
      this.reminded = false
      if (!isError) {
        const verdict = (output as { verdict?: Verdict } | undefined)?.verdict
        this.verdict = verdict ?? "unclear"
      }
      return
    }
    if (NOT_WORK.has(name)) return
    this.calls++
    if (CHANGES_FILES.has(name) && !isError) {
      this.changed = true
      if (this.verdict === "approve") {
        this.verdict = undefined
        this.reminded = false
      }
    }
  }

  unapproved(): string | undefined {
    if (this.verdict === "approve" || !this.substantial()) return undefined
    if (this.failed) return "the review failed"
    if (this.verdict === undefined) return "no review was made"
    return this.verdict === "revise" ? "the advisor asked for changes" : "the advisor gave no clear verdict"
  }

  private substantial(): boolean {
    return this.verdict !== undefined || this.failed || this.changed || this.calls >= REVIEW_AFTER_CALLS
  }

  next(): Reminder | undefined {
    if (this.verdict === "approve" || this.failed || !this.substantial() || this.reminded) {
      return undefined
    }
    this.reminded = true
    return this.verdict === undefined ? "missing" : "rejected"
  }
}

function toolRef(exposure: RecurseExposure, name: string): string {
  if (exposure === "direct") return name
  if (exposure === "codemode") return `tools.${name}`
  return `${name} (direct) or tools.${name} (Code Mode)`
}

export function reminderText(kind: Reminder, exposure: RecurseExposure): string {
  const call =
    exposure === "direct"
      ? "Call bb_rlm_advise({ task, work, evidence })"
      : exposure === "codemode"
        ? "In a codemode script, call tools.bb_rlm_advise({ task, work, evidence })"
        : "Call bb_rlm_advise({ task, work, evidence }) directly, or tools.bb_rlm_advise({ task, work, evidence }) in Code Mode"
  const body =
    kind === "missing"
      ? `Your work has not been reviewed. Do not answer the user yet. ${call}: task is the user's request, work is your full answer or the changes you made, evidence is the source text it rests on. If the verdict is not "approve", fix each reported problem (or add missing evidence) and call it again until approved.`
      : `The advisor did not approve your work. Do not answer the user yet. Fix every problem it reported using your tools (or gather the missing evidence), then call bb_rlm_advise again. Keep revising until the verdict is "approve".`
  return `[yams-blackboard] ${body} Only give the user your complete final answer once approved. Do not mention this reminder.`
}

export function steeringGuideline(exposure: RecurseExposure): string {
  if (exposure === "both") {
    return (
      "For one known file, a small candidate set or a quick grep, use read or grep directly. For large input, " +
      "use bb_rlm_load directly or tools.bb_rlm_load in Code Mode to hold text by handle, and bb_rlm_peek / tools.bb_rlm_peek to select relevant slices. " +
      "Prefer one combined bb_llm_query (or tools.bb_llm_query) when selected text fits the prompt budget; use bb_llm_query_batched only for genuinely independent shards or oversized input, " +
      "not automatically per file. Reserve bb_rlm_query for a branch needing its own multi-step search loop. " +
      "Worker calls can be slow: start background jobs and collect them with bb_rlm_wait (or tools.bb_rlm_wait) before relying on them; never finish with jobs uncollected. " +
      "Check truncated/empty/error fields before using answers. Return only aggregated findings with file paths."
    )
  }
  const t = exposure === "direct" ? "" : "tools."
  const via =
    exposure === "direct"
      ? "use "
      : "write a codemode script that uses "
  return (
    "For one known file, a small candidate set or a quick grep, use read or grep directly. For large input, " +
    `${via}${t}bb_rlm_load to hold text by handle and ${t}bb_rlm_peek to select relevant slices. Prefer one combined ${t}bb_llm_query ` +
    `when the selected text fits the prompt budget; use ${t}bb_llm_query_batched only for genuinely independent shards or oversized input, ` +
    `not automatically per file. Reserve ${t}bb_rlm_query for a branch needing its own multi-step search loop. ` +
    `Worker calls can be slow: when there is other work to do, start them with background: true, ` +
    `continue (read files, search, plan), and collect them with ${t}bb_rlm_wait before relying on them; never finish with jobs uncollected. ` +
    "Check truncated/empty/error fields before using answers. Return only aggregated findings with file paths."
  )
}

export function advisorGuideline(exposure: RecurseExposure): string {
  return (
    `Before giving a final answer to a task that took several steps, have a stronger model check it: ${toolRef(exposure, "bb_rlm_advise")}({ task, work, evidence }) ` +
    "with the source text your conclusions rest on as evidence. Fix what it reports. Only the verdict \"approve\" means the work passed. " +
    "Send finished work, and skip it for simple questions."
  )
}
