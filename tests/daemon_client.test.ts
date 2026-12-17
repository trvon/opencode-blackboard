import test from "node:test"
import assert from "node:assert/strict"
import * as path from "node:path"
import { create, toBinary } from "@bufbuild/protobuf"

import {
  DaemonConnectionError,
  DaemonError,
  DaemonErrorCode,
  RequestTimeoutError,
} from "../src/daemon/errors.js"
import { encodeFrame, FLAG_CHUNKED, FLAG_HEADER_ONLY, FLAG_LAST_CHUNK } from "../src/daemon/framing.js"
import { YamsDaemonClient } from "../src/daemon/client.js"
import {
  AddDocumentResponseSchema,
  EnvelopeSchema,
  ErrorResponseSchema,
  ErrorResponse_RetryInfoSchema,
  GraphLinkResponseSchema,
  GraphUnlinkResponseSchema,
  GrepResponseSchema,
  ListEntrySchema,
  ListResponseSchema,
  PongResponseSchema,
  SearchResponseSchema,
  StatusResponseSchema,
  UpdateDocumentResponseSchema,
} from "../src/daemon/proto/ipc_envelope_pb.js"
import { FakeDaemon } from "./helpers/fake_daemon.js"

test("ping sends a v2 envelope and decodes PongResponse", async (t) => {
  let seen: any
  const daemon = new FakeDaemon((ctx) => {
    seen = ctx.envelope
    ctx.respond({
      case: "pongResponse",
      value: create(PongResponseSchema, { serverTimeNs: 123n, roundTripMs: 7n }),
    })
  })
  await daemon.start()
  t.after(() => daemon.stop())

  const client = new YamsDaemonClient({ socketPath: daemon.socketPath, clientVersion: "test-client" })
  t.after(() => client.dispose())
  const pong = await client.ping()
  assert.equal(pong.serverTimeNs, 123n)
  assert.equal(pong.roundTripMs, 7n)
  assert.equal(seen.version, 2)
  assert.equal(seen.clientVersion, "test-client")
  assert.equal(seen.expectsStreamingResponse, false)
  assert.equal(seen.payload.case, "pingRequest")
  assert.ok(seen.requestId >= 1n)
})

test("daemon error responses preserve code, name, and details", async (t) => {
  const daemon = new FakeDaemon((ctx) => {
    ctx.respond({
      case: "error",
      value: create(ErrorResponseSchema, {
        code: DaemonErrorCode.Conflict,
        message: "revision mismatch",
        detailsJson: '{"current":2}',
        retry: create(ErrorResponse_RetryInfoSchema, {
          retryAfterMs: 50,
          reason: "retry later",
        }),
      }),
    })
  })
  await daemon.start()
  t.after(() => daemon.stop())

  const client = new YamsDaemonClient({ socketPath: daemon.socketPath })
  t.after(() => client.dispose())
  await assert.rejects(
    () => client.ping(),
    (error: unknown) => {
      assert.ok(error instanceof DaemonError)
      assert.equal(error.code, DaemonErrorCode.Conflict)
      assert.equal(error.codeName, "Conflict")
      assert.equal(error.message, "revision mismatch")
      assert.equal(error.detailsJson, '{"current":2}')
      assert.equal(error.retryAfterMs, 50)
      assert.equal(error.retryReason, "retry later")
      return true
    },
  )
})

