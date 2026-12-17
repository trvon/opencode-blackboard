import { createHash } from "node:crypto"

import { DaemonError, DaemonErrorCode } from "../../src/daemon/errors.js"
import type { BlackboardRpc } from "../../src/document_store.js"

interface FakeDocument {
  hash: string
  path: string
  content: Uint8Array
  contentText: string
  metadata: Map<string, string>
  tags: Set<string>
  createdAt: number
  modifiedAt: number
}

interface FakeDocumentSnapshot {
  hash: string
  path: string
  contentText: string
  metadata: Record<string, string>
  tags: string[]
}

type PairInput =
  | Array<{ key: string; value: string }>
  | Record<string, string>
  | undefined

function pairEntries(pairs: PairInput): Array<[string, string]> {
  if (!pairs) return []
  if (Array.isArray(pairs)) return pairs.map((pair) => [pair.key, pair.value])
  return Object.entries(pairs)
}

function pairsToMap(pairs: PairInput): Map<string, string> {
  return new Map(pairEntries(pairs))
}

function mapToPairs(map: Map<string, string>): Array<{ $typeName: "yams.daemon.ipc.KvPair"; key: string; value: string }> {
  return [...map.entries()].map(([key, value]) => ({
    $typeName: "yams.daemon.ipc.KvPair" as const,
    key,
    value,
  }))
}

/** In-memory stand-in for the YAMS metadata/CAS RPC subset used by the plugin. */
export class FakeYamsRpc {
  private readonly docs = new Map<string, FakeDocument>()
  private readonly byPath = new Map<string, string>()
  private clock = Date.now()
  readonly calls: Array<{ method: string; input: any }> = []

  private tick(): number {
    return this.clock++
  }

  private hashOf(content: Uint8Array): string {
    return createHash("sha256").update(content).digest("hex")
  }

  insertRaw(input: {
    path: string
    content: string
    metadata?: Record<string, string>
    tags?: string[]
  }): FakeDocumentSnapshot {
    const content = Buffer.from(input.content, "utf8")
    const hash = this.hashOf(content)
    const now = this.tick()
    const doc: FakeDocument = {
      hash,
      path: input.path,
      content,
      contentText: input.content,
      metadata: new Map(Object.entries(input.metadata ?? {})),
      tags: new Set(input.tags ?? []),
      createdAt: now,
      modifiedAt: now,
    }
    this.docs.set(hash, doc)
    this.byPath.set(input.path, hash)
    return this.snapshot(doc)
  }

  private snapshot(doc: FakeDocument): FakeDocumentSnapshot {
    return {
      hash: doc.hash,
      path: doc.path,
      contentText: doc.contentText,
      metadata: Object.fromEntries(doc.metadata),
      tags: [...doc.tags],
    }
  }

  peek(path: string): FakeDocumentSnapshot | undefined {
    const hash = this.byPath.get(path)
    if (!hash) return undefined
    const doc = this.docs.get(hash)
    return doc ? this.snapshot(doc) : undefined
  }

  private resolve(input: { hash?: string; name?: string }): FakeDocument {
    if (input.hash) {
      const doc = this.docs.get(input.hash)
      if (doc) return doc
    }
    if (input.name) {
      const hash = this.byPath.get(input.name)
      if (hash) {
        const doc = this.docs.get(hash)
        if (doc) return doc
      }
    }
    throw new DaemonError({
      code: DaemonErrorCode.NotFound,
      message: `Document not found (${input.hash ?? input.name ?? ""})`,
    })
  }

  private matchesTags(doc: FakeDocument, tags: string[], matchAllTags: boolean): boolean {
    if (tags.length === 0) return true
    if (matchAllTags) return tags.every((tag) => doc.tags.has(tag))
    return tags.some((tag) => doc.tags.has(tag))
  }

  private metadataPairs(doc: FakeDocument): Array<{
    $typeName: "yams.daemon.ipc.KvPair"
    key: string
    value: string
  }> {
    const pairs = mapToPairs(doc.metadata)
    for (const tag of doc.tags) {
      pairs.push({
        $typeName: "yams.daemon.ipc.KvPair",
        key: `tag:${tag}`,
        value: tag,
      })
    }
    return pairs
  }

  async addDocument(input: any): Promise<any> {
    this.calls.push({ method: "addDocument", input })
    const path = input.name || input.path
    if (input.expectHash === "none" && this.byPath.has(path)) {
      throw new DaemonError({
        code: DaemonErrorCode.Conflict,
        message: `Document already exists at ${path}`,
      })
    }
    const content = Buffer.from(input.content ?? "", "utf8")
    const hash = this.hashOf(content)
    const now = this.tick()
    const doc: FakeDocument = {
      hash,
      path,
      content,
      contentText: input.content ?? "",
      metadata: pairsToMap(input.metadata),
      tags: new Set(input.tags ?? []),
      createdAt: now,
      modifiedAt: now,
    }
    this.docs.set(hash, doc)
    this.byPath.set(path, hash)
    return {
      hash,
      message: "Document stored successfully.",
      path,
      documentsAdded: 1n,
      size: BigInt(content.length),
      snapshotId: "",
      snapshotLabel: "",
      documentsUpdated: 0n,
      documentsSkipped: 0n,
    }
  }

