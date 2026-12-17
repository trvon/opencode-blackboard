/**
 * Worker model adapter adapted from trvon/pi-recurse v0.1.7 (MIT License).
 * Copyright (c) 2026 trevon. See THIRD_PARTY_NOTICES.md.
 */
import type { Plugin } from "@opencode/plugin"

import { type ModelSpec, type RecurseConfig, modelLabel, parseModelSpecString } from "./config.js"
import { Limiter } from "./limiter.js"

export interface GenerateTextRequest {
  prompt: string
  model?: ModelSpec
}

export interface GenerateTextResult {
  text: string
  stopReason?: string
  truncated?: boolean
  empty?: boolean
  inputTokens?: number
  outputTokens?: number
}

export interface WorkerRuntime {
  generateText(
    input: GenerateTextRequest,
    options?: { signal?: AbortSignal },
  ): Promise<GenerateTextResult>
}

/** Adapts OpenCode's stateless text generation API to the RLM worker interface. */
export function openCodeWorkerRuntime(ctx: Plugin.Context): WorkerRuntime {
  return {
    async generateText(input, options) {
      const generate = ctx.experimental?.generate?.text ?? ctx.generate?.text
      if (typeof generate !== "function") {
        throw new Error("OpenCode experimental.generate.text is unavailable")
      }
      const model = input.model
        ? {
            providerID: input.model.providerID,
            id: input.model.id,
            ...(input.model.variant ? { variant: input.model.variant } : {}),
          }
        : undefined
      const result = await generate(
        {
          prompt: input.prompt,
          ...(model ? { model } : {}),
        },
        options?.signal ? { signal: options.signal } : undefined,
      )
      return { text: result.text }
    },
  }
}

export interface QueryInput {
  prompt: string
  context?: string
  system?: string
  model?: ModelSpec | string
  maxTokens?: number
}

export interface QueryResult {
  text: string
  model: string
  inputTokens?: number
  outputTokens?: number
  stopReason: string
  truncated: boolean
  empty: boolean
  durationMs: number
}

export interface WorkerRole {
  tool: string
  budgetKey: string
  promptLimitKey: string
  label: string
}

export class Worker {
  private readonly callsByScope = new Map<string, number>()
  private readonly limiter: Limiter
  private readonly childLimiters = new Map<number, Limiter>()

  constructor(
    private readonly config: RecurseConfig,
    private readonly runtime: WorkerRuntime,
    private readonly role: WorkerRole = {
      tool: "llm_query",
      budgetKey: "maxCalls",
      promptLimitKey: "maxPromptChars",
      label: "worker",
    },
  ) {
    this.limiter = new Limiter(config.concurrency)
  }

  /** Limit active children per depth, not globally, so a parent can await a descendant. */
  runChild<T>(depth: number, task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    let limiter = this.childLimiters.get(depth)
    if (!limiter) {
      limiter = new Limiter(this.config.childConcurrency)
      this.childLimiters.set(depth, limiter)
    }
    return limiter.run(task, signal)
  }

  callsUsedFor(scope = "default"): number {
    return this.callsByScope.get(scope) ?? 0
  }

  get callsUsed(): number {
    return this.callsUsedFor()
  }

  callsLeftFor(scope = "default"): number | undefined {
    return this.config.maxCalls === undefined
      ? undefined
      : Math.max(0, this.config.maxCalls - this.callsUsedFor(scope))
  }

  get callsLeft(): number | undefined {
    return this.callsLeftFor()
  }

  clearBudget(scope: string): void {
    this.callsByScope.delete(scope)
  }

  resetBudgets(): void {
    this.callsByScope.clear()
  }

  resolveModel(
    override?: ModelSpec | string,
    configured: ModelSpec | undefined = this.config.worker,
  ): { model: ModelSpec | undefined; name: string } {
    if (override !== undefined) {
      const parsed =
        typeof override === "string" ? parseModelSpecString(override) : override
      if (!parsed) {
        throw new Error(`model "${String(override)}" must look like "provider/model"`)
      }
      return { model: parsed, name: modelLabel(parsed) }
    }
    return { model: configured, name: modelLabel(configured) }
  }

  buildPrompt(input: QueryInput): string {
    const body =
      input.context === undefined
        ? input.prompt
        : `<context>\n${input.context}\n</context>\n\n${input.prompt}`
    const system =
      input.system !== undefined ? input.system : this.config.workerSystemPrompt
    const prompt = system ? `${system}\n\n${body}` : body
    if (prompt.length > this.config.maxPromptChars) {
      const hint =
        this.role.tool === "bb_rlm_advise"
          ? `Reduce work/evidence or raise ${this.role.promptLimitKey} in plugin options.`
          : "Split the context into smaller pieces (bb_rlm_peek ranges or files)."
      throw new Error(
        `${this.role.tool} prompt is ${prompt.length} chars; the limit is ${this.config.maxPromptChars}. ${hint}`,
      )
    }
    return prompt
  }

  async query(
    input: QueryInput,
    signal?: AbortSignal,
    budgetScope = "default",
  ): Promise<QueryResult> {
    const started = performance.now()
    signal?.throwIfAborted()
    const { model, name } = this.resolveModel(input.model)
    const prompt = this.buildPrompt(input)
    const result = await this.limiter.run(async () => {
      const used = this.callsUsedFor(budgetScope)
      if (this.config.maxCalls !== undefined && used >= this.config.maxCalls) {
        throw new Error(
          `${this.role.tool} budget of ${this.config.maxCalls} calls is used up (${this.role.budgetKey})`,
        )
      }
      signal?.throwIfAborted()
      this.callsByScope.set(budgetScope, used + 1)
      return this.runtime.generateText(
        { prompt, ...(model ? { model } : {}) },
        signal ? { signal } : undefined,
      )
    }, signal)
    const text = typeof result.text === "string" ? result.text : ""
    const stopReason = result.stopReason ?? "stop"
    if (stopReason === "error" || stopReason === "aborted") {
      throw new Error(`${this.role.label} ${name} failed: ${stopReason}`)
    }
    const truncated = result.truncated ?? stopReason === "length"
    const empty = result.empty ?? text.trim().length === 0
    return {
      text,
      model: name,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      stopReason,
      truncated,
      empty,
      durationMs: Math.round(performance.now() - started),
    }
  }
}