test("addDocument and updateDocument serialize CAS, tags, and metadata", async (t) => {
  const seen: any[] = []
  const daemon = new FakeDaemon((ctx) => {
    seen.push(ctx.envelope)
    if (ctx.envelope.payload.case === "addDocumentRequest") {
      ctx.respond({
        case: "addDocumentResponse",
        value: create(AddDocumentResponseSchema, {
          hash: "h1",
          path: "blackboard/findings/f1.json",
          documentsAdded: 1n,
        }),
      })
    } else if (ctx.envelope.payload.case === "updateDocumentRequest") {
      ctx.respond({
        case: "updateDocumentResponse",
        value: create(UpdateDocumentResponseSchema, {
          hash: "h1",
          metadataUpdated: true,
          updatesApplied: 1n,
        }),
      })
    }
  })
  await daemon.start()
  t.after(() => daemon.stop())

  const client = new YamsDaemonClient({ socketPath: daemon.socketPath })
  t.after(() => client.dispose())

  const added = await client.addDocument({
    content: '{"id":"f1"}',
    name: "blackboard/findings/f1.json",
    tags: ["blackboard", "finding"],
    metadata: { bb_rev: "1", bb_status: "published" },
    waitForProcessing: true,
    expectHash: "none",
  })
  assert.equal(added.hash, "h1")

  const updated = await client.updateDocument({
    hash: "h1",
    addTags: ["status:resolved"],
    removeTags: ["status:published"],
    metadata: { bb_rev: "2", bb_status: "resolved" },
    expectMetadata: { bb_rev: "1" },
  })
  assert.equal(updated.metadataUpdated, true)
  assert.equal(updated.updatesApplied, 1n)

  const addReq = seen[0].payload.value
  assert.equal(addReq.name, "blackboard/findings/f1.json")
  assert.equal(addReq.waitForProcessing, true)
  assert.equal(addReq.expectHash, "none")
  assert.deepEqual(addReq.tags, ["blackboard", "finding"])
  assert.deepEqual(
    addReq.metadata.map((kv: any) => [kv.key, kv.value]),
    [
      ["bb_rev", "1"],
      ["bb_status", "published"],
    ],
  )
  assert.equal(addReq.waitTimeoutSeconds, 30)

  const updateReq = seen[1].payload.value
  assert.equal(updateReq.hash, "h1")
  assert.equal(updateReq.name, "")
  assert.equal(updateReq.atomic, true)
  assert.equal(updateReq.newContent, "")
  assert.deepEqual(updateReq.addTags, ["status:resolved"])
  assert.deepEqual(updateReq.removeTags, ["status:published"])
  assert.deepEqual(
    updateReq.expectMetadata.map((kv: any) => [kv.key, kv.value]),
    [["bb_rev", "1"]],
  )
})

test("list, search, and grep set daemon defaults explicitly", async (t) => {
  const seen: any[] = []
  const daemon = new FakeDaemon((ctx) => {
    seen.push(ctx.envelope)
    switch (ctx.envelope.payload.case) {
      case "listRequest":
        ctx.respond({
          case: "listResponse",
          value: create(ListResponseSchema, {
            items: [create(ListEntrySchema, { hash: "h1", name: "n1", tags: ["blackboard"] })],
            totalCount: 1n,
          }),
        })
        break
      case "searchRequest":
        ctx.respond({
          case: "searchResponse",
          value: create(SearchResponseSchema, { totalCount: 0n }),
        })
        break
      case "grepRequest":
        ctx.respond({
          case: "grepResponse",
          value: create(GrepResponseSchema, { totalMatches: 0n }),
        })
        break
    }
  })
  await daemon.start()
  t.after(() => daemon.stop())

  const client = new YamsDaemonClient({ socketPath: daemon.socketPath })
  t.after(() => client.dispose())

  const listed = await client.listDocuments({
    tags: ["blackboard", "type:finding"],
    matchAllTags: true,
    metadataFilters: { bb_status: "published" },
  })
  assert.equal(listed.items.length, 1)
  await client.searchDocuments({ query: "race", tags: ["blackboard"] })
  await client.grepDocuments({ pattern: "bb_status", maxMatches: 50 })

  const listReq = seen[0].payload.value
  assert.equal(listReq.showMetadata, true)
  assert.equal(listReq.showTags, true)
  assert.equal(listReq.showSnippets, false)
  assert.equal(listReq.recent, false)
  assert.equal(listReq.matchAllTags, true)
  assert.equal(listReq.matchAllMetadata, true)
  assert.deepEqual(listReq.metadataFilters.map((kv: any) => [kv.key, kv.value]), [
    ["bb_status", "published"],
  ])
  assert.equal(listReq.metadataFilters[0].key, "bb_status")

  const searchReq = seen[1].payload.value
  assert.equal(searchReq.searchType, "hybrid")
  assert.equal(searchReq.limit, 20)
  assert.equal(searchReq.timeoutMs, 5000n)

  const grepReq = seen[2].payload.value
  assert.equal(grepReq.recursive, true)
  assert.equal(grepReq.regexOnly, true)
  assert.equal(grepReq.maxMatches, 50n)
  assert.equal(grepReq.colorMode, "never")
})

