import { z } from "zod"

import { type ModelSpec, parseModelSpec } from "../recurse/config.js"
import type { HandleStore } from "../recurse/handles.js"
import { lineSlice } from "../recurse/handles.js"
import { errorText, type Json } from "../recurse/jobs.js"
import type { RecurseRuntime } from "../recurse/runtime.js"
import type { QueryInput, QueryResult } from "../recurse/worker.js"
import type { BlackboardToolEditor } from "../tool_runtime.js"

const HandleRef = z.union([
  z.string(),
  z.object({ handle: z.string() }).passthrough(),
])

const Range = {
  start: z.number().int().nonnegative(),
  end: z.number().int().nonnegative(),
}

const LinesSchema = z.object({
  start: z.number().int().positive().describe("1-based starting line"),
  count: z.number().int().positive().describe("Number of lines"),
})

const ContextRef = {
  handle: HandleRef.optional().describe("Handle from bb_rlm_load; defaults to most recently loaded"),
  file: z.string().optional().describe("Only this loaded file (exact path or path suffix)"),
  lines: LinesSchema.optional().describe("Only this 1-based line range"),
  chars: z.object(Range).optional().describe("Only this character range"),
}

const ModelObjectSchema = z
  .object({
    providerID: z.string().min(1),
    id: z.string().min(1).optional(),
    modelID: z.string().min(1).optional(),
    variant: z.string().min(1).optional(),
  })
  .refine((value) => Boolean(value.id || value.modelID), {
    message: "model object requires id or modelID",
  })

const ModelInputSchema = z.union([z.string(), ModelObjectSchema])

const QueryParams = z.object({
  prompt: z.string().min(1).describe("Question or instruction for the worker model"),
  ...ContextRef,
  text: z.string().optional().describe("Literal context text instead of a handle"),
  system: z.string().optional().describe("Optional system prompt override"),
  model: ModelInputSchema.optional().describe(
    'Worker model override, "provider/model#variant" or a Model.Ref',
  ),
  background: z
    .boolean()
    .optional()
    .describe("Start in the background and return { job } immediately; collect with bb_rlm_wait"),
})

const JobStarted = z.object({
  job: z.string(),
  status: z.literal("running"),
  model: z.string(),
})

const QueryFields = {
  text: z.string(),
  model: z.string(),
  input_tokens: z.number().optional(),
  output_tokens: z.number().optional(),
  stop_reason: z.string(),
  truncated: z.boolean(),
  empty: z.boolean(),
  duration_ms: z.number(),
  error: z.string().optional(),
}
const QueryOutput = z.object(QueryFields)
const BatchItemOutput = z.union([QueryOutput, z.object({ error: z.string() })])

const HandleSummaryOutput = z.object({
  handle: z.string(),
  label: z.string(),
  chars: z.number(),
  bytes: z.number(),
  lines: z.number(),
  files: z.number(),
})

const FileOutput = z.object({
  path: z.string(),
  lines: z.number(),
  chars: z.number(),
})

const PeekOutput = z.union([
  z.object({ files: z.array(z.string()) }),
  z.object({ files: z.array(FileOutput) }),
  z.object({
    files: z.array(FileOutput),
    total_files: z.number(),
    chars: z.number(),
    hint: z.string(),
  }),
  z.object({ text: z.string(), chars: z.number() }),
  z.object({
    matches: z.array(
      z.object({
        file: z.string().optional(),
        line: z.number(),
        text: z.string(),
        before: z.array(z.string()),
        after: z.array(z.string()),
      }),
    ),
  }),
])

const JobViewOutput = z.object({
  job: z.string(),
  kind: z.string(),
  label: z.string(),
  status: z.string(),
  elapsed_ms: z.number(),
  result: z.unknown().optional(),
  error: z.string().optional(),
})

const TextRef = z.object({
  ...ContextRef,
  text: z.string().optional().describe("Literal source text"),
})

const AdviseInput = z.object({
  task: z.string().min(1).describe("Original task and requirements"),
  work: z.string().min(1).describe("Complete answer, plan, or code to review"),
  evidence: z
    .array(TextRef)
    .max(64)
    .optional()
    .describe("Source material to check work against; literal text or handle slices"),
  focus: z.string().optional().describe("What you are least sure about"),
})

const handleId = (ref: unknown): string | undefined => {
  if (typeof ref === "string") return ref
  if (ref && typeof ref === "object" && typeof (ref as { handle?: unknown }).handle === "string") {
    return (ref as { handle: string }).handle
  }
  return undefined
}

