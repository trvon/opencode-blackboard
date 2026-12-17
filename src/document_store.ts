/**
 * Metadata-backed document store for the blackboard.
 *
 * Every blackboard entity is one YAMS document:
 *   - immutable content: canonical JSON body/identity
 *   - mutable metadata: lifecycle fields plus a monotonic `bb_rev` token
 *   - tags: hierarchical filters mirrored from categorical metadata
 *
 * Updates use `UpdateDocumentRequest(expect_metadata={bb_rev})` so concurrent
 * claims/transitions either win or retry from the latest revision.
 */

import type { KvPair } from "./daemon/proto/ipc_envelope_pb.js"
import type { YamsDaemonClient } from "./daemon/client.js"
import { DaemonError, DaemonErrorCode } from "./daemon/errors.js"

export type BlackboardRpc = Pick<
  YamsDaemonClient,
  | "addDocument"
  | "updateDocument"
  | "listDocuments"
  | "getDocument"
  | "cat"
  | "searchDocuments"
  | "grepDocuments"
  | "graphQuery"
  | "graphLink"
  | "graphUnlink"
>

export type BlackboardKind =
  | "agent"
  | "finding"
  | "task"
  | "context"
  | "subscription"
  | "notification"
  | "manifest"
  | "loop"
  | "workflow"
  | "workflow_revision"

export const BLACKBOARD_OWNER = "opencode"

export const META = {
  owner: "owner",
  kind: "bb_kind",
  id: "bb_id",
  instance: "bb_instance",
  rev: "bb_rev",
  createdAt: "bb_created_at",
  updatedAt: "bb_updated_at",
  status: "bb_status",
} as const

const DEFAULT_STATUS: Record<BlackboardKind, string> = {
  agent: "active",
  finding: "published",
  task: "pending",
  context: "active",
  subscription: "active",
  notification: "unread",
  manifest: "published",
  loop: "active",
  workflow: "active",
  workflow_revision: "published",
}

export interface StoredDocument<T = unknown> {
  hash: string
  path: string
  metadata: Record<string, string>
  tags: string[]
  content: T
}

export interface DocumentMutation {
  metadata?: Record<string, string | undefined>
  addTags?: string[]
  removeTags?: string[]
}

export interface ListHydratedQuery {
  kind: BlackboardKind
  tags?: string[]
  matchAllTags?: boolean
  metadataFilters?: Record<string, string>
  limit?: number
  offset?: number
  sortBy?: string
  reverse?: boolean
}

export interface ListHydratedResult<T> {
  totalCount: number
  documents: StoredDocument<T>[]
}

export function metadataValue(
  metadata: Record<string, string>,
  key: string,
): string | undefined {
  const value = metadata[key]
  return value === undefined || value === "" ? undefined : value
}

function isTagKey(key: string): boolean {
  return key === "tag" || key.startsWith("tag:")
}

function splitPairs(pairs: readonly KvPair[]): {
  metadata: Record<string, string>
  tags: string[]
} {
  const metadata: Record<string, string> = {}
  const tags = new Set<string>()
  for (const pair of pairs) {
    if (isTagKey(pair.key)) {
      if (pair.key.startsWith("tag:")) {
        tags.add(pair.value || pair.key.slice(4))
      }
      continue
    }
    metadata[pair.key] = pair.value
  }
  return { metadata, tags: [...tags] }
}

function metadataRecord(pairs: readonly KvPair[]): Record<string, string> {
  return splitPairs(pairs).metadata
}

function dedupe(values: readonly string[]): string[] {
  return [...new Set(values.filter((value) => value.length > 0))]
}

function documentPath(kind: BlackboardKind, id: string): string {
  return `blackboard/${kind}s/${encodeURIComponent(id)}.json`
}

function defaultStatusFor(kind: BlackboardKind): string {
  return DEFAULT_STATUS[kind] ?? "active"
}