test("graphLink and graphUnlink expose an upgrade hint for older daemons", async (t) => {
  const daemon = new FakeDaemon((ctx) => {
    ctx.respondError(
      DaemonErrorCode.InvalidData,
      "Unsupported or empty Envelope payload",
    )
  })
  await daemon.start()
  t.after(() => daemon.stop())

  const client = new YamsDaemonClient({ socketPath: daemon.socketPath })
  t.after(() => client.dispose())

  await assert.rejects(
    () => client.graphLink({ src: "a", dst: "b", relation: "supports", ns: "bb" }),
    (error: unknown) => {
      assert.ok(error instanceof DaemonError)
      assert.match(error.message, /does not support GraphLink \(upgrade YAMS\)/)
      return true
    },
  )
  await assert.rejects(
    () => client.graphUnlink({ src: "a", dst: "b", relation: "supports", ns: "bb" }),
    (error: unknown) => {
      assert.ok(error instanceof DaemonError)
      assert.match(error.message, /does not support GraphUnlink \(upgrade YAMS\)/)
      return true
    },
  )
})

test("older-daemon error frames with requestId 0 still trigger the graph hint", async (t) => {
  const daemon = new FakeDaemon((ctx) => {
    ctx.respondError(
      DaemonErrorCode.InvalidData,
      "Unsupported or empty Envelope payload",
      undefined,
      0n,
    )
    ctx.socket.end()
  })
  await daemon.start()
  t.after(() => daemon.stop())

  const client = new YamsDaemonClient({ socketPath: daemon.socketPath })
  t.after(() => client.dispose())

  await assert.rejects(
    () => client.graphLink({ src: "a", dst: "b", relation: "supports", ns: "bb" }),
    (error: unknown) => {
      assert.ok(error instanceof DaemonError)
      assert.match(error.message, /does not support GraphLink \(upgrade YAMS\)/)
      return true
    },
  )
  await assert.rejects(
    () => client.graphUnlink({ src: "a", dst: "b", relation: "supports", ns: "bb" }),
    (error: unknown) => {
      assert.ok(error instanceof DaemonError)
      assert.match(error.message, /does not support GraphUnlink \(upgrade YAMS\)/)
      return true
    },
  )
})

test("graphLink and graphUnlink decode success responses", async (t) => {
  const seen: any[] = []
  const daemon = new FakeDaemon((ctx) => {
    seen.push(ctx.envelope)
    if (ctx.envelope.payload.case === "graphLinkRequest") {
      ctx.respond({
        case: "graphLinkResponse",
        value: create(GraphLinkResponseSchema, {
          srcNodeKey: "doc:a",
          dstNodeKey: "doc:b",
          relation: "supports",
          weight: 1.5,
          ns: "bb",
          success: true,
          inserted: true,
        }),
      })
    } else if (ctx.envelope.payload.case === "graphUnlinkRequest") {
      ctx.respond({
        case: "graphUnlinkResponse",
        value: create(GraphUnlinkResponseSchema, {
          srcNodeKey: "doc:a",
          dstNodeKey: "doc:b",
          relation: "supports",
          ns: "bb",
          matched: true,
          removed: true,
        }),
      })
    }
  })
  await daemon.start()
  t.after(() => daemon.stop())

  const client = new YamsDaemonClient({ socketPath: daemon.socketPath })
  t.after(() => client.dispose())

  const linked = await client.graphLink({
    src: "doc:a",
    dst: "doc:b",
    relation: "supports",
    ns: "bb",
    weight: 1.5,
    properties: { scope: "review" },
    cwd: "/tmp/project",
  })
  assert.equal(linked.success, true)
  assert.equal(linked.inserted, true)
  const unlinked = await client.graphUnlink({
    src: "doc:a",
    dst: "doc:b",
    relation: "supports",
    ns: "bb",
  })
  assert.equal(unlinked.removed, true)
  assert.equal(seen[0].payload.value.weight, 1.5)
  assert.deepEqual(
    seen[0].payload.value.properties.map((kv: any) => [kv.key, kv.value]),
    [["scope", "review"]],
  )
  assert.equal(seen[0].payload.value.cwd, "/tmp/project")
  assert.equal(seen[1].payload.value.dryRun, false)
})