function exclusiveSelectors(value: Record<string, unknown>, keys: string[]): void {
  if (keys.filter((key) => value[key] !== undefined && value[key] !== false).length > 1) {
    throw new Error(`give only one of: ${keys.join(", ")}`)
  }
}

function validateContext(value: {
  text?: string
  handle?: unknown
  file?: string
  lines?: unknown
  chars?: unknown
}): void {
  exclusiveSelectors(value, ["text", "lines", "chars"])
  exclusiveSelectors(value, ["text", "file"])
  if (value.text !== undefined && value.handle !== undefined) {
    throw new Error("text cannot be combined with handle")
  }
}

function selectText(
  store: HandleStore,
  value: {
    text?: string
    handle?: unknown
    file?: string
    lines?: { start: number; count: number }
    chars?: { start: number; end: number }
  },
): { label: string; text: string } {
  validateContext(value)
  if (value.text !== undefined) return { label: "text", text: value.text }
  const id = store.resolve(handleId(value.handle))
  const handle = store.get(id)
  const source = value.file ? store.fileText(id, value.file) : { path: handle.label, text: handle.text }
  if (value.lines) {
    return {
      label: `${source.path} lines ${value.lines.start}-${value.lines.start + value.lines.count - 1}`,
      text: lineSlice(source.text, value.lines.start, value.lines.count),
    }
  }
  if (value.chars) {
    return {
      label: `${source.path} chars ${value.chars.start}-${value.chars.end}`,
      text: source.text.slice(value.chars.start, value.chars.end),
    }
  }
  return { label: source.path, text: source.text }
}

function selects(value: {
  text?: string
  handle?: unknown
  file?: string
  lines?: unknown
  chars?: unknown
}): boolean {
  return Boolean(
    value.text !== undefined ||
      value.handle !== undefined ||
      value.file !== undefined ||
      value.lines !== undefined ||
      value.chars !== undefined,
  )
}

type QueryValue = z.infer<typeof QueryOutput>
type BatchItemValue = z.infer<typeof BatchItemOutput>

type ToolModelInput =
  | string
  | {
      providerID: string
      id?: string
      modelID?: string
      variant?: string
    }
  | undefined

function normalizeToolModel(value: ToolModelInput): ModelSpec | undefined {
  if (value === undefined) return undefined
  if (typeof value === "string") {
    const parsed = parseModelSpec(value, "model")
    if (!parsed) throw new Error(`model "${value}" must look like "provider/model"`)
    return parsed
  }
  return parseModelSpec(value, "model")
}

function toInput(store: HandleStore, params: z.infer<typeof QueryParams>): QueryInput {
  return {
    prompt: params.prompt,
    context: selects(params) ? selectText(store, params).text : undefined,
    system: params.system,
    model: normalizeToolModel(params.model),
  }
}

function queryResult(result: QueryResult): QueryValue {
  const value: QueryValue = {
    text: result.text,
    model: result.model,
    stop_reason: result.stopReason,
    truncated: result.truncated,
    empty: result.empty,
    duration_ms: result.durationMs,
  }
  if (result.inputTokens !== undefined) value.input_tokens = result.inputTokens
  if (result.outputTokens !== undefined) value.output_tokens = result.outputTokens
  if (result.empty && result.truncated) {
    value.error =
      "Worker exhausted its output budget without an answer; reduce work or ask a narrower question. No automatic retry."
  }
  return value
}

function labelOf(text: string): string {
  const one = text.replace(/\s+/g, " ").trim()
  return one.length > 60 ? `${one.slice(0, 57)}...` : one
}

function summarizeHandle(store: HandleStore, id: string) {
  const handle = store.get(id)
  return {
    handle: handle.id,
    label: handle.label,
    files: handle.files.length,
    lines: handle.lines,
    chars: handle.text.length,
  }
}

function codemodeOption(
  runtime: RecurseRuntime,
  idempotent = false,
): { options?: { codemode: boolean | { idempotent?: boolean } } } {
  if (runtime.config.exposure === "direct") return { options: { codemode: false } }
  return {
    options: { codemode: idempotent ? { idempotent: true } : true },
  }
}