function statusTag(status: string): string {
  return `status:${status}`
}

function parseJsonObject<T>(text: string): T | null {
  try {
    const parsed: unknown = JSON.parse(text)
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as T
    }
    return null
  } catch {
    return null
  }
}

function isNotFound(error: unknown): boolean {
  return (
    error instanceof DaemonError &&
    (error.code === DaemonErrorCode.NotFound || error.code === DaemonErrorCode.FileNotFound)
  )
}

export class BlackboardDocumentStore {
  private readonly contentCache = new Map<string, unknown>()
  private readonly contentCacheMaxEntries = 2048

  constructor(
    readonly rpc: BlackboardRpc,
    readonly instanceId: string,
  ) {}

  get instanceTag(): string {
    return `inst:${this.instanceId}`
  }

  now(): string {
    return new Date().toISOString()
  }

  private cacheContent(hash: string, content: unknown): void {
    this.contentCache.delete(hash)
    this.contentCache.set(hash, content)
    while (this.contentCache.size > this.contentCacheMaxEntries) {
      const oldest = this.contentCache.keys().next().value
      if (!oldest) break
      this.contentCache.delete(oldest)
    }
  }

  async createDocument<T>(input: {
    kind: BlackboardKind
    id: string
    content: T
    status: string
    ttlSeconds?: number
    metadata?: Record<string, string | undefined>
    tags?: string[]
    path?: string
  }): Promise<StoredDocument<T>> {
    const now = this.now()
    const metadata: Record<string, string> = {
      [META.owner]: BLACKBOARD_OWNER,
      [META.kind]: input.kind,
      [META.id]: input.id,
      [META.instance]: this.instanceId,
      [META.rev]: "1",
      [META.createdAt]: now,
      [META.updatedAt]: now,
      [META.status]: input.status,
    }
    for (const [key, value] of Object.entries(input.metadata ?? {})) {
      if (value !== undefined) metadata[key] = value
    }
    const tags = dedupe([input.kind, this.instanceTag, ...(input.tags ?? []), statusTag(input.status)])
    const path = input.path ?? documentPath(input.kind, input.id)
    const response = await this.rpc.addDocument({
      content: JSON.stringify(input.content),
      name: path,
      tags,
      metadata,
      waitForProcessing: true,
      waitTimeoutSeconds: 30,
      expectHash: "none",
      ttlSeconds: input.ttlSeconds,
    })
    this.cacheContent(response.hash, input.content)
    return {
      hash: response.hash,
      path,
      metadata,
      tags,
      content: input.content,
    }
  }

  async readByHash<T>(hash: string): Promise<StoredDocument<T> | null> {
    let response
    try {
      response = await this.rpc.getDocument({
        hash,
        includeContent: true,
        metadataOnly: false,
        raw: true,
      })
    } catch (error) {
      if (isNotFound(error)) return null
      throw error
    }
    if (response.content.length === 0 && !response.hasContent) {
      const cat = await this.rpc.cat({ hash })
      response.content = cat.content
    }
    const content = parseJsonObject<T>(Buffer.from(response.content).toString("utf8"))
    if (content === null) return null
    const parsed = splitPairs(response.metadata)
    this.cacheContent(hash, content)
    return {
      hash,
      path: response.path,
      metadata: parsed.metadata,
      tags: parsed.tags,
      content,
    }
  }

