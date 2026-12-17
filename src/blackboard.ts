/**
 * YAMS Blackboard data layer backed by YAMS metadata CAS.
 *
 * Entity bodies are immutable JSON documents. Lifecycle fields live in
 * metadata with a monotonic `bb_rev` key; tags mirror categorical fields so
 * list/filter queries stay cheap. No CLI subprocesses are used.
 */

import { randomUUID } from "node:crypto"

import {
  BlackboardDocumentStore,
  META,
  metadataValue,
  statusTag,
  type BlackboardRpc,
  type DocumentMutation,
  type StoredDocument,
} from "./document_store.js"
import { DaemonError, DaemonErrorCode } from "./daemon/errors.js"
import type {
  AgentCard,
  Artifact,
  BlackboardEvent,
  BlackboardStats,
  CompactionManifest,
  Context,
  CreateFinding,
  CreateTask,
  Finding,
  FindingQuery,
  FindingSeverity,
  Notification,
  NotificationEventType,
  Subscription,
  SubscriptionFilters,
  Task,
  TaskQuery,
} from "./types.js"

export interface YamsBlackboardOptions {
  defaultScope?: "session" | "persistent"
  instanceId?: string
  workspaceCwd?: string
}

export const BLACKBOARD_GRAPH_NS = "opencode-blackboard"

type RegisterAgentInput = Omit<AgentCard, "registered_at" | "status"> & {
  status?: AgentCard["status"]
}
type PostFindingInput = Omit<CreateFinding, "confidence" | "scope"> & {
  confidence?: number
  scope?: Finding["scope"]
}
type CreateTaskInput = Omit<CreateTask, "priority"> & {
  priority?: Task["priority"]
}
type FindingQueryInput = Omit<FindingQuery, "limit" | "offset"> & {
  limit?: number
  offset?: number
}
type TaskQueryInput = Omit<TaskQuery, "limit" | "offset"> & {
  limit?: number
  offset?: number
}

interface CreateSubscriptionInput {
  subscriber_id: string
  pattern_type: "topic" | "entity" | "agent" | "status" | "context"
  pattern_value: string
  filters?: Partial<SubscriptionFilters>
  expires_at?: string
}

interface CreateNotificationInput {
  subscription_id: string
  event_type: NotificationEventType
  source_id: string
  source_type: "finding" | "task"
  source_agent_id: string
  summary: {
    title: string
    topic?: string
    severity?: FindingSeverity
    status?: string
  }
  recipient_id: string
}

function hasMeta(metadata: Record<string, string>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(metadata, key)
}

function overlayString(
  metadata: Record<string, string>,
  key: string,
  fallback: string | undefined,
): string | undefined {
  if (hasMeta(metadata, key)) {
    const value = metadata[key]
    return value === undefined || value === "" ? undefined : value
  }
  return fallback
}