export function registerRecurseTools(
  editor: BlackboardToolEditor,
  runtime: RecurseRuntime,
): void {
  const { config, worker, advisor } = runtime
  const session = (sessionID: string) => runtime.session(sessionID)

  const runBatch = async (
    store: HandleStore,
    queries: Array<z.infer<typeof QueryParams>>,
    signal: AbortSignal | undefined,
    budgetScope: string,
    progress?: (update: Record<string, unknown>) => Promise<void> | void,
  ): Promise<BatchItemValue[]> => {
    let done = 0
    return Promise.all(
      queries.map(async (query): Promise<BatchItemValue> => {
        let result: BatchItemValue
        try {
          result = queryResult(
            await worker.query(toInput(store, query), signal, budgetScope),
          )
        } catch (error) {
          result = { error: errorText(error) }
        }
        done++
        try {
          await progress?.({ done, total: queries.length })
        } catch {
          // Progress reporting must not fail sub-queries.
        }
        return result
      }),
    )
  }

  editor.add({
    name: "bb_rlm_load",
    description:
      "Load large input (workspace files, directories, globs, or literal text) into memory and return a handle plus size stats. Explore it with bb_rlm_peek and hand slices to bb_llm_query.",
    input: z.object({
      paths: z
        .array(z.string().min(1))
        .optional()
        .describe("Files, directories, or glob patterns relative to the workspace directory"),
      text: z.string().optional().describe("Literal text to load instead of files"),
      exclude: z
        .array(z.string())
        .optional()
        .describe("Extra glob patterns to skip, relative to the workspace directory"),
    }),
    output: z.object({
      handle: z.string(),
      label: z.string(),
      chars: z.number(),
      bytes: z.number(),
      lines: z.number(),
      files: z.number(),
      skipped: z.array(z.string()),
      unmatched: z.array(z.string()),
    }),
    ...codemodeOption(runtime),
    async execute(params, context) {
      exclusiveSelectors(params, ["text", "paths"])
      if (params.text === undefined && !params.paths?.length) {
        throw new Error("give paths or text")
      }
      if (
        params.text !== undefined &&
        Buffer.byteLength(params.text) > config.maxLoadBytes
      ) {
        throw new Error(`input exceeds ${config.maxLoadBytes} bytes; raise maxLoadBytes in recurse options`)
      }
      const state = session(String(context.sessionID))
      const summary =
        params.text !== undefined
          ? state.store.loadText(params.text)
          : await state.store.loadFiles(params.paths ?? [], {
              cwd: runtime.cwd,
              maxBytes: config.maxLoadBytes,
              maxFiles: config.maxLoadFiles,
              exclude: params.exclude,
            })
      return {
        output: summary,
        content: `handle ${summary.handle}: ${summary.files} files, ${summary.lines} lines, ${summary.chars} chars${summary.skipped.length ? `, ${summary.skipped.length} binary skipped` : ""}${summary.unmatched.length ? `; no files match ${summary.unmatched.join(", ")}` : ""}`,
      }
    },
  })

  editor.add({
    name: "bb_rlm_peek",
    description:
      "Look at part of a loaded handle without reading all of it. Give one of pattern (regex search; add files_only), file, lines, chars, or list_files. With none, returns the file list and options. handle defaults to the most recently loaded handle.",
    input: z.object({
      handle: HandleRef.optional(),
      pattern: z.string().optional().describe("JavaScript regular expression matched per line"),
      files_only: z.boolean().optional().describe("With pattern: return matching file paths only"),
      flags: z.string().optional().describe("Regex flags such as i or m"),
      context: z.number().int().min(0).max(20).optional().describe("Lines of context around matches"),
      max_matches: z.number().int().min(1).max(1000).optional(),
      file: z.string().optional().describe("Read one loaded file (exact path or suffix)"),
      lines: LinesSchema.optional(),
      chars: z.object(Range).optional(),
      list_files: z.boolean().optional(),
      max_chars: z.number().int().min(100).optional().describe("Cap returned text (default 20000)"),
    }),
    output: PeekOutput,
    ...codemodeOption(runtime, true),
    async execute(params, context) {
      exclusiveSelectors(params, ["pattern", "lines", "chars", "list_files"])
      exclusiveSelectors(params, ["pattern", "file", "list_files"])
      if (params.files_only && params.pattern === undefined) {
        throw new Error("files_only requires pattern")
      }
      if (params.pattern !== undefined) {
        try {
          // Validate flags early for a clear error before touching handles.
          new RegExp(params.pattern, (params.flags ?? "").replace(/[gy]/g, ""))
        } catch (error) {
          throw new Error(`invalid regex: ${errorText(error)}`)
        }
      }
      const state = session(String(context.sessionID))
      const store = state.store
      const cap = params.max_chars ?? 20_000
      const clip = (text: string) =>
        text.length > cap ? `${text.slice(0, cap)}\n... [${text.length - cap} more chars]` : text
      const id = store.resolve(handleId(params.handle))
      const handle = store.get(id)
      const fileList = () =>
        handle.files.map((file) => ({
          path: file.path,
          lines: file.lines,
          chars: file.end - file.start,
        }))
      if (params.pattern !== undefined) {
        if (params.files_only) {
          const files = store.matchingFiles(id, params.pattern, params.flags)
          return {
            output: { files },
            content: files.length ? files.join("\n") : "no matching files",
          }
        }
        const matches = store.grep(id, params.pattern, {
          flags: params.flags,
          context: params.context,
          maxMatches: params.max_matches,
        })
        return { output: { matches }, content: `${matches.length} matches` }
      }
      if (params.list_files) {
        const files = fileList()
        return { output: { files }, content: `${files.length} files` }
      }
      if (!params.file && !params.lines && !params.chars) {
        const files = fileList()
        const hint =
          "Pass one of: pattern (regex; files_only for paths), file, lines {start,count}, chars {start,end}, list_files."
        return {
          output: {
            files: files.slice(0, 200),
            total_files: files.length,
            chars: handle.text.length,
            hint,
          },
          content: `${files.length} files, ${handle.text.length} chars. ${hint}`,
        }
      }
      const { text } = selectText(store, {
        handle: id,
        file: params.file,
        lines: params.lines,
        chars: params.chars,
      })
      const clipped = clip(text)
      return {
        output: { text: clipped, chars: text.length },
        content: clipped,
      }
    },
  })

  editor.add({
    name: "bb_llm_query",
    description:
      "Ask the worker model one question, optionally about part of a loaded handle or literal text. Returns text plus stop_reason, truncated, empty, and duration_ms. With background: true, returns { job } immediately; collect with bb_rlm_wait.",
    input: QueryParams,
    output: z.union([QueryOutput, JobStarted]),
    ...codemodeOption(runtime),
    async execute(params, context) {
      const state = session(String(context.sessionID))
      const scope = state.rootSessionID
      const input = toInput(state.store, params)
      if (params.background) {
        const { name } = worker.resolveModel(normalizeToolModel(params.model))
        const job = state.jobs.start(
          "llm_query",
          labelOf(params.prompt),
          async (signal) =>
            queryResult(await worker.query(input, signal, scope)) as unknown as Json,
        )
        state.jobReminderSent = false
        return {
          output: { job, status: "running" as const, model: name },
          content: `started background job ${job} (${name}); collect it with bb_rlm_wait`,
        }
      }
      const result = queryResult(await worker.query(input, context.signal, scope))
      const display =
        typeof result.error === "string"
          ? result.error
          : result.truncated
            ? `[truncated] ${String(result.text)}`
            : result.empty
              ? "[empty completion]"
              : String(result.text)
      return { output: result, content: display }
    },
  })

  editor.add({
    name: "bb_llm_query_batched",
    description:
      "Run many bb_llm_query sub-queries concurrently (bounded by configured worker concurrency) and return answers in order. Each item has the same fields as bb_llm_query; per-item failures carry error. With background: true, returns { job } and bb_rlm_wait yields { results }.",
    input: z.object({
      queries: z.array(QueryParams).min(1).max(256),
      background: z.boolean().optional(),
    }),
    output: z.union([
      z.object({ results: z.array(BatchItemOutput) }),
      JobStarted,
    ]),
    ...codemodeOption(runtime),
    async execute(params, context) {
      const state = session(String(context.sessionID))
      const scope = state.rootSessionID
      if (params.background) {
        const { name } = worker.resolveModel(normalizeToolModel(params.queries[0]?.model))
        const label = `${params.queries.length} queries: ${labelOf(params.queries[0]?.prompt ?? "")}`
        const job = state.jobs.start("llm_query_batched", label, async (signal) => ({
          results: await runBatch(state.store, params.queries, signal, scope),
        }) as unknown as Json)
        state.jobReminderSent = false
        return {
          output: { job, status: "running" as const, model: name },
          content: `started background job ${job} (${name}); collect it with bb_rlm_wait`,
        }
      }
      const results = await runBatch(
        state.store,
        params.queries,
        context.signal,
        scope,
        typeof context.progress === "function"
          ? (update) => context.progress(update)
          : undefined,
      )
      const failed = results.filter((result) => "error" in result).length
      const left = worker.callsLeftFor(scope)
      return {
        output: { results },
        content: `${results.length - failed}/${results.length} answered${failed ? `, ${failed} failed` : ""}${left !== undefined ? `; ${left} calls left` : ""}`,
      }
    },
  })

  editor.add({
    name: "bb_rlm_handles",
    description: "List loaded handles with sizes, or drop handles you no longer need to free memory.",
    input: z.object({
      drop: z.array(z.string()).optional().describe("Owned handle ids to forget"),
    }),
    output: z.object({
      handles: z.array(HandleSummaryOutput),
      dropped: z.array(z.string()),
    }),
    ...codemodeOption(runtime),
    async execute(params, context) {
      const state = session(String(context.sessionID))
      const dropped = (params.drop ?? []).filter((id) => state.store.drop(id))
      const handles = state.store
        .list()
        .map(({ skipped: _skipped, unmatched: _unmatched, ...handle }) => handle)
      return {
        output: { handles, dropped },
        content: `${handles.length} handles${dropped.length ? `, dropped ${dropped.join(", ")}` : ""}`,
      }
    },
  })

  editor.add({
    name: "bb_rlm_wait",
    description:
      "Collect background jobs started with background: true. Waits until given jobs (default all) finish, or first one with any: true, or timeout_ms (default 300000). Finished jobs come back in done with result; rest are pending.",
    input: z.object({
      jobs: z
        .union([
          z.string(),
          z.object({ job: z.string() }).passthrough(),
          z.array(z.union([z.string(), z.object({ job: z.string() }).passthrough()])),
        ])
        .optional(),
      job: z.union([z.string(), z.object({ job: z.string() }).passthrough()]).optional(),
      any: z.boolean().optional(),
      timeout_ms: z.number().int().min(0).max(3_600_000).optional(),
    }),
    output: z.object({
      done: z.array(JobViewOutput),
      pending: z.array(JobViewOutput),
    }),
    ...codemodeOption(runtime),
    async execute(params, context) {
      const normalizeId = (value: unknown) =>
        value && typeof value === "object" && typeof (value as { job?: unknown }).job === "string"
          ? (value as { job: string }).job
          : String(value)
      let ids: string[] | undefined
      if (params.jobs !== undefined) {
        ids = (Array.isArray(params.jobs) ? params.jobs : [params.jobs]).map(normalizeId)
      } else if (params.job !== undefined) {
        ids = [normalizeId(params.job)]
      }
      const state = session(String(context.sessionID))
      const result = await state.jobs.wait(ids, {
        timeoutMs: params.timeout_ms ?? 300_000,
        any: params.any,
        signal: context.signal,
      })
      if (result.done.length > 0) state.jobReminderSent = false
      const failed = result.done.filter((job) => job.error !== undefined).length
      return {
        output: result as unknown as { done: any[]; pending: any[] },
        content: `${result.done.length} done${failed ? ` (${failed} failed)` : ""}, ${result.pending.length} pending`,
      }
    },
  })

  editor.add({
    name: "bb_rlm_jobs",
    description:
      "List background jobs (running or finished and uncollected) without collecting them, or cancel running ones.",
    input: z.object({
      cancel: z.array(z.string()).optional().describe("Running job ids to cancel"),
    }),
    output: z.object({
      jobs: z.array(JobViewOutput),
      cancelled: z.array(z.string()),
    }),
    ...codemodeOption(runtime),
    async execute(params, context) {
      const state = session(String(context.sessionID))
      const cancelled = state.jobs.cancel(params.cancel ?? [])
      if (cancelled.length > 0) state.jobReminderSent = false
      const jobs = state.jobs.list()
      return {
        output: { jobs, cancelled },
        content: `${state.jobs.size} jobs (${state.jobs.running} running)${cancelled.length ? `, cancelled ${cancelled.join(", ")}` : ""}`,
      }
    },
  })

  if (advisor) {
    editor.add({
      name: "bb_rlm_advise",
      description:
        "Have a stronger configured model review work before relying on it. It sees only supplied task, work, and evidence. Returns verdict (approve, revise, or unclear) and advice.",
      input: AdviseInput,
      output: z.object({
        verdict: z.enum(["approve", "revise", "unclear"]),
        advice: z.string(),
        model: z.string(),
        calls_left: z.number().optional(),
        action: z.string().optional(),
      }),
      ...codemodeOption(runtime),
      async execute(params, context) {
        const state = session(String(context.sessionID))
        const scope = state.rootSessionID
        const evidence = (params.evidence ?? []).map((item) => {
          if (item.text === undefined || !item.file) {
            return selectText(state.store, item)
          }
          return {
            label: `${item.file} (pasted)`,
            text: selectText(state.store, { ...item, file: undefined }).text,
          }
        })
        const result = await advisor.review(
          {
            task: params.task,
            work: params.work,
            focus: params.focus,
            evidence,
          },
          context.signal,
          scope,
        )
        const action =
          result.verdict === "approve"
            ? undefined
            : 'Not approved: do not answer the user yet. Fix the reported issues (or gather missing evidence) and call bb_rlm_advise again until the verdict is "approve".'
        const left = advisor.callsLeftFor(scope)
        const output = {
          verdict: result.verdict,
          advice: result.advice,
          model: result.model,
          ...(left !== undefined ? { calls_left: left } : {}),
          ...(action ? { action } : {}),
        }
        return {
          output,
          content: `verdict: ${result.verdict}\n${result.advice}${action ? `\n\n${action}` : ""}`,
        }
      },
    })
  }

  editor.add({
    name: "bb_rlm_query",
    description:
      "Delegate a sub-task to a bounded read-only recursive sub-agent working on a handle, handle slice, or literal text. Returns the sub-agent's final answer. Slower than bb_llm_query; with background: true returns { job } immediately.",
    input: z.object({
      task: z.string().min(1).describe("What the sub-agent must find out or produce"),
      ...ContextRef,
      text: z.string().optional(),
      model: ModelInputSchema.optional(),
      background: z.boolean().optional(),
    }),
    output: z.union([
      z.object({
        answer: z.string(),
        depth: z.number(),
        model: z.string(),
        handle: z.string().optional(),
      }),
      JobStarted,
    ]),
    ...codemodeOption(runtime),
    async execute(params, context) {
      const sessionID = String(context.sessionID)
      if (runtime.getDepth(sessionID) >= config.maxDepth) {
        throw new Error(
          `bb_rlm_query reached maxDepth (${config.maxDepth}); answer from current handles instead`,
        )
      }
      validateContext(params)
      const state = session(sessionID)
      const scope = state.rootSessionID
      const { model, name } = worker.resolveModel(
        normalizeToolModel(params.model),
        config.childModel ?? config.worker,
      )
      const sliced =
        params.text !== undefined ||
        Boolean(params.file || params.lines || params.chars)
      let handleIdValue: string | undefined
      try {
        if (sliced) {
          const { label, text } = selectText(state.store, params)
          handleIdValue = state.store.loadText(text, label, { internal: true }).handle
        } else {
          handleIdValue =
            params.handle !== undefined
              ? state.store.resolve(handleId(params.handle))
              : state.store.latest()
        }
      } catch (error) {
        if (sliced && handleIdValue) state.store.drop(handleIdValue)
        throw error
      }
      const depth = runtime.getDepth(sessionID) + 1
      const childStore = state.store.scope(handleIdValue ? [handleIdValue] : [])
      const handles = handleIdValue
        ? [summarizeHandle(state.store, handleIdValue)]
        : []
      let cleaned = false
      const cleanup = () => {
        if (cleaned) return
        cleaned = true
        childStore.dispose()
        if (sliced && handleIdValue) state.store.drop(handleIdValue)
      }
      const runRequest = async (
        signal: AbortSignal | undefined,
        progress?: (update: Record<string, unknown>) => Promise<void> | void,
      ) => {
        await progress?.({ depth, text: `sub-agent (depth ${depth}, ${name}) working` })
        const result = await runtime.runChild({
          sessionID,
          cwd: runtime.cwd,
          task: params.task,
          handles,
          store: childStore,
          depth,
          model,
          signal,
          budgetScope: scope,
        })
        const output = {
          answer: result.answer,
          depth,
          model: name,
          ...(!sliced && handleIdValue ? { handle: handleIdValue } : {}),
        }
        return { output, content: result.answer }
      }
      if (params.background) {
        let job: string
        try {
          job = state.jobs.start("rlm_query", labelOf(params.task), async (signal) => {
            try {
              const result = await runRequest(signal, undefined)
              return result.output as unknown as Json
            } finally {
              cleanup()
            }
          })
        } catch (error) {
          cleanup()
          throw error
        }
        state.jobReminderSent = false
        return {
          output: { job, status: "running" as const, model: name },
          content: `started background job ${job} (${name}); collect it with bb_rlm_wait`,
        }
      }
      try {
        return await runRequest(
          context.signal,
          typeof context.progress === "function"
            ? (update) => context.progress(update)
            : undefined,
        )
      } finally {
        cleanup()
      }
    },
  })
}