  async readById<T>(kind: BlackboardKind, id: string): Promise<StoredDocument<T> | null> {
    const listed = await this.rpc.listDocuments({
      tags: [kind],
      matchAllTags: true,
      metadataFilters: { [META.kind]: kind, [META.id]: id },
      matchAllMetadata: true,
      limit: 10,
      offset: 0,
      showMetadata: true,
      showTags: true,
      showSnippets: false,
    })
    if (listed.items.length > 0) {
      const sorted = [...listed.items].sort((a, b) => {
        const aMeta = metadataRecord(a.metadata)
        const bMeta = metadataRecord(b.metadata)
        const aRev = Number.parseInt(aMeta[META.rev] ?? "0", 10) || 0
        const bRev = Number.parseInt(bMeta[META.rev] ?? "0", 10) || 0
        if (aRev !== bRev) return bRev - aRev
        return Number(b.created - a.created)
      })
      return this.readByHash<T>(sorted[0]!.hash)
    }

    // Legacy documents may predate the bb_kind/bb_id metadata keys. Fall back
    // to the kind tag + immutable JSON content id so mutations can backfill
    // common metadata.
    const fallback = await this.rpc.listDocuments({
      tags: [kind],
      matchAllTags: true,
      limit: 1000,
      offset: 0,
      showMetadata: true,
      showTags: true,
      showSnippets: false,
    })
    for (const item of fallback.items) {
      const meta = metadataRecord(item.metadata)
      if (meta[META.id] === id) return this.readByHash<T>(item.hash)
      const content = await this.cachedContent<T>(item.hash)
      if (
        content &&
        typeof content === "object" &&
        (content as Record<string, unknown>).id === id
      ) {
        return this.readByHash<T>(item.hash)
      }
    }
    return null
  }

  private async cachedContent<T>(hash: string): Promise<T | null> {
    if (this.contentCache.has(hash)) {
      return this.contentCache.get(hash) as T
    }
    try {
      const response = await this.rpc.cat({ hash })
      const content = parseJsonObject<T>(Buffer.from(response.content).toString("utf8"))
      if (content === null) return null
      this.cacheContent(hash, content)
      return content
    } catch (error) {
      if (isNotFound(error)) return null
      throw error
    }
  }

  private async mapLimit<T, U>(
    items: readonly T[],
    limit: number,
    fn: (item: T, index: number) => Promise<U>,
  ): Promise<U[]> {
    if (items.length === 0) return []
    const out = new Array<U>(items.length)
    const concurrency = Math.max(1, Math.min(limit, items.length))
    let next = 0
    const worker = async () => {
      for (;;) {
        const index = next
        next += 1
        if (index >= items.length) return
        out[index] = await fn(items[index]!, index)
      }
    }
    await Promise.all(Array.from({ length: concurrency }, () => worker()))
    return out
  }

  async listHydrated<T>(
    query: ListHydratedQuery,
  ): Promise<ListHydratedResult<T>> {
    const tags = dedupe([query.kind, ...(query.tags ?? [])])
    const metadataFilters: Record<string, string> = {
      [META.owner]: BLACKBOARD_OWNER,
      ...(query.metadataFilters ?? {}),
    }
    const response = await this.rpc.listDocuments({
      tags,
      matchAllTags: query.matchAllTags ?? true,
      metadataFilters,
      matchAllMetadata: true,
      limit: query.limit ?? 100,
      offset: query.offset ?? 0,
      sortBy: query.sortBy ?? "date",
      reverse: query.reverse ?? false,
      showMetadata: true,
      showTags: true,
      showSnippets: false,
    })
    const hydrated = await this.mapLimit(
      response.items,
      6,
      async (item): Promise<StoredDocument<T> | null> => {
        const content = await this.cachedContent<T>(item.hash)
        if (content === null) return null
        const parsedMeta = splitPairs(item.metadata)
        const tagsForItem = item.tags.length > 0 ? dedupe(item.tags) : parsedMeta.tags
        return {
          hash: item.hash,
          path: item.path,
          metadata: parsedMeta.metadata,
          tags: tagsForItem,
          content,
        }
      },
    )
    return {
      totalCount: Number(response.totalCount),
      documents: hydrated.filter((doc): doc is StoredDocument<T> => doc !== null),
    }
  }