function overlayJson<T>(
  metadata: Record<string, string>,
  key: string,
  fallback: T | undefined,
): T | undefined {
  if (!hasMeta(metadata, key)) return fallback
  const raw = metadata[key]
  if (raw === undefined || raw === "") return undefined
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function overlayNumber(
  metadata: Record<string, string>,
  key: string,
  fallback: number | undefined,
): number | undefined {
  if (!hasMeta(metadata, key)) return fallback
  const raw = metadata[key]
  if (raw === undefined || raw === "") return undefined
  const parsed = Number(raw)
  return Number.isFinite(parsed) ? parsed : fallback
}

function contentObject<T>(doc: StoredDocument<unknown>): T {
  return (doc.content ?? {}) as T
}

export class YamsBlackboard {
  readonly instanceId: string
  readonly store: BlackboardDocumentStore
  readonly defaultScope: "session" | "persistent"
  readonly workspaceCwd?: string

  constructor(rpc: BlackboardRpc, options: YamsBlackboardOptions = {}) {
    this.instanceId = options.instanceId ?? randomUUID()
    this.defaultScope = options.defaultScope ?? "persistent"
    this.workspaceCwd = options.workspaceCwd
    this.store = new BlackboardDocumentStore(rpc, this.instanceId)
  }

  private genId(prefix: string): string {
    return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  }

  private nowISO(): string {
    return this.store.now()
  }

  // ===========================================================================
  // Entity mapping (immutable content + mutable metadata overlay)
  // ===========================================================================

  private toAgent(doc: StoredDocument<unknown>): AgentCard {
    const content = contentObject<Partial<AgentCard>>(doc)
    const meta = doc.metadata
    return {
      ...content,
      id: content.id ?? metadataValue(meta, META.id) ?? "",
      name: overlayString(meta, "bb_name", content.name) ?? "",
      capabilities:
        overlayJson<string[]>(meta, "bb_capabilities", content.capabilities) ?? [],
      version: overlayString(meta, "bb_version", content.version),
      registered_at:
        overlayString(meta, "bb_registered_at", content.registered_at) ?? this.nowISO(),
      status:
        (overlayString(meta, META.status, content.status) as AgentCard["status"]) ??
        "active",
    }
  }

  private toFinding(doc: StoredDocument<unknown>): Finding {
    const content = contentObject<Partial<Finding>>(doc)
    const meta = doc.metadata
    return {
      ...content,
      id: content.id ?? metadataValue(meta, META.id) ?? "",
      agent_id: content.agent_id ?? "",
      topic: content.topic ?? "other",
      title: content.title ?? "",
      content: content.content ?? "",
      confidence: content.confidence ?? 0.8,
      status:
        (overlayString(meta, META.status, content.status) as Finding["status"]) ??
        "published",
      scope:
        (overlayString(meta, "bb_scope", content.scope) as Finding["scope"]) ??
        "persistent",
      session_id: overlayString(meta, "bb_session_id", content.session_id),
      created_at: content.created_at ?? metadataValue(meta, META.createdAt),
      updated_at: overlayString(meta, META.updatedAt, content.updated_at),
      acknowledged_by: overlayString(meta, "bb_acknowledged_by", content.acknowledged_by),
      acknowledged_at: overlayString(meta, "bb_acknowledged_at", content.acknowledged_at),
      resolved_by: overlayString(meta, "bb_resolved_by", content.resolved_by),
      resolved_at: overlayString(meta, "bb_resolved_at", content.resolved_at),
      resolution: overlayString(meta, "bb_resolution", content.resolution),
    }
  }

  private toTask(doc: StoredDocument<unknown>): Task {
    const content = contentObject<Partial<Task>>(doc)
    const meta = doc.metadata
    return {
      ...content,
      id: content.id ?? metadataValue(meta, META.id) ?? "",
      title: content.title ?? "",
      type: content.type ?? "analysis",
      priority: content.priority ?? 2,
      status:
        (overlayString(meta, META.status, content.status) as Task["status"]) ??
        "pending",
      created_by: content.created_by ?? "",
      assigned_to: overlayString(meta, "bb_assigned_to", content.assigned_to),
      claimed_at: overlayString(meta, "bb_claimed_at", content.claimed_at),
      findings: overlayJson<string[]>(meta, "bb_findings", content.findings),
      artifacts: overlayJson<Artifact[]>(meta, "bb_artifacts", content.artifacts),
      error: overlayString(meta, "bb_error", content.error),
      retry_count: overlayNumber(meta, "bb_retry_count", content.retry_count),
      created_at: content.created_at ?? metadataValue(meta, META.createdAt),
      updated_at: overlayString(meta, META.updatedAt, content.updated_at),
      completed_at: overlayString(meta, "bb_completed_at", content.completed_at),
    }
  }

  private toContext(doc: StoredDocument<unknown>): Context {
    const content = contentObject<Partial<Context>>(doc)
    const meta = doc.metadata
    return {
      ...content,
      id: content.id ?? metadataValue(meta, META.id) ?? "",
      name: content.name ?? "",
      findings: overlayJson<string[]>(meta, "bb_findings", content.findings) ?? [],
      tasks: overlayJson<string[]>(meta, "bb_tasks", content.tasks) ?? [],
      agents: overlayJson<string[]>(meta, "bb_agents", content.agents) ?? [],
      status:
        (overlayString(meta, META.status, content.status) as Context["status"]) ??
        "active",
      summary: overlayString(meta, "bb_summary", content.summary),
      key_findings: overlayJson<string[]>(
        meta,
        "bb_key_findings",
        content.key_findings,
      ),
      created_at: content.created_at ?? metadataValue(meta, META.createdAt),
      updated_at: overlayString(meta, META.updatedAt, content.updated_at),
    }
  }

  private toSubscription(doc: StoredDocument<unknown>): Subscription {
    const content = contentObject<Partial<Subscription>>(doc)
    const meta = doc.metadata
    return {
      ...content,
      id: content.id ?? metadataValue(meta, META.id) ?? "",
      subscriber_id: content.subscriber_id ?? "",
      pattern_type: content.pattern_type ?? "topic",
      pattern_value: content.pattern_value ?? "",
      filters: content.filters,
      created_at: content.created_at ?? metadataValue(meta, META.createdAt) ?? this.nowISO(),
      status:
        (overlayString(meta, META.status, content.status) as Subscription["status"]) ??
        "active",
    }
  }

  private toNotification(doc: StoredDocument<unknown>): Notification {
    const content = contentObject<Partial<Notification>>(doc)
    const meta = doc.metadata
    return {
      ...content,
      id: content.id ?? metadataValue(meta, META.id) ?? "",
      subscription_id: content.subscription_id ?? "",
      event_type: content.event_type ?? "finding_updated",
      source_id: content.source_id ?? "",
      source_type: content.source_type ?? "finding",
      source_agent_id: content.source_agent_id ?? "",
      summary: content.summary ?? { title: "" },
      recipient_id: content.recipient_id ?? "",
      created_at: content.created_at ?? metadataValue(meta, META.createdAt) ?? this.nowISO(),
      read_at: overlayString(meta, "bb_read_at", content.read_at),
      status:
        (overlayString(meta, META.status, content.status) as Notification["status"]) ??
        "unread",
    }
  }

  // ===========================================================================
  // Agent management
  // ===========================================================================

  async registerAgent(agent: RegisterAgentInput): Promise<AgentCard> {
    let existing = await this.store.readById<unknown>("agent", agent.id)
    const now = this.nowISO()
    const status = agent.status || "active"
    if (!existing) {
      const content: AgentCard = {
        ...agent,
        status,
        registered_at: now,
      }
      try {
        const created = await this.store.createDocument({
          kind: "agent",
          id: agent.id,
          content: { kind: "agent", ...content },
          status,
          metadata: {
            bb_name: agent.name,
            bb_capabilities: JSON.stringify(agent.capabilities),
            bb_version: agent.version,
            bb_registered_at: now,
          },
          tags: [
            "agent",
            ...agent.capabilities.map((capability) => `capability:${capability}`),
          ],
        })
        return this.toAgent(created)
      } catch (error) {
        if (
          !(error instanceof DaemonError && error.code === DaemonErrorCode.Conflict)
        ) {
          throw error
        }
        existing = await this.store.readById<unknown>("agent", agent.id)
        if (!existing) throw error
      }
    }
    if (!existing) {
      throw new DaemonError({
        code: DaemonErrorCode.InternalError,
        message: `Agent ${agent.id} could not be registered`,
      })
    }

    const updated = await this.store.mutate(existing, (current) => {
      const previous = this.toAgent(current)
      const nextCapabilities = agent.capabilities
      const capabilityTags = (caps: string[]) =>
        caps.map((capability) => `capability:${capability}`)
      const targetTags = new Set(current.tags)
      for (const tag of capabilityTags(previous.capabilities)) targetTags.delete(tag)
      for (const tag of capabilityTags(nextCapabilities)) targetTags.add(tag)
      const mutation: DocumentMutation = {
        metadata: {
          bb_name: agent.name,
          bb_capabilities: JSON.stringify(nextCapabilities),
          bb_version: agent.version,
          bb_registered_at: now,
          [META.status]: status,
        },
        removeTags: capabilityTags(previous.capabilities).filter(
          (tag) => !targetTags.has(tag),
        ),
        addTags: capabilityTags(nextCapabilities).filter(
          (tag) => !current.tags.includes(tag),
        ),
      }
      if (previous.status !== status) {
        mutation.addTags = [
          ...(mutation.addTags ?? []),
          statusTag(status),
        ]
        mutation.removeTags = [
          ...(mutation.removeTags ?? []),
          statusTag(previous.status),
        ]
      }
      return mutation
    })
    return updated ? this.toAgent(updated) : this.toAgent(existing)
  }

  async getAgent(agentId: string): Promise<AgentCard | null> {
    const doc = await this.store.readById<unknown>("agent", agentId)
    return doc ? this.toAgent(doc) : null
  }

  async listAgents(opts?: { instance_id?: string }): Promise<AgentCard[]> {
    const tags = opts?.instance_id ? [`inst:${opts.instance_id}`] : []
    const result = await this.store.listHydrated<unknown>({
      kind: "agent",
      tags,
      limit: 100,
    })
    return result.documents.map((doc) => this.toAgent(doc))
  }

  async updateAgentStatus(agentId: string, status: AgentCard["status"]): Promise<void> {
    const doc = await this.store.readById<unknown>("agent", agentId)
    if (!doc) return
    await this.store.mutate(doc, (current) => {
      const previous = this.toAgent(current)
      return {
        metadata: { [META.status]: status },
        addTags: [statusTag(status)],
        removeTags: [statusTag(previous.status)],
      }
    })
  }

  // ===========================================================================
  // Finding management
  // ===========================================================================

  async postFinding(input: PostFindingInput): Promise<Finding> {
    const id = this.genId("f")
    const now = this.nowISO()
    const status = input.status ?? "published"
    const scope = input.scope ?? this.defaultScope
    const confidence = input.confidence ?? 0.8
    const finding: Finding = {
      ...input,
      id,
      confidence,
      status,
      scope,
      created_at: now,
      updated_at: now,
    }

    const tags: string[] = [
      "finding",
      `agent:${finding.agent_id}`,
      `topic:${finding.topic}`,
      `scope:${scope}`,
      statusTag(status),
    ]
    if (finding.severity) tags.push(`severity:${finding.severity}`)
    if (finding.context_id) tags.push(`ctx:${finding.context_id}`)
    if (finding.session_id) tags.push(`session:${finding.session_id}`)

    const created = await this.store.createDocument({
      kind: "finding",
      id,
      content: { kind: "finding", ...finding },
      status,
      ttlSeconds: finding.ttl,
      metadata: {
        bb_topic: finding.topic,
        bb_agent_id: finding.agent_id,
        bb_scope: scope,
        bb_severity: finding.severity,
        bb_context_id: finding.context_id,
        bb_session_id: finding.session_id,
      },
      tags,
    })
    const result = this.toFinding(created)
    await this.triggerNotifications({
      event_type: "finding_created",
      source_id: id,
      source_type: "finding",
      source_agent_id: finding.agent_id,
      topic: finding.topic,
      severity: finding.severity,
      confidence: finding.confidence,
      status: finding.status,
      context_id: finding.context_id,
      title: finding.title,
    })
    return result
  }

  async getFinding(findingId: string): Promise<Finding | null> {
    const doc = await this.store.readById<unknown>("finding", findingId)
    return doc ? this.toFinding(doc) : null
  }

  async queryFindings(query: FindingQueryInput): Promise<Finding[]> {
    const tags: string[] = []
    if (query.instance_id) tags.push(`inst:${query.instance_id}`)
    if (query.topic) tags.push(`topic:${query.topic}`)
    if (query.agent_id) tags.push(`agent:${query.agent_id}`)
    if (query.scope) tags.push(`scope:${query.scope}`)
    if (query.status) tags.push(statusTag(query.status))
    if (query.context_id) tags.push(`ctx:${query.context_id}`)
    if (query.severity?.length === 1 && query.severity[0]) {
      tags.push(`severity:${query.severity[0]}`)
    }
    const limit = query.limit ?? 20
    const offset = query.offset ?? 0
    const needsClientFilter =
      (query.severity?.length ?? 0) > 1 || query.min_confidence !== undefined
    if (!needsClientFilter) {
      const result = await this.store.listHydrated<unknown>({
        kind: "finding",
        tags,
        limit,
        offset,
      })
      return result.documents.map((doc) => this.toFinding(doc))
    }

    const allowed = query.severity?.length ? new Set(query.severity) : undefined
    const minConfidence = query.min_confidence
    const matches = (finding: Finding): boolean => {
      if (
        allowed &&
        (finding.severity === undefined || !allowed.has(finding.severity))
      ) {
        return false
      }
      if (minConfidence !== undefined && finding.confidence < minConfidence) {
        return false
      }
      return true
    }

    const target = offset + limit
    const collected: Finding[] = []
    const pageSize = Math.max(100, limit)
    let nextOffset = 0
    for (;;) {
      const page = await this.store.listHydrated<unknown>({
        kind: "finding",
        tags,
        limit: pageSize,
        offset: nextOffset,
      })
      if (page.documents.length === 0) break
      for (const doc of page.documents) {
        const finding = this.toFinding(doc)
        if (matches(finding)) collected.push(finding)
        if (collected.length >= target) break
      }
      if (collected.length >= target) break
      nextOffset += pageSize
      if (nextOffset >= page.totalCount) break
    }
    return collected.slice(offset, offset + limit)
  }

  async searchFindings(
    query: string,
    opts?: { topic?: string; limit?: number; instance_id?: string },
  ): Promise<Finding[]> {
    const tags = ["finding"]
    if (opts?.instance_id) tags.push(`inst:${opts.instance_id}`)
    if (opts?.topic) tags.push(`topic:${opts.topic}`)
    const docs = await this.store.search<unknown>({
      text: query,
      tags,
      limit: opts?.limit ?? 10,
    })
    return docs
      .filter((doc) => this.kindOf(doc) === "finding")
      .map((doc) => this.toFinding(doc))
  }

  async acknowledgeFinding(findingId: string, agentId: string): Promise<void> {
    const doc = await this.store.readById<unknown>("finding", findingId)
    if (!doc) return
    const now = this.nowISO()
    await this.store.mutate(doc, (current) => {
      const finding = this.toFinding(current)
      return {
        metadata: {
          [META.status]: "acknowledged",
          bb_acknowledged_by: agentId,
          bb_acknowledged_at: now,
          bb_updated_at: now,
        },
        addTags: [statusTag("acknowledged")],
        removeTags: [statusTag(finding.status)],
      }
    })
  }

  async resolveFinding(
    findingId: string,
    resolvedBy: string,
    resolution: string,
  ): Promise<void> {
    const doc = await this.store.readById<unknown>("finding", findingId)
    if (!doc) return
    const now = this.nowISO()
    const updated = await this.store.mutate(doc, (current) => {
      const finding = this.toFinding(current)
      return {
        metadata: {
          [META.status]: "resolved",
          bb_resolved_by: resolvedBy,
          bb_resolved_at: now,
          bb_resolution: resolution,
          bb_updated_at: now,
        },
        addTags: [statusTag("resolved")],
        removeTags: [statusTag(finding.status)],
      }
    })
    if (updated) {
      const finding = this.toFinding(updated)
      await this.triggerNotifications({
        event_type: "finding_resolved",
        source_id: findingId,
        source_type: "finding",
        source_agent_id: resolvedBy,
        topic: finding.topic,
        severity: finding.severity,
        confidence: finding.confidence,
        status: "resolved",
        context_id: finding.context_id,
        title: finding.title,
      })
    }
  }

  // ===========================================================================
  // Task management
  // ===========================================================================

  async createTask(input: CreateTaskInput): Promise<Task> {
    const id = this.genId("t")
    const now = this.nowISO()
    const status = "pending"
    const priority = input.priority ?? 2
    const task: Task = {
      ...input,
      id,
      status,
      priority,
      created_at: now,
      updated_at: now,
    }
    const tags: string[] = [
      "task",
      `type:${task.type}`,
      statusTag(status),
      `priority:${priority}`,
      `creator:${task.created_by}`,
    ]
    if (task.context_id) tags.push(`ctx:${task.context_id}`)

    const created = await this.store.createDocument({
      kind: "task",
      id,
      content: { kind: "task", ...task },
      status,
      metadata: {
        bb_title: task.title,
        bb_type: task.type,
        bb_priority: String(priority),
        bb_created_by: task.created_by,
        bb_context_id: task.context_id,
      },
      tags,
    })
    const result = this.toTask(created)
    await this.triggerNotifications({
      event_type: "task_created",
      source_id: id,
      source_type: "task",
      source_agent_id: task.created_by,
      status: task.status,
      context_id: task.context_id,
      title: task.title,
    })
    return result
  }

  async getTask(taskId: string): Promise<Task | null> {
    const doc = await this.store.readById<unknown>("task", taskId)
    return doc ? this.toTask(doc) : null
  }

  async queryTasks(query: TaskQueryInput): Promise<Task[]> {
    const tags: string[] = []
    if (query.instance_id) tags.push(`inst:${query.instance_id}`)
    if (query.type) tags.push(`type:${query.type}`)
    if (query.status) tags.push(statusTag(query.status))
    if (query.priority !== undefined) tags.push(`priority:${query.priority}`)
    if (query.created_by) tags.push(`creator:${query.created_by}`)
    if (query.assigned_to) tags.push(`assignee:${query.assigned_to}`)
    if (query.context_id) tags.push(`ctx:${query.context_id}`)
    const limit = query.limit ?? 20
    const offset = query.offset ?? 0
    const result = await this.store.listHydrated<unknown>({
      kind: "task",
      tags,
      limit,
      offset,
    })
    return result.documents.map((doc) => this.toTask(doc))
  }

  async getReadyTasks(agentCapabilities?: string[]): Promise<Task[]> {
    const pending = await this.queryTasks({ status: "pending", limit: 100, offset: 0 })
    const ready: Task[] = []
    for (const task of pending) {
      if (task.depends_on?.length) {
        const deps = await Promise.all(task.depends_on.map((id) => this.getTask(id)))
        if (!deps.every((dep) => dep?.status === "completed")) continue
      }
      ready.push(task)
    }
    if (agentCapabilities?.length) {
      const caps = new Set(agentCapabilities)
      return ready
        .filter((task) => caps.has(task.type))
        .sort((a, b) => (a.priority ?? 2) - (b.priority ?? 2))
    }
    return ready.sort((a, b) => (a.priority ?? 2) - (b.priority ?? 2))
  }

  async claimTask(taskId: string, agentId: string): Promise<Task | null> {
    const doc = await this.store.readById<unknown>("task", taskId)
    if (!doc) return null
    const now = this.nowISO()
    const updated = await this.store.mutate(doc, (current) => {
      const task = this.toTask(current)
      if (task.status !== "pending") return null
      const addTags = [statusTag("claimed"), `assignee:${agentId}`]
      const removeTags = [statusTag(task.status)]
      if (task.assigned_to) removeTags.push(`assignee:${task.assigned_to}`)
      return {
        metadata: {
          [META.status]: "claimed",
          bb_assigned_to: agentId,
          bb_claimed_at: now,
          bb_updated_at: now,
        },
        addTags,
        removeTags,
      }
    })
    if (!updated) return null
    const task = this.toTask(updated)
    await this.triggerNotifications({
      event_type: "task_claimed",
      source_id: taskId,
      source_type: "task",
      source_agent_id: agentId,
      status: task.status,
      context_id: task.context_id,
      title: task.title,
    })
    return task
  }

  async updateTask(
    taskId: string,
    updates: Partial<Pick<Task, "status" | "error" | "findings" | "artifacts">>,
  ): Promise<Task | null> {
    const doc = await this.store.readById<unknown>("task", taskId)
    if (!doc) return null
    const now = this.nowISO()
    let statusChanged = false
    let eventType: NotificationEventType = "task_updated"
    const updated = await this.store.mutate(doc, (current) => {
      statusChanged = false
      eventType = "task_updated"
      const task = this.toTask(current)
      const metadata: Record<string, string | undefined> = {}
      const addTags: string[] = []
      const removeTags: string[] = []
      if (updates.status !== undefined) {
        metadata[META.status] = updates.status
        if (updates.status !== task.status) {
          statusChanged = true
          addTags.push(statusTag(updates.status))
          removeTags.push(statusTag(task.status))
          if (updates.status === "completed") {
            metadata.bb_completed_at = now
            eventType = "task_completed"
          }
        }
      }
      if (updates.error !== undefined) metadata.bb_error = updates.error
      if (updates.findings !== undefined) {
        metadata.bb_findings = JSON.stringify(updates.findings ?? [])
      }
      if (updates.artifacts !== undefined) {
        metadata.bb_artifacts = JSON.stringify(updates.artifacts ?? [])
      }
      metadata.bb_updated_at = now
      return { metadata, addTags, removeTags }
    })
    if (!updated) return null
    const task = this.toTask(updated)
    if (statusChanged && updates.status !== undefined) {
      await this.triggerNotifications({
        event_type: eventType,
        source_id: taskId,
        source_type: "task",
        source_agent_id: task.assigned_to || task.created_by,
        status: task.status,
        context_id: task.context_id,
        title: task.title,
      })
    }
    return task
  }

  async completeTask(
    taskId: string,
    results?: { findings?: string[]; artifacts?: Task["artifacts"] },
  ): Promise<Task | null> {
    return this.updateTask(taskId, {
      status: "completed",
      findings: results?.findings,
      artifacts: results?.artifacts,
    })
  }

  async failTask(taskId: string, error: string): Promise<Task | null> {
    return this.updateTask(taskId, { status: "failed", error })
  }

  // ===========================================================================
  // Context management
  // ===========================================================================

  async createContext(id: string, name: string, description?: string): Promise<Context> {
    const now = this.nowISO()
    const context: Context = {
      id,
      name,
      description,
      findings: [],
      tasks: [],
      agents: [],
      status: "active",
      created_at: now,
      updated_at: now,
    }
    const created = await this.store.createDocument({
      kind: "context",
      id,
      content: { kind: "context", ...context },
      status: "active",
      metadata: {
        bb_name: name,
        bb_description: description,
        bb_findings: "[]",
        bb_tasks: "[]",
        bb_agents: "[]",
      },
      tags: ["context", statusTag("active")],
    })
    return this.toContext(created)
  }

  async getContext(contextId: string): Promise<Context | null> {
    const doc = await this.store.readById<unknown>("context", contextId)
    return doc ? this.toContext(doc) : null
  }

  async updateContext(
    contextId: string,
    updates: Partial<Pick<Context, "status" | "summary" | "findings" | "tasks" | "agents" | "key_findings">>,
  ): Promise<Context | null> {
    const doc = await this.store.readById<unknown>("context", contextId)
    if (!doc) return null
    const updated = await this.store.mutate(doc, (current) => {
      const context = this.toContext(current)
      const metadata: Record<string, string | undefined> = {
        bb_updated_at: this.nowISO(),
      }
      const addTags: string[] = []
      const removeTags: string[] = []
      if (updates.status !== undefined) {
        metadata[META.status] = updates.status
        addTags.push(statusTag(updates.status))
        removeTags.push(statusTag(context.status))
      }
      if (updates.summary !== undefined) metadata.bb_summary = updates.summary
      if (updates.findings !== undefined) metadata.bb_findings = JSON.stringify(updates.findings)
      if (updates.tasks !== undefined) metadata.bb_tasks = JSON.stringify(updates.tasks)
      if (updates.agents !== undefined) metadata.bb_agents = JSON.stringify(updates.agents)
      if (updates.key_findings !== undefined) {
        metadata.bb_key_findings = JSON.stringify(updates.key_findings)
      }
      return { metadata, addTags, removeTags }
    })
    return updated ? this.toContext(updated) : null
  }

  async getContextSummary(contextId: string): Promise<string> {
    const findings = await this.queryFindings({ context_id: contextId, limit: 100, offset: 0 })
    const tasks = await this.queryTasks({ context_id: contextId, limit: 100, offset: 0 })
    const agents = await this.listAgents()

    const activeAgents = agents.filter((agent) => agent.status === "active")
    const highSeverity = findings.filter(
      (finding) => finding.severity === "high" || finding.severity === "critical",
    )
    const unresolved = findings.filter((finding) => finding.status !== "resolved")
    const activeTasks = tasks.filter(
      (task) => task.status === "working" || task.status === "claimed",
    )
    const blockedTasks = tasks.filter((task) => task.status === "blocked")

    const recentFindings = [
      ...highSeverity,
      ...unresolved.filter(
        (finding) => finding.severity !== "high" && finding.severity !== "critical",
      ),
    ].slice(0, 10)

    const findingDetails = recentFindings
      .map((finding) => {
        const truncated =
          finding.content.length > 300
            ? `${finding.content.slice(0, 300)}...`
            : finding.content
        return `#### [${finding.severity?.toUpperCase() || "INFO"}] ${finding.title}
- Agent: ${finding.agent_id} | Confidence: ${finding.confidence.toFixed(2)} | Status: ${finding.status}
${truncated}`
      })
      .join("\n\n")

    const taskDetails = activeTasks
      .slice(0, 5)
      .map((task) => {
        const desc = task.description
          ? task.description.length > 200
            ? `${task.description.slice(0, 200)}...`
            : task.description
          : ""
        return `- [${task.status.toUpperCase()}] ${task.title} (assigned: ${task.assigned_to || "unassigned"})${desc ? `\n  ${desc}` : ""}`
      })
      .join("\n")

    return `## Blackboard Summary (Context: ${contextId})

### Agents Active (${activeAgents.length})
${activeAgents.map((agent) => `- ${agent.id}: ${agent.capabilities.join(", ")}`).join("\n") || "- None"}

### Key Findings (${findings.length} total, ${unresolved.length} unresolved)
${findingDetails || "- None"}
${findings.length > 10 ? `\n- ... and ${findings.length - 10} more findings` : ""}

### Tasks
${taskDetails || "- No active tasks"}
${blockedTasks.length ? `\n**Blocked (${blockedTasks.length}):**\n${blockedTasks.map((task) => `- ${task.title}`).join("\n")}` : ""}

### Unresolved Issues
${unresolved.length ? `- ${unresolved.length} findings need resolution` : "- All findings resolved"}
${blockedTasks.length ? `- ${blockedTasks.length} tasks blocked` : ""}
`
  }

  async getContextSummaryWithManifest(contextId: string): Promise<{
    markdown: string
    manifest: CompactionManifest
  }> {
    const findings = await this.queryFindings({ context_id: contextId, limit: 100, offset: 0 })
    const tasks = await this.queryTasks({ context_id: contextId, limit: 100, offset: 0 })
    const agents = await this.listAgents()
    const activeAgents = agents.filter((agent) => agent.status === "active")
    const unresolved = findings.filter((finding) => finding.status !== "resolved")
    const activeTasks = tasks.filter(
      (task) => task.status === "working" || task.status === "claimed",
    )
    const blockedTasks = tasks.filter((task) => task.status === "blocked")

    const manifest: CompactionManifest = {
      contextId,
      timestamp: this.nowISO(),
      findingIds: findings.map((finding) => ({
        id: finding.id || "",
        topic: finding.topic,
        severity: finding.severity,
        status: finding.status,
        confidence: finding.confidence,
      })),
      taskIds: tasks.map((task) => ({
        id: task.id || "",
        type: task.type,
        status: task.status,
        priority: task.priority ?? 2,
      })),
      agentIds: activeAgents.map((agent) => agent.id),
      stats: {
        totalFindings: findings.length,
        unresolvedFindings: unresolved.length,
        activeTasks: activeTasks.length,
        blockedTasks: blockedTasks.length,
      },
    }

    try {
      const manifestId = this.genId("manifest")
      await this.store.createDocument({
        kind: "manifest",
        id: manifestId,
        content: manifest,
        status: "published",
        metadata: { bb_context_id: contextId },
        tags: ["manifest", `ctx:${contextId}`, "scope:persistent"],
        path: `blackboard/contexts/${encodeURIComponent(contextId)}/${manifestId}.json`,
      })
    } catch {
      // Compaction summary must still return if manifest persistence fails.
    }

    return {
      markdown: await this.getContextSummary(contextId),
      manifest,
    }
  }

  async getCompactionManifest(contextId: string): Promise<CompactionManifest | null> {
    const result = await this.store.listHydrated<CompactionManifest>({
      kind: "manifest",
      tags: [`ctx:${contextId}`],
      limit: 10,
    })
    if (result.documents.length === 0) return null
    const sorted = [...result.documents].sort((a, b) => {
      const at = Date.parse(String(a.content.timestamp ?? "")) || 0
      const bt = Date.parse(String(b.content.timestamp ?? "")) || 0
      return bt - at
    })
    return sorted[0]?.content ?? null
  }

  async hydrateFromManifest(manifest: CompactionManifest): Promise<{
    findings: Finding[]
    tasks: Task[]
  }> {
    const [findingResults, taskResults] = await Promise.all([
      Promise.all(manifest.findingIds.map((entry) => this.getFinding(entry.id).catch(() => null))),
      Promise.all(manifest.taskIds.map((entry) => this.getTask(entry.id).catch(() => null))),
    ])
    return {
      findings: findingResults.filter((finding): finding is Finding => finding !== null),
      tasks: taskResults.filter((task): task is Task => task !== null),
    }
  }

  async archiveSessionFindings(sessionName: string): Promise<void> {
    const result = await this.store.listHydrated<unknown>({
      kind: "finding",
      tags: ["scope:session", this.store.instanceTag, `session:${sessionName}`],
      limit: 1000,
    })
    const date = this.nowISO().split("T")[0] ?? this.nowISO()
    for (const stored of result.documents) {
      try {
        const finding = this.toFinding(stored)
        if (finding.scope !== "session" || finding.session_id !== sessionName) continue
        const doc = await this.store.readById<unknown>("finding", finding.id)
        if (!doc) continue
        await this.store.mutate(doc, (current) => {
          const fresh = this.toFinding(current)
          if (fresh.scope !== "session" || fresh.session_id !== sessionName) return null
          return {
            metadata: {
              [`archived:${sessionName}`]: "true",
              bb_scope: "persistent",
              bb_updated_at: this.nowISO(),
            },
            addTags: [
              `archived:${sessionName}`,
              `archived_at:${date}`,
              "scope:persistent",
            ],
            removeTags: ["scope:session"],
          }
        })
      } catch {
        // Continue archiving other findings.
      }
    }
  }

  // ===========================================================================
  // Search / grep / graph
  // ===========================================================================

  async searchTasks(
    query: string,
    opts?: { type?: string; limit?: number; instance_id?: string },
  ): Promise<Task[]> {
    const tags = ["task"]
    if (opts?.instance_id) tags.push(`inst:${opts.instance_id}`)
    if (opts?.type) tags.push(`type:${opts.type}`)
    const docs = await this.store.search<unknown>({
      text: query,
      tags,
      limit: opts?.limit ?? 10,
    })
    return docs
      .filter((doc) => this.kindOf(doc) === "task")
      .map((doc) => this.toTask(doc))
  }

  async search(
    query: string,
    opts?: { limit?: number; instance_id?: string },
  ): Promise<{ findings: Finding[]; tasks: Task[] }> {
    const limit = opts?.limit ?? 20
    const instanceTags = opts?.instance_id ? [`inst:${opts.instance_id}`] : []
    const [findingDocs, taskDocs] = await Promise.all([
      this.store.search<unknown>({
        text: query,
        tags: ["finding", ...instanceTags],
        limit,
      }),
      this.store.search<unknown>({
        text: query,
        tags: ["task", ...instanceTags],
        limit,
      }),
    ])
    return {
      findings: findingDocs
        .filter((doc) => this.kindOf(doc) === "finding")
        .map((doc) => this.toFinding(doc)),
      tasks: taskDocs
        .filter((doc) => this.kindOf(doc) === "task")
        .map((doc) => this.toTask(doc)),
    }
  }

  async grep(
    pattern: string,
    opts?: { entity?: "finding" | "task"; limit?: number; instance_id?: string },
  ): Promise<Array<{ name: string; matches: string[] }>> {
    const limit = opts?.limit ?? 50
    const baseTags: string[] = []
    if (opts?.instance_id) baseTags.push(`inst:${opts.instance_id}`)
    const entities: Array<"finding" | "task"> = opts?.entity
      ? [opts.entity]
      : ["finding", "task"]
    const byFile = new Map<string, Array<{ line: number; text: string }>>()

    for (const entity of entities) {
      const response = await this.store.rpc.grepDocuments({
        pattern,
        filterTags: [entity, ...baseTags],
        matchAllTags: true,
        maxMatches: limit,
        resultLimit: limit,
        showLineNumbers: true,
        showFilename: true,
        regexOnly: true,
        recursive: true,
      })
      for (const match of response.matches) {
        const text = Buffer.from(match.line).toString("utf8").replace(/\r$/, "")
        const entries = byFile.get(match.file) ?? []
        entries.push({ line: Number(match.lineNumber), text })
        byFile.set(match.file, entries)
      }
    }

    const output: Array<{ name: string; matches: string[] }> = []
    for (const [name, entries] of byFile) {
      entries.sort((a, b) => a.line - b.line)
      output.push({ name, matches: entries.map((entry) => entry.text) })
    }
    return output.slice(0, limit)
  }

  private isBlackboardIdCandidate(ref: string): boolean {
    if (!ref) return false
    if (/^[0-9a-f]{64}$/i.test(ref)) return false
    if (ref.includes("/") || ref.includes("\\")) return false
    if (ref.includes(":")) return false
    return true
  }

  private isKgNodeKey(ref: string): boolean {
    if (!ref) return false
    const colon = ref.indexOf(":")
    if (colon <= 0 || colon === ref.length - 1) return false
    const prefix = ref.slice(0, colon)
    if (prefix.includes("/") || prefix.includes("\\")) return false
    // Exclude Windows drive forms like C:foo.
    if (prefix.length === 1 && /^[A-Za-z]$/.test(prefix)) return false
    return true
  }

  async resolveEntityHash(ref: string): Promise<string | null> {
    if (/^[0-9a-f]{64}$/i.test(ref)) return ref.toLowerCase()
    if (ref.startsWith("doc:") && /^[0-9a-f]{64}$/i.test(ref.slice(4))) {
      return ref.slice(4).toLowerCase()
    }
    if (!this.isBlackboardIdCandidate(ref)) return null
    return this.store.resolveBlackboardHashById(ref)
  }

  async linkEntities(input: {
    src: string
    dst: string
    relation: string
    weight?: number
    note?: string
    properties?: Record<string, string>
  }) {
    let src = input.src
    let dst = input.dst
    if (this.isBlackboardIdCandidate(src)) {
      src = (await this.store.resolveBlackboardHashById(src)) ?? src
    }
    if (this.isBlackboardIdCandidate(dst)) {
      dst = (await this.store.resolveBlackboardHashById(dst)) ?? dst
    }
    const properties = { ...(input.properties ?? {}) }
    if (properties.ns !== undefined && properties.ns !== "" && properties.ns !== BLACKBOARD_GRAPH_NS) {
      throw new Error(
        `Link properties.ns '${properties.ns}' conflicts with plugin namespace '${BLACKBOARD_GRAPH_NS}'`,
      )
    }
    delete properties.ns
    let note = input.note ?? ""
    if (properties.note !== undefined) {
      if (input.note !== undefined && properties.note !== input.note) {
        throw new Error("Link properties.note conflicts with the note argument")
      }
      note = properties.note
      delete properties.note
    }
    return this.store.rpc.graphLink({
      src,
      dst,
      relation: input.relation,
      weight: input.weight ?? 1,
      ns: BLACKBOARD_GRAPH_NS,
      note,
      properties: Object.keys(properties).length > 0 ? properties : undefined,
      cwd: this.workspaceCwd ?? "",
    })
  }

  async unlinkEntities(input: {
    src: string
    dst: string
    relation: string
    dryRun?: boolean
  }) {
    let src = input.src
    let dst = input.dst
    if (this.isBlackboardIdCandidate(src)) {
      src = (await this.store.resolveBlackboardHashById(src)) ?? src
    }
    if (this.isBlackboardIdCandidate(dst)) {
      dst = (await this.store.resolveBlackboardHashById(dst)) ?? dst
    }
    return this.store.rpc.graphUnlink({
      src,
      dst,
      relation: input.relation,
      ns: BLACKBOARD_GRAPH_NS,
      dryRun: input.dryRun ?? false,
      cwd: this.workspaceCwd ?? "",
    })
  }

  async getConnections(
    entityPath: string,
    depth = 2,
  ): Promise<{ nodes: Array<Record<string, unknown>>; edges: Array<Record<string, unknown>> }> {
    try {
      const hash = await this.resolveEntityHash(entityPath)
      const query = {
        documentHash: hash ?? "",
        documentName:
          hash === null && !this.isKgNodeKey(entityPath) ? entityPath : "",
        nodeKey: hash === null && this.isKgNodeKey(entityPath) ? entityPath : "",
        maxDepth: depth,
        maxResults: 100,
        includeEdgeProperties: true,
        includeNodeProperties: true,
        hydrateFully: true,
      }
      const response = await this.store.rpc.graphQuery(query)
      const nodes = response.connectedNodes.map((node) => ({
        node_id: Number(node.nodeId),
        node_key: node.nodeKey,
        label: node.label,
        type: node.type,
        document_hash: node.documentHash,
        document_path: node.documentPath,
        snapshot_id: node.snapshotId,
        distance: node.distance,
        properties: node.properties,
      }))
      const edges = response.edges.map((edge) => ({
        edge_id: Number(edge.edgeId),
        src_node_id: Number(edge.srcNodeId),
        dst_node_id: Number(edge.dstNodeId),
        relation: edge.relation,
        weight: edge.weight,
        properties: edge.properties,
      }))
      return { nodes, edges }
    } catch {
      return { nodes: [], edges: [] }
    }
  }

  // ===========================================================================
  // Stats
  // ===========================================================================

  async getStats(): Promise<BlackboardStats> {
    const [agents, findings, tasks, contexts] = await Promise.all([
      this.listAgents(),
      this.queryFindings({ limit: 1000, offset: 0 }),
      this.queryTasks({ limit: 1000, offset: 0 }),
      this.store.countDocuments({ kind: "context" }),
    ])
    const findingsByTopic: Record<string, number> = {}
    const findingsByStatus: Record<string, number> = {}
    const findingsBySeverity: Record<string, number> = {}
    for (const finding of findings) {
      findingsByTopic[finding.topic] = (findingsByTopic[finding.topic] || 0) + 1
      findingsByStatus[finding.status] = (findingsByStatus[finding.status] || 0) + 1
      if (finding.severity) {
        findingsBySeverity[finding.severity] = (findingsBySeverity[finding.severity] || 0) + 1
      }
    }
    const tasksByStatus: Record<string, number> = {}
    const tasksByType: Record<string, number> = {}
    for (const task of tasks) {
      tasksByStatus[task.status] = (tasksByStatus[task.status] || 0) + 1
      tasksByType[task.type] = (tasksByType[task.type] || 0) + 1
    }
    return {
      agents: agents.length,
      findings: {
        total: findings.length,
        by_topic: findingsByTopic,
        by_status: findingsByStatus,
        by_severity: findingsBySeverity,
      },
      tasks: {
        total: tasks.length,
        by_status: tasksByStatus,
        by_type: tasksByType,
      },
      contexts,
    }
  }

  // ===========================================================================
  // Subscriptions & notifications
  // ===========================================================================

  async createSubscription(input: CreateSubscriptionInput): Promise<Subscription> {
    const id = this.genId("sub")
    const now = this.nowISO()
    const subscription: Subscription = {
      id,
      subscriber_id: input.subscriber_id,
      pattern_type: input.pattern_type,
      pattern_value: input.pattern_value,
      filters:
        input.filters === undefined
          ? undefined
          : {
              severity: input.filters.severity,
              min_confidence: input.filters.min_confidence,
              exclude_self: input.filters.exclude_self ?? true,
            },
      created_at: now,
      expires_at: input.expires_at,
      status: "active",
    }
    const created = await this.store.createDocument({
      kind: "subscription",
      id,
      content: { kind: "subscription", ...subscription },
      status: "active",
      metadata: {
        bb_subscriber_id: subscription.subscriber_id,
        bb_pattern_type: subscription.pattern_type,
        bb_pattern_value: subscription.pattern_value,
        bb_expires_at: subscription.expires_at,
      },
      tags: [
        "subscription",
        `subscriber:${subscription.subscriber_id}`,
        `pattern:${subscription.pattern_type}:${subscription.pattern_value}`,
      ],
    })
    return this.toSubscription(created)
  }

  async getSubscription(
    subscriberId: string,
    subscriptionId: string,
  ): Promise<Subscription | null> {
    const doc = await this.store.readById<unknown>("subscription", subscriptionId)
    if (!doc) return null
    const subscription = this.toSubscription(doc)
    return subscription.subscriber_id === subscriberId ? subscription : null
  }

  async listSubscriptions(subscriberId: string): Promise<Subscription[]> {
    const result = await this.store.listHydrated<unknown>({
      kind: "subscription",
      tags: [
        this.store.instanceTag,
        `subscriber:${subscriberId}`,
        statusTag("active"),
      ],
      limit: 500,
    })
    const now = Date.now()
    return result.documents
      .map((doc) => this.toSubscription(doc))
      .filter((subscription) => {
        if (subscription.status !== "active") return false
        if (subscription.expires_at && Date.parse(subscription.expires_at) < now) return false
        return true
      })
  }

  async cancelSubscription(
    subscriberId: string,
    subscriptionId: string,
  ): Promise<boolean> {
    const doc = await this.store.readById<unknown>("subscription", subscriptionId)
    if (!doc) return false
    const subscription = this.toSubscription(doc)
    if (subscription.subscriber_id !== subscriberId) return false
    const updated = await this.store.mutate(doc, (current) => {
      const currentSub = this.toSubscription(current)
      return {
        metadata: { [META.status]: "expired", bb_updated_at: this.nowISO() },
        addTags: [statusTag("expired")],
        removeTags: [statusTag(currentSub.status)],
      }
    })
    return updated !== null
  }

  async findMatchingSubscriptions(event: BlackboardEvent): Promise<Subscription[]> {
    const subscriptions = await this.listSubscriptionsForNotifications()
    const now = Date.now()
    return subscriptions.filter((subscription) => {
      if (subscription.status !== "active") return false
      if (subscription.expires_at && Date.parse(subscription.expires_at) < now) return false
      const excludeSelf = subscription.filters?.exclude_self !== false
      if (excludeSelf && subscription.subscriber_id === event.source_agent_id) return false
      let matches = false
      switch (subscription.pattern_type) {
        case "topic":
          matches = event.topic === subscription.pattern_value
          break
        case "agent":
          matches = event.source_agent_id === subscription.pattern_value
          break
        case "status":
          matches = event.status === subscription.pattern_value
          break
        case "context":
          matches = event.context_id === subscription.pattern_value
          break
        case "entity":
          matches = event.source_type === subscription.pattern_value
          break
      }
      if (!matches) return false
      if (subscription.filters?.severity?.length) {
        if (
          event.severity === undefined ||
          !subscription.filters.severity.includes(event.severity)
        ) {
          return false
        }
      }
      if (subscription.filters?.min_confidence !== undefined) {
        if (
          event.confidence === undefined ||
          event.confidence < subscription.filters.min_confidence
        ) {
          return false
        }
      }
      return true
    })
  }

  private async listSubscriptionsForNotifications(): Promise<Subscription[]> {
    const result = await this.store.listHydrated<unknown>({
      kind: "subscription",
      tags: [this.store.instanceTag, statusTag("active")],
      limit: 500,
    })
    return result.documents.map((doc) => this.toSubscription(doc))
  }

  async createNotification(input: CreateNotificationInput): Promise<Notification> {
    const id = this.genId("notif")
    const notification: Notification = {
      id,
      subscription_id: input.subscription_id,
      event_type: input.event_type,
      source_id: input.source_id,
      source_type: input.source_type,
      source_agent_id: input.source_agent_id,
      summary: input.summary,
      recipient_id: input.recipient_id,
      created_at: this.nowISO(),
      status: "unread",
    }
    const created = await this.store.createDocument({
      kind: "notification",
      id,
      content: { kind: "notification", ...notification },
      status: "unread",
      metadata: {
        bb_recipient_id: notification.recipient_id,
        bb_event_type: notification.event_type,
      },
      tags: [
        "notification",
        `recipient:${notification.recipient_id}`,
        `event:${notification.event_type}`,
      ],
    })
    return this.toNotification(created)
  }

  async getUnreadNotifications(recipientId: string, limit = 10): Promise<Notification[]> {
    const result = await this.store.listHydrated<unknown>({
      kind: "notification",
      tags: [this.store.instanceTag, `recipient:${recipientId}`, statusTag("unread")],
      limit,
    })
    return result.documents
      .map((doc) => this.toNotification(doc))
      .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
      .slice(0, limit)
  }

  private async updateNotificationStatus(
    recipientId: string,
    notificationId: string,
    status: Notification["status"],
    readAt?: string,
  ): Promise<boolean> {
    const doc = await this.store.readById<unknown>("notification", notificationId)
    if (!doc) return false
    const notification = this.toNotification(doc)
    if (notification.recipient_id !== recipientId) return false
    const updated = await this.store.mutate(doc, (current) => {
      const currentNotification = this.toNotification(current)
      const metadata: Record<string, string | undefined> = {
        [META.status]: status,
        bb_updated_at: this.nowISO(),
      }
      if (readAt) metadata.bb_read_at = readAt
      return {
        metadata,
        addTags: [statusTag(status)],
        removeTags: [statusTag(currentNotification.status)],
      }
    })
    return updated !== null
  }

  async markNotificationRead(recipientId: string, notificationId: string): Promise<boolean> {
    return this.updateNotificationStatus(
      recipientId,
      notificationId,
      "read",
      this.nowISO(),
    )
  }

  async markAllNotificationsRead(recipientId: string): Promise<number> {
    const unread = await this.getUnreadNotifications(recipientId, 100)
    let count = 0
    for (const notification of unread) {
      if (await this.markNotificationRead(recipientId, notification.id)) count += 1
    }
    return count
  }

  async dismissNotification(recipientId: string, notificationId: string): Promise<boolean> {
    return this.updateNotificationStatus(recipientId, notificationId, "dismissed")
  }

  async getNotificationCount(recipientId: string): Promise<{ unread: number; total: number }> {
    const [unread, total] = await Promise.all([
      this.store.countDocuments({
        kind: "notification",
        tags: [this.store.instanceTag, `recipient:${recipientId}`, statusTag("unread")],
      }),
      this.store.countDocuments({
        kind: "notification",
        tags: [this.store.instanceTag, `recipient:${recipientId}`],
      }),
    ])
    return { unread, total }
  }

  async triggerNotifications(event: BlackboardEvent): Promise<number> {
    const subscriptions = await this.findMatchingSubscriptions(event)
    let created = 0
    for (const subscription of subscriptions) {
      try {
        await this.createNotification({
          subscription_id: subscription.id,
          event_type: event.event_type,
          source_id: event.source_id,
          source_type: event.source_type,
          source_agent_id: event.source_agent_id,
          summary: {
            title: event.title,
            topic: event.topic,
            severity: event.severity,
            status: event.status,
          },
          recipient_id: subscription.subscriber_id,
        })
        created += 1
      } catch {
        // Skip failed notification writes.
      }
    }
    return created
  }

  private kindOf(doc: StoredDocument<unknown>): string | undefined {
    const metadataKind = metadataValue(doc.metadata, META.kind)
    if (metadataKind) return metadataKind
    if (doc.content && typeof doc.content === "object") {
      const kind = (doc.content as Record<string, unknown>).kind
      if (typeof kind === "string") return kind
    }
    return undefined
  }
}