test("chunked responses accumulate header-only and item chunks", async (t) => {
  const daemon = new FakeDaemon((ctx) => {
    if (ctx.envelope.payload.case !== "listRequest") return
    const send = (value: any, flags: number) => {
      const envelope = create(EnvelopeSchema, {
        version: 2,
        requestId: ctx.envelope.requestId,
        payload: { case: "listResponse", value },
      })
      ctx.respondRaw(encodeFrame(toBinary(EnvelopeSchema, envelope), flags))
    }
    send(
      create(ListResponseSchema, { items: [], totalCount: 2n, queryInfo: "metadata" }),
      FLAG_CHUNKED | FLAG_HEADER_ONLY,
    )
    send(
      create(ListResponseSchema, {
        items: [create(ListEntrySchema, { hash: "h1", name: "n1" })],
        totalCount: 0n,
      }),
      FLAG_CHUNKED,
    )
    send(
      create(ListResponseSchema, {
        items: [create(ListEntrySchema, { hash: "h2", name: "n2" })],
        totalCount: 0n,
        queryInfo: "",
      }),
      FLAG_LAST_CHUNK,
    )
  })
  await daemon.start()
  t.after(() => daemon.stop())

  const client = new YamsDaemonClient({ socketPath: daemon.socketPath })
  t.after(() => client.dispose())
  const response = await client.listDocuments()
  assert.equal(response.totalCount, 2n)
  assert.equal(response.queryInfo, "metadata")
  assert.deepEqual(
    response.items.map((item) => item.hash),
    ["h1", "h2"],
  )
})

test("concurrent requests are correlated by requestId", async (t) => {
  const daemon = new FakeDaemon((ctx) => {
    if (ctx.envelope.payload.case === "pingRequest") {
      setTimeout(() => {
        ctx.respond({
          case: "pongResponse",
          value: create(PongResponseSchema, { serverTimeNs: 11n, roundTripMs: 1n }),
        })
      }, 25)
    } else if (ctx.envelope.payload.case === "statusRequest") {
      ctx.respond({
        case: "statusResponse",
        value: create(StatusResponseSchema, { overallStatus: "ready", ready: true }),
      })
    }
  })
  await daemon.start()
  t.after(() => daemon.stop())

  const client = new YamsDaemonClient({ socketPath: daemon.socketPath })
  t.after(() => client.dispose())
  const [pong, status] = await Promise.all([client.ping(), client.status()])
  assert.equal(pong.serverTimeNs, 11n)
  assert.equal(status.ready, true)
})

test("socket resolution is lazy and timeouts reset the connection", async (t) => {
  const previousCanonical = process.env.YAMS_DAEMON_SOCKET
  const previousCompat = process.env.YAMS_DAEMON_SOCKET_PATH
  process.env.YAMS_DAEMON_SOCKET = "/tmp/yams-one.sock"
  process.env.YAMS_DAEMON_SOCKET_PATH = "/tmp/yams-two.sock"
  try {
    let client: YamsDaemonClient | undefined
    assert.doesNotThrow(() => {
      client = new YamsDaemonClient()
    })
    await assert.rejects(() => client!.ping(), /Conflicting runtime path aliases/)
    client!.dispose()
  } finally {
    if (previousCanonical === undefined) delete process.env.YAMS_DAEMON_SOCKET
    else process.env.YAMS_DAEMON_SOCKET = previousCanonical
    if (previousCompat === undefined) delete process.env.YAMS_DAEMON_SOCKET_PATH
    else process.env.YAMS_DAEMON_SOCKET_PATH = previousCompat
  }

  let pings = 0
  const daemon = new FakeDaemon((ctx) => {
    if (ctx.envelope.payload.case !== "pingRequest") return
    pings++
    if (pings >= 2) daemon.respondPong(ctx, 99n, 4n)
  })
  await daemon.start()
  t.after(() => daemon.stop())
  const client = new YamsDaemonClient({
    socketPath: daemon.socketPath,
    requestTimeoutMs: 30,
  })
  t.after(() => client.dispose())
  await assert.rejects(() => client.ping(), RequestTimeoutError)
  assert.equal(client.isConnected, false)
  const pong = await client.ping()
  assert.equal(pong.serverTimeNs, 99n)
  assert.equal(pong.roundTripMs, 4n)
})

test("timeout, abort, and connection failures surface typed errors", async () => {
  const daemon = new FakeDaemon(() => {})
  await daemon.start()
  try {
    const client = new YamsDaemonClient({
      socketPath: daemon.socketPath,
      requestTimeoutMs: 30,
    })
    await assert.rejects(() => client.ping(), RequestTimeoutError)
    assert.equal(client.isConnected, false)
    client.dispose()
  } finally {
    await daemon.stop()
  }

  const missing = new YamsDaemonClient({
    socketPath: path.join("/tmp", `missing-yams-${process.pid}-${Date.now()}.sock`),
    connectTimeoutMs: 50,
  })
  await assert.rejects(() => missing.ping(), DaemonConnectionError)
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    () => missing.ping({ signal: controller.signal }),
    (error: unknown) => error instanceof Error && error.name === "AbortError",
  )
  missing.dispose()
})