  async resolveBlackboardHashById(id: string): Promise<string | null> {
    const listed = await this.rpc.listDocuments({
      tags: [],
      matchAllTags: false,
      metadataFilters: { [META.owner]: BLACKBOARD_OWNER, [META.id]: id },
      matchAllMetadata: true,
      limit: 1,
      offset: 0,
      showMetadata: false,
      showTags: false,
      showSnippets: false,
    })
    return listed.items[0]?.hash ?? null
  }

  async countDocuments(query: {
    kind: BlackboardKind
    tags?: string[]
    metadataFilters?: Record<string, string>
    matchAllTags?: boolean
  }): Promise<number> {
    const response = await this.rpc.listDocuments({
      tags: dedupe([query.kind, ...(query.tags ?? [])]),
      matchAllTags: query.matchAllTags ?? true,
      metadataFilters: {
        [META.owner]: BLACKBOARD_OWNER,
        ...(query.metadataFilters ?? {}),
      },
      matchAllMetadata: true,
      limit: 1,
      offset: 0,
      showMetadata: false,
      showTags: false,
      showSnippets: false,
    })
    return Number(response.totalCount)
  }

  async search<T>(
    query: {
      text: string
      tags: string[]
      matchAllTags?: boolean
      limit?: number
      searchType?: string
    },
  ): Promise<StoredDocument<T>[]> {
    const response = await this.rpc.searchDocuments({
      query: query.text,
      limit: query.limit ?? 20,
      searchType: query.searchType ?? "hybrid",
      tags: query.tags,
      matchAllTags: query.matchAllTags ?? true,
    })
    const loaded = await this.mapLimit(response.results, 6, async (result) => {
      const meta = metadataRecord(result.metadata)
      const hash = meta["hash"]
      if (hash) {
        try {
          return await this.readByHash<T>(hash)
        } catch {
          return null
        }
      }
      if (result.path) {
        try {
          const cat = await this.rpc.cat({ name: result.path })
          return await this.readByHash<T>(cat.hash)
        } catch {
          return null
        }
      }
      return null
    })
    return loaded.filter((doc): doc is StoredDocument<T> => doc !== null)
  }

  private backfillUpdates<T>(doc: StoredDocument<T>): Record<string, string> {
    const content =
      doc.content && typeof doc.content === "object"
        ? (doc.content as Record<string, unknown>)
        : {}
    const knownKinds: readonly BlackboardKind[] = [
      "agent",
      "finding",
      "task",
      "context",
      "subscription",
      "notification",
      "manifest",
      "loop",
      "workflow",
      "workflow_revision",
    ]
    const tagKind = doc.tags.find((tag): tag is BlackboardKind =>
      (knownKinds as readonly string[]).includes(tag),
    )
    const kind =
      (metadataValue(doc.metadata, META.kind) as BlackboardKind | undefined) ??
      (typeof content.kind === "string" ? (content.kind as BlackboardKind) : tagKind ?? "finding")
    const id =
      metadataValue(doc.metadata, META.id) ??
      (typeof content.id === "string" ? content.id : "")
    const instance =
      metadataValue(doc.metadata, META.instance) ??
      doc.tags.find((tag) => tag.startsWith("inst:"))?.slice("inst:".length) ??
      this.instanceId
    const statusTagValue = doc.tags.find((tag) => tag.startsWith("status:"))?.slice("status:".length)
    const status =
      metadataValue(doc.metadata, META.status) ??
      statusTagValue ??
      (typeof content.status === "string" ? content.status : defaultStatusFor(kind))
    const createdAt =
      metadataValue(doc.metadata, META.createdAt) ??
      (typeof content.created_at === "string"
        ? content.created_at
        : typeof content.registered_at === "string"
          ? content.registered_at
          : this.now())
    return {
      [META.owner]: metadataValue(doc.metadata, META.owner) ?? BLACKBOARD_OWNER,
      [META.kind]: kind,
      [META.id]: id,
      [META.instance]: instance,
      [META.rev]: "1",
      [META.createdAt]: createdAt,
      [META.updatedAt]: this.now(),
      [META.status]: status,
    }
  }