  async updateDocument(input: any): Promise<any> {
    this.calls.push({ method: "updateDocument", input })
    const doc = this.resolve({ hash: input.hash, name: input.name })
    for (const [key, value] of pairEntries(input.expectMetadata)) {
      if (!doc.metadata.has(key) || doc.metadata.get(key) !== value) {
        throw new DaemonError({
          code: DaemonErrorCode.Conflict,
          message: `conflict: metadata key '${key}' mismatch`,
        })
      }
    }
    let metadataUpdated = false
    let updatesApplied = 0
    for (const [key, value] of pairEntries(input.metadata)) {
      doc.metadata.set(key, value)
      metadataUpdated = true
      updatesApplied += 1
    }
    let tagsAdded = 0
    let tagsRemoved = 0
    for (const tag of input.addTags ?? []) {
      if (!doc.tags.has(tag)) {
        doc.tags.add(tag)
        tagsAdded += 1
      }
    }
    for (const tag of input.removeTags ?? []) {
      if (doc.tags.delete(tag)) tagsRemoved += 1
    }
    doc.modifiedAt = this.tick()
    return {
      hash: doc.hash,
      updated: metadataUpdated || tagsAdded > 0 || tagsRemoved > 0,
      contentUpdated: false,
      metadataUpdated,
      tagsUpdated: tagsAdded > 0 || tagsRemoved > 0,
      updatesApplied: BigInt(updatesApplied),
      tagsAdded: BigInt(tagsAdded),
      tagsRemoved: BigInt(tagsRemoved),
    }
  }

  async listDocuments(input: any): Promise<any> {
    this.calls.push({ method: "listDocuments", input })
    let documents = [...this.docs.values()]
    documents = documents.filter((doc) =>
      this.matchesTags(doc, input.tags ?? [], input.matchAllTags ?? false),
    )
    const filters = pairEntries(input.metadataFilters)
    if (filters.length > 0) {
      if (input.matchAllMetadata === false) {
        documents = documents.filter((doc) =>
          filters.some(([key, value]) => doc.metadata.get(key) === value),
        )
      } else {
        documents = documents.filter((doc) =>
          filters.every(([key, value]) => doc.metadata.get(key) === value),
        )
      }
    }
    if (input.namePattern) {
      const pattern = String(input.namePattern)
      const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*")
      const re = new RegExp(`^${escaped}$`)
      documents = documents.filter((doc) => re.test(doc.path) || doc.path === pattern)
    }
    documents.sort((a, b) => b.createdAt - a.createdAt)
    if (input.reverse) documents.reverse()
    const totalCount = documents.length
    const offset = input.offset ?? 0
    const limit = input.limit ?? 20
    const page = documents.slice(offset, offset + limit)
    const items = page.map((doc) => {
      const showTags = input.showTags ?? false
      const showMetadata = input.showMetadata ?? false
      return {
        hash: doc.hash,
        path: doc.path,
        name: doc.path,
        fileName: doc.path.split("/").pop() ?? doc.path,
        size: BigInt(doc.content.length),
        mimeType: "application/json",
        fileType: "text",
        extension: ".json",
        created: BigInt(doc.createdAt),
        modified: BigInt(doc.modifiedAt),
        indexed: BigInt(doc.createdAt),
        snippet: "",
        language: "",
        extractionMethod: "",
        tags: showTags ? [...doc.tags] : [],
        metadata: showMetadata ? this.metadataPairs(doc) : [],
        changeType: "",
        changeTime: 0n,
        relevanceScore: 0,
        matchReason: "",
        extractionStatus: "success",
      }
    })
    return {
      items,
      totalCount: BigInt(totalCount),
      queryInfo: "fake",
      listStats: [],
      changeSeq: 0n,
      etag: "v1",
      unchanged: false,
      timedOut: false,
    }
  }

  async getDocument(input: any): Promise<any> {
    this.calls.push({ method: "getDocument", input })
    const doc = this.resolve({ hash: input.hash, name: input.name })
    const includeContent = input.includeContent !== false && !input.metadataOnly
    return {
      hash: doc.hash,
      name: doc.path,
      path: doc.path,
      fileName: doc.path.split("/").pop() ?? doc.path,
      content: includeContent ? doc.content : new Uint8Array(),
      hasContent: includeContent,
      metadata: this.metadataPairs(doc),
      size: BigInt(doc.content.length),
      mimeType: "application/json",
      fileType: "text",
      created: BigInt(doc.createdAt),
      modified: BigInt(doc.modifiedAt),
      indexed: BigInt(doc.createdAt),
      compressed: false,
      compressionHeader: new Uint8Array(),
      centroidPreview: [],
      graphEnabled: false,
      related: [],
      totalBytes: BigInt(includeContent ? doc.content.length : 0),
      outputWritten: false,
    }
  }

