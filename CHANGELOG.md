# Changelog

## Unreleased

### Features

* Add YAMS-backed loops and workflows (`bb_loop_*`, `bb_workflow_*`) with CAS lifecycle updates, leases, transitions, immutable workflow revisions, cron/interval and event scheduling, idle nudges, expiry/fire caps, and per-instance isolation.
* Add RLM/recursion tools (`bb_rlm_load`, `bb_rlm_peek`, `bb_rlm_handles`, `bb_llm_query`, `bb_llm_query_batched`, `bb_rlm_query`, `bb_rlm_wait`, `bb_rlm_jobs`, and advisor-gated `bb_rlm_advise`) with guarded handle storage, worker concurrency/call budgets, background jobs, read-only recursive child sessions, advisor verdict guidance, and Code Mode structured outputs.
* Add `THIRD_PARTY_NOTICES.md` for MIT-licensed behavior adapted from pi-loop and pi-recurse.

## [2.0.0](https://github.com/trvon/opencode-blackboard/compare/v1.7.3...v2.0.0) (2026-12-17)


### ⚠ BREAKING CHANGES

* port plugin to OpenCode V2 with direct daemon IPC ([#20](https://github.com/trvon/opencode-blackboard/issues/20))

### Features

* add RLM handles, recursion, and advisor tools ([#22](https://github.com/trvon/opencode-blackboard/issues/22)) ([cb026b4](https://github.com/trvon/opencode-blackboard/commit/cb026b4ca5fe5961a1ddcdae0ee82fa5d1b40795))
* add YAMS-backed loop and workflow controllers ([#21](https://github.com/trvon/opencode-blackboard/issues/21)) ([91e985f](https://github.com/trvon/opencode-blackboard/commit/91e985f93e02e31a2f09222bf5c49533faeca606))
* port plugin to OpenCode V2 with direct daemon IPC ([#20](https://github.com/trvon/opencode-blackboard/issues/20)) ([e61fa8a](https://github.com/trvon/opencode-blackboard/commit/e61fa8a5f260eb6c6fb9704d70b70e900502f610))

## 2.0.0 (2026-12-17)

### Breaking Changes

* Port to OpenCode V2 plugin API (`@opencode/plugin` 2.x); V1 plugin API removed.
* Replace `yams` CLI subprocesses with direct daemon protobuf/socket IPC.
* Store mutable blackboard state in YAMS metadata with `bb_rev` CAS updates; immutable JSON documents hold identity/body.

### Features

* Add typed graph link/unlink/query integration (`bb_link`, `bb_unlink`, `bb_connections`) using the `opencode-blackboard` namespace.
* Add finding/task/context/subscription/notification CRUD over metadata-backed documents with legacy backfill.
* Add V2 compaction hook that archives session findings and injects summary + manifest into `event.system`.
* Add protocol framing, socket path resolution, error mapping, chunk accumulation, timeouts, and abort handling.

## [1.7.3](https://github.com/trvon/opencode-blackboard/compare/v1.7.2...v1.7.3) (2026-04-11)


### Bug Fixes

* suggestion loop fix ([b55e13c](https://github.com/trvon/opencode-blackboard/commit/b55e13c2b926adf81e7b4f68c1592c8bb8126262))

## [1.7.2](https://github.com/trvon/opencode-blackboard/compare/v1.7.1...v1.7.2) (2026-03-21)


### Bug Fixes

* fixing register logic to reduce unnessary errors when adding files to session ([a925eef](https://github.com/trvon/opencode-blackboard/commit/a925eef5ea3932f17206def78bd6490f5bb308a8))

## [1.7.1](https://github.com/trvon/opencode-blackboard/compare/v1.7.0...v1.7.1) (2026-03-06)


### Bug Fixes

* updates to reduce communication churn ([1c83b70](https://github.com/trvon/opencode-blackboard/commit/1c83b704c5cb02bf81239086ed9244e559053e0c))

## [1.7.0](https://github.com/trvon/opencode-blackboard/compare/v1.6.0...v1.7.0) (2026-02-11)


### Features

* **blackboard:** enable cross-session discovery with auto-reconciliation ([95ca30a](https://github.com/trvon/opencode-blackboard/commit/95ca30a7a81d679e0f92a1a3ffef48bf1b6da705))

## [1.6.0](https://github.com/trvon/opencode-blackboard/compare/v1.5.0...v1.6.0) (2026-02-05)


### Features

* add subscription system and fix OpenCode plugin hooks ([23c7967](https://github.com/trvon/opencode-blackboard/commit/23c7967c910d38668c6446ae0b35f6f4f854181b))

## [1.5.0](https://github.com/trvon/opencode-blackboard/compare/v1.4.0...v1.5.0) (2026-02-03)


### Features

* improvement for context/session management ([5d1b061](https://github.com/trvon/opencode-blackboard/commit/5d1b06110b4ac82305022f2fab80db29bc58d02c))

## [1.4.0](https://github.com/trvon/opencode-blackboard/compare/v1.3.0...v1.4.0) (2026-02-02)


### Features

* improvements for yams v0.8.2 ([9396cbc](https://github.com/trvon/opencode-blackboard/commit/9396cbcbe26a9bdb3d3d1de838d3891da3b1df8b))


### Bug Fixes

* removing sync command ([0a6e25d](https://github.com/trvon/opencode-blackboard/commit/0a6e25d1a3b957040cd3eeea851320284c4f41a9))

## [1.3.0](https://github.com/trvon/opencode-blackboard/compare/v1.2.0...v1.3.0) (2026-02-01)


### Features

* add instance-level isolation via auto-generated instanceId ([c42d1df](https://github.com/trvon/opencode-blackboard/commit/c42d1dfa917e67cdf23d7eb0cab4db13b3aaad7f))


### Bug Fixes

* test fixes ([d8ae331](https://github.com/trvon/opencode-blackboard/commit/d8ae331d8ecfdd7ed3d8e8419faba4fe0e1f4588))

## [1.2.0](https://github.com/trvon/opencode-blackboard/compare/v1.1.3...v1.2.0) (2026-01-31)


### Features

* adding support for metadata extraction bypass in daemon ([7e56575](https://github.com/trvon/opencode-blackboard/commit/7e565756c8ec30078776758894cf2363b48b0458))

## [1.1.3](https://github.com/trvon/opencode-blackboard/compare/v1.1.2...v1.1.3) (2026-01-29)


### Bug Fixes

* aligning yams commands with updates ([5142b69](https://github.com/trvon/opencode-blackboard/commit/5142b69eb63c2451edcfd10328c33859103d9ba5))

## [1.1.2](https://github.com/trvon/opencode-blackboard/compare/v1.1.1...v1.1.2) (2026-01-29)


### Bug Fixes

* bug fixes, readme updates and address compaction gaps ([580f8f9](https://github.com/trvon/opencode-blackboard/commit/580f8f9dccc99b6f07c4ae6d9e3fb0fbb1036b19))

## [1.1.1](https://github.com/trvon/opencode-blackboard/compare/v1.1.0...v1.1.1) (2026-01-28)


### Bug Fixes

* correct compaction hook types to match Plugin interface ([fc8f670](https://github.com/trvon/opencode-blackboard/commit/fc8f670482f55ce1a344101a8fa6cbb377403c87))

## [1.1.0](https://github.com/trvon/opencode-blackboard/compare/v1.0.0...v1.1.0) (2026-01-27)


### Features

* hello world ([ec26f0e](https://github.com/trvon/opencode-blackboard/commit/ec26f0e52edac1a49171c5d9718d5ebbeac004bf))

## 1.0.0 (2026-01-27)


### Features

* hello world ([ec26f0e](https://github.com/trvon/opencode-blackboard/commit/ec26f0e52edac1a49171c5d9718d5ebbeac004bf))

## [1.0.4](https://github.com/trvon/opencode-blackboard/compare/v1.0.3...v1.0.4) (2026-01-27)


### Bug Fixes

* mock shell to support .quiet() method for Bun shell compatibility ([312f744](https://github.com/trvon/opencode-blackboard/commit/312f74411d14380e1203bab65fc64abc1f550724))
* use .quiet() to prevent TUI output leak ([471dc88](https://github.com/trvon/opencode-blackboard/commit/471dc88a3bb0c33c0c5135848b2a192fb7cb5a72))

## [1.0.3](https://github.com/trvon/opencode-blackboard/compare/v1.0.2...v1.0.3) (2026-01-27)


### Bug Fixes

* docker-compose healthcheck and chain publish to release-please ([287c47a](https://github.com/trvon/opencode-blackboard/commit/287c47aa7b5860ade2815037ca48a1c962c043a5))

## [1.0.2](https://github.com/trvon/open-code-blackboard/compare/v1.0.1...v1.0.2) (2026-01-27)


### Bug Fixes

* add stderr redirect to avoid TUI pollution and expand test coverage ([3622225](https://github.com/trvon/open-code-blackboard/commit/3622225159a956db62897c6cff6fe275e217f844))

## [1.0.1](https://github.com/trvon/open-code-blackboard/compare/v1.0.0...v1.0.1) (2026-01-27)


### Bug Fixes

* use pre-built ghcr.io/trvon/yams:latest for integration tests ([942f524](https://github.com/trvon/open-code-blackboard/commit/942f524bb00c02255098ea8b50504f2e94d3dcc4))

## 1.0.0 (2026-01-27)


### Bug Fixes

* resolve TUI-breaking console output and shell Buffer handling ([da868d8](https://github.com/trvon/open-code-blackboard/commit/da868d823951e8626f190bf04b4b9ea19d9e2bb0))