  /**
   * Apply a mutation with optimistic CAS on `bb_rev`. Returning null from
   * `apply` aborts without writing (caller uses this for precondition checks,
   * e.g. claimTask only when status is pending).
   */
  async mutate<T>(
    initial: StoredDocument<T>,
    apply: (current: StoredDocument<T>) => DocumentMutation | null | Promise<DocumentMutation | null>,
    maxAttempts = 5,
  ): Promise<StoredDocument<T> | null> {
    let conflict: unknown
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const current =
        attempt === 0 ? initial : await this.readByHash<T>(initial.hash)
      if (!current) return null

      const revRaw = metadataValue(current.metadata, META.rev)
      if (!revRaw) {
        const response = await this.rpc.updateDocument({
          hash: current.hash,
          metadata: this.backfillUpdates(current),
          atomic: true,
        })
        if (!response.metadataUpdated && !response.tagsUpdated) {
          // A no-op backfill can happen when the server already has the keys;
          // re-read and retry CAS with the real revision.
        }
        continue
      }

      const plan = await apply(current)
      if (plan === null) return null

      const currentRev = Number.parseInt(revRaw, 10)
      if (!Number.isFinite(currentRev) || currentRev < 1) {
        // Non-numeric legacy revision: normalize under CAS so concurrent
        // writers cannot be overwritten.
        try {
          await this.rpc.updateDocument({
            hash: current.hash,
            metadata: { [META.rev]: "1", [META.updatedAt]: this.now() },
            expectMetadata: { [META.rev]: revRaw },
            atomic: true,
          })
        } catch (error) {
          if (error instanceof DaemonError && error.code === DaemonErrorCode.Conflict) {
            conflict = error
            continue
          }
          throw error
        }
        continue
      }

      const nextRev = String(currentRev + 1)
      const metadataUpdates: Record<string, string> = {}
      for (const [key, value] of Object.entries(plan.metadata ?? {})) {
        if (isTagKey(key)) continue
        metadataUpdates[key] = value === undefined ? "" : value
      }
      metadataUpdates[META.rev] = nextRev
      metadataUpdates[META.updatedAt] = this.now()

      const currentTags = new Set(current.tags)
      const targetTags = new Set(current.tags)
      for (const tag of plan.removeTags ?? []) targetTags.delete(tag)
      for (const tag of plan.addTags ?? []) if (tag.length > 0) targetTags.add(tag)
      const addTags = [...targetTags].filter((tag) => !currentTags.has(tag))
      const removeTags = [...currentTags].filter((tag) => !targetTags.has(tag))

      try {
        await this.rpc.updateDocument({
          hash: current.hash,
          metadata: metadataUpdates,
          addTags,
          removeTags,
          expectMetadata: { [META.rev]: revRaw },
          atomic: true,
        })
      } catch (error) {
        if (error instanceof DaemonError && error.code === DaemonErrorCode.Conflict) {
          conflict = error
          continue
        }
        throw error
      }

      const nextMetadata = { ...current.metadata, ...metadataUpdates }
      return {
        ...current,
        metadata: nextMetadata,
        tags: [...targetTags],
      }
    }
    if (conflict) throw conflict
    throw new DaemonError({
      code: DaemonErrorCode.Conflict,
      message: `Blackboard document ${initial.hash} could not be updated after ${maxAttempts} attempts`,
    })
  }

  async updateDocumentByHash(
    hash: string,
    update: {
      metadata?: Record<string, string | undefined>
      addTags?: string[]
      removeTags?: string[]
    },
  ): Promise<StoredDocument<unknown> | null> {
    const doc = await this.readByHash<unknown>(hash)
    if (!doc) return null
    return this.mutate(doc, () => ({
      metadata: update.metadata,
      addTags: update.addTags,
      removeTags: update.removeTags,
    }))
  }
}

export { documentPath, parseJsonObject, splitPairs, statusTag }
