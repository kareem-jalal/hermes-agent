# Writable ACP production-base integration — HOLD

## Delivered changes
Based on production 5eb99eb2844b22ebb723711b8e6a0bbb80bb5f04 in isolated `/data/hermes/worktrees/zed-writable-production`, branch `fix/zed-writable-production`. Candidate cherry-pick 756ecc5b48 retains production's ACP message-ID allocator while adding cross-source state fields.

- Bound sessions reject `replace_messages` snapshots inside the SQLite transaction. Locking a stale snapshot would not make it current. This scopes shared persistence to append/watermark paths rather than trusting every outer snapshot owner. Destructive snapshot commands on bound sessions now fail closed.
- Binding survives generic metadata replacement and patch deletion, preventing stale metadata saves from disabling the snapshot guard.
- Gateway hygiene adopts/reloads an already durably published compression child instead of rewriting its old worker snapshot over concurrent tail rows. Legacy non-persisting factories keep their fallback.
- Actual CLI persistence mixin in a spawned process retains another process's later messages when flushing its stale history plus staged input twice. CLI persistence is already append-only; no new lock/reentrant lock was added there. It does NOT serialize staged input arrival with generation, and no such guarantee is claimed.
- Bind/restore and cached external ACP prompt refuse non-local effective terminal backends. Remote namespace validation is not implemented; these backends are now explicitly unsupported rather than silently trusted.
- Common admission refuses bound sessions using non-full-history API modes (including codex_app_server, copilot_acp and browser). Native subprocess continuations cannot be made current merely by loading a Python history list. Full-native continuation support remains out of scope, not falsely claimed.

## Actual tests / evidence
All runner invocations use canonical `scripts/run_tests.sh` (clean env, synthetic temporary HERMES_HOME). No real session/transcript read and no inference request.
- 40/41: stale snapshot RED/GREEN.
- 42/43: stale metadata binding RED/GREEN.
- 44/45: gateway hygiene published-child rewrite RED/GREEN.
- 46/47 and 48/49: backend binding and restored backend RED/GREEN.
- 51: spawned-process stale CLI close characterization, 4 tests passed.
- 52/53: non-replayable native mode RED/GREEN plus gateway/CLI/TUI persistence lanes: 47 passed across 6 files.
- 54: broad ACP + state DB + flush lanes: 138 files, 1497 passed, 1 failed, 7 skipped. Failure `TestFTS5Search.test_search_projection_skips_context_enrichment_queries` reproduced on untouched production baseline in isolated `/data/hermes/worktrees/zed-production-baseline`: 55 log, 276 passed / same 1 failed. Not a green full-suite claim.
- 56: cached backend change RED; final test uses effective TERMINAL_ENV because tool initialization exports it. 57 final ACP/admission/writer/flock: 27 files, 202 passed, zero failures. Existing real-process flock case covers contention, independent sessions and SIGKILL release; reentrance/cancel checks retained.
- Logs in remote worktree `evidence/40-*.log` through `57-*.log`; copied to local integration delivery.

Dependencies: isolated Python 3.11 venv references approved production dependencies and previous isolated candidate's pytest dependencies through .pth. Initial Python 3.12 venv could not import pytest and is retained unused; production packages unchanged.

## Remaining blockers (not complete / not deployable)
1. Full real-provider AIAgent initialization + outbound replay byte-fidelity after cross-surface refresh has not been exercised. API-mode allowlist is a refusal boundary, not proof of every allowed transport. Need synthetic transport-endpoint tests for OpenAI/Anthropic/Responses reasoning sidecars and selected production runtime.
2. Gateway hygiene fix is exercised with the actual adoption method and real DB, but not simultaneous spawned gateway compression + ACP generation end-to-end. Need validate watermark/rotation paths and inherited binding across every compression publication/repair path, manual compression handlers and all durable mutation methods. Snapshot guard does not claim every DB mutation is covered.
3. No coordinated quiescence established. Existing processes run old persistence code, so mixed-version safety cannot be inferred from new tests. Source is still clean at original SHA. No service restart, binding, config change, transcript query or production package change performed.

## Deployment / rollback gate
Do not deploy until blockers 1–2 are closed. Then ask user to establish a no-new-input window across gateway, CLI/Desktop, cron and all ACP connections/profiles and allow current turns and approvals to finish. Inspect metadata-only holder/activity evidence, not transcript content. If any writer/approval remains, defer; never terminate it to obtain idle.

Rollback code handle: production `5eb99eb2844b22ebb723711b8e6a0bbb80bb5f04`, preserved clean checkout and isolated baseline. Record launch paths/service units before switching. Update via normal fast-forward/integration lifecycle only after clean-state recheck; no rewind/force push. Restart only quiescent holders, synthetic smoke, verify exact SHA. Roll back code in the same quiescent procedure if necessary; NEVER restore old state.db over newly appended messages.

Secret exposure audit: No secret values were printed.