  async cat(input: any): Promise<any> {
    this.calls.push({ method: "cat", input })
    const doc = this.resolve({ hash: input.hash, name: input.name })
    return {
      hash: doc.hash,
      name: doc.path,
      content: doc.content,
      size: BigInt(doc.content.length),
      hasContent: true,
    }
  }

  async searchDocuments(input: any): Promise<any> {
    this.calls.push({ method: "searchDocuments", input })
    const needle = String(input.query ?? "").toLowerCase()
    const matches = [...this.docs.values()].filter((doc) => {
      if (!this.matchesTags(doc, input.tags ?? [], input.matchAllTags ?? false)) return false
      return doc.contentText.toLowerCase().includes(needle)
    })
    const limited = matches.slice(0, input.limit ?? 20)
    return {
      results: limited.map((doc, index) => ({
        id: String(index + 1),
        path: doc.path,
        title: doc.path,
        snippet: doc.contentText.slice(0, 120),
        score: 1 - index * 0.01,
        metadata: [
          ...this.metadataPairs(doc),
          { $typeName: "yams.daemon.ipc.KvPair", key: "hash", value: doc.hash },
        ],
      })),
      totalCount: BigInt(matches.length),
      elapsedMs: 1n,
      traceId: "fake",
      queryInfo: "fake",
      searchStats: [],
    }
  }

  async grepDocuments(input: any): Promise<any> {
    this.calls.push({ method: "grepDocuments", input })
    const flags = input.caseInsensitive ? "i" : ""
    const regex = input.literalText
      ? new RegExp(String(input.pattern).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), flags)
      : new RegExp(String(input.pattern), flags)
    const maxMatches = Number(input.maxMatches ?? 0) || 1000
    const matches: any[] = []
    const filesWith = new Set<string>()
    const filesWithout = new Set<string>()
    const candidates = [...this.docs.values()].filter((doc) =>
      this.matchesTags(doc, input.filterTags ?? [], input.matchAllTags ?? false),
    )
    for (const doc of candidates) {
      const lines = doc.contentText.split("\n")
      let docMatched = false
      for (let i = 0; i < lines.length && matches.length < maxMatches; i += 1) {
        if (!regex.test(lines[i]!)) continue
        docMatched = true
        matches.push({
          file: doc.path,
          lineNumber: BigInt(i + 1),
          line: new Uint8Array(Buffer.from(lines[i]!, "utf8")),
          contextBefore: [],
          contextAfter: [],
          matchType: "regex",
          confidence: 1,
          hash: doc.hash,
        })
      }
      if (docMatched) filesWith.add(doc.path)
      else filesWithout.add(doc.path)
    }
    return {
      matches,
      totalMatches: BigInt(matches.length),
      filesSearched: BigInt(candidates.length),
      regexMatches: BigInt(matches.length),
      semanticMatches: 0n,
      executionTimeMs: 0n,
      queryInfo: "fake",
      searchStats: [],
      filesWith: [...filesWith],
      filesWithout: [...filesWithout],
      pathsOnly: [],
    }
  }

  async graphQuery(input: any): Promise<any> {
    this.calls.push({ method: "graphQuery", input })
    return {
      originNode: {
        nodeId: 0n,
        nodeKey: "",
        label: "",
        type: "",
        documentHash: input.documentHash ?? "",
        documentPath: input.documentName ?? "",
        snapshotId: "",
        distance: 0,
        properties: "",
      },
      connectedNodes: [],
      edges: [],
      totalNodesFound: 0n,
      totalEdgesTraversed: 0n,
      truncated: false,
      maxDepthReached: 0,
      queryTimeMs: 0n,
      kgAvailable: true,
      warning: "",
      nodeTypeCounts: [],
      relationTypeCounts: [],
    }
  }

  async graphLink(input: any): Promise<any> {
    this.calls.push({ method: "graphLink", input })
    return {
      srcNodeKey: input.src,
      dstNodeKey: input.dst,
      relation: input.relation,
      weight: input.weight ?? 1,
      ns: input.ns ?? "",
      success: true,
      inserted: true,
      updated: false,
      skipped: false,
      nodesInserted: 0n,
      nodesUpdated: 0n,
      nodesSkipped: 0n,
      nsConflicts: [],
      unresolvedEdges: [],
      propertiesJson: "{}",
    }
  }

  async graphUnlink(input: any): Promise<any> {
    this.calls.push({ method: "graphUnlink", input })
    return {
      srcNodeKey: input.src,
      dstNodeKey: input.dst,
      relation: input.relation,
      ns: input.ns,
      matched: true,
      removed: true,
      refused: false,
      refuseReason: "",
      dryRun: input.dryRun ?? false,
    }
  }

  asRpc(): BlackboardRpc {
    return this as unknown as BlackboardRpc
  }
}
