# Writable ACP candidate — bounded release contract

This report supersedes the implementation blockers in VALIDATION-CONTINUATION.md and ZED-PRODUCTION-INTEGRATION.md. Candidate is ready for maintenance-window review under the contract below, NOT deployed. An independent reviewer should approve the bounded contract before the window; this implementing agent is not an independent reviewer.

## Changes and evidence
- Bound `clear_messages` now refuses inside its write transaction before deleting rows/counters. Private clear and explicit whole-session deletion remain functional. RED 65; GREEN 66.
- Audit found equivalent optional-CAS rewind bypass. Bound `rewind_to_message` now requires expected active IDs; stale IDs refuse, current IDs retain authorized soft-rewind behavior. Existing user-facing rewind already supplies CAS. RED 66; GREEN 67.
- Preserved prior test-first fixes: compression publication/repair inherit binding independently of runtime metadata; unwatermarked shared compaction refuses.
- Real AIAgent on custom:Omniroute / gc/grok-4.6 / anthropic_messages, with synthetic SSE transport and sockets forbidden: stale supplied history reloads newer text, tool call ID/arguments/results replay correctly, and signed reasoning remains intact in SQLite. The third-party Anthropic converter intentionally STRIPS thinking blocks on the wire. Log 68 tested a wrong byte-fidelity expectation and failed; source inspection established existing provider policy. Final test asserts the narrower actual contract, not universal signed-thinking replay.
- Canonical runner with HERMES_TEST_FILE_RETRIES=0 throughout. 69: 140 files, 1586 passed, 1 failed, 7 skipped. Sole failure is baseline-proven FTS query-shape test (earlier 55); not a full-suite green claim. 71 final focused gate: 35 files, 220 passed, zero failures, including final tool/sidecar test, ACP, admission, flock, spawned persistence/compression, clear, rewind, binding, watermark and shutdown flush.
- Spawned compression validates persistence/admission, NOT full gateway-generation plus ACP-generation E2E. No installed-Zed UI verification or live inference request.

## Durable mutation audit (source + call-site inventory 70)
| Mutation family | Ownership / disposition |
|---|---|
| replace_messages; clear_messages | Bound history refuses transactional snapshot replacement/clear. clear has no in-tree runtime callers. Start a new session instead. |
| rewind_to_message | Live lease/compression guards retained; bound sessions additionally require active-ID CAS. User-facing hermes_state_rewind already passes IDs and target content. Soft-deleted rows retained. |
| archive_and_compact | Bound requires start watermark; post-watermark tail retained. Unwatermarked micro-compaction DB sync fails closed; **compression.micro_compact must remain false** in this release. This opt-in mode is not supported here. |
| atomic compression / repair | Preserve binding, durable tail and routing; gateway adoption reloads published child, not stale snapshot. |
| append_message / append batch | Append/identity markers, existing holder-qualified guards and transactional blank-row repair; nonblank concurrent winner adopted, not overwritten. |
| set_message_api_content / positional latest-user fallback | Row-ID+content guard preferred. Positional fallback only after in-place preflight compaction; not a general snapshot API. Existing caller restriction retained. |
| display metadata / identity / ordering | Presentation-only changes; no conversation-content deletion. |
| stale tool marker purge | Explicit maintenance clears only recognized bare assistant markers, retains tool_calls; optional backup. Do not run content-repair maintenance during shared use. |
| delete_session / delete_sessions / delegate cascade / gateway deletion | Explicit whole-session destruction remains authorized semantics, not a stale save. No promise of protecting against intentional delete. Run only after all holders of affected sessions are closed; never concurrent with shared use. Private reset/new-session behavior unchanged. |
| prune_sessions | Ended/filter-qualified explicit retention destruction; automatic mode excludes active write guards. Retention can intentionally delete history; disable retention affecting shared sessions or exclude them during use. |
| empty/ghost deletion | Transactional NOT EXISTS messages guard; no transcript rows lost. |
| schema migration, FTS triggers, vacuum | Schema/projection/physical maintenance, not runtime snapshot persistence. Upgrade only quiescent. |
| API server direct DELETE | Rolls back newly created empty row on title conflict within same transaction; cannot delete an existing shared session. |

This is a cooperative same-host writer contract, not a security boundary against plugins issuing raw SQL or explicit admin deletion. No claim that every DB mutation takes flock.

## Supported contract
Linux same host and local filesystem; effective terminal backend local. Explicit durable future cwd binding; canonical external ID/source preserved. Common durable AIAgent turns serialize and reload after admission. Stale reasoning before admission is acceptable; newly committed transcript must be reloaded. CLI late flush is append-safe, not input-arrival serialized. ACP external destructive slash commands are refused. Micro-compaction is excluded (default false); normal watermarked compression supported.

Validated transport is full-history Anthropic Messages on selected custom Omniroute runtime; text and tool replay plus DB reasoning preservation, NOT signed-thinking wire fidelity. Other full-history transports are not validated by this release. Native codex_app_server/copilot_acp/browser continuation modes explicitly refuse sharing. No remote terminal namespace, cross-host/network filesystem writers, live editor broadcast, exactly-once populated-thread replay, or cross-surface config arbitration.

## Maintenance-window deployment and user workflow
1. User explicitly schedules no-new-input window across gateway, CLI/Desktop, cron, ACP and all affected profiles. Let turns and approvals finish; inspect holder/activity metadata only. If any remain, defer, do not kill them. Ensure compression.micro_compact is false and retention will not delete shared sessions. These production config checks have NOT been performed here.
2. Record every holder's launch checkout/service definition and exact production SHA; verify clean checkout. Current fresh check: production /data/hermes/hermes-agent clean at 5eb99eb2844b22ebb723711b8e6a0bbb80bb5f04. No process restarted or package changed.
3. Fetch fork branch fix/zed-writable-production and compare its remote SHA to release receipt. Integrate by normal fast-forward/reviewed merge into intended deployment checkout; do not force push, rewrite main, or mix old and new writers. Use supported update lifecycle; do not assume a service's status proves idle. Preserve versioned old checkout as rollback handle. Restart only approved quiescent holders, verify all resolve new SHA, run synthetic smoke.
4. Explicitly authorize a canonical session's FUTURE execution directory on adapter host, from the deployed checkout:

```sh
HERMES_HOME=/data/hermes/hermes-home venv/bin/python -c \
 'import sys; from acp_adapter.session import SessionManager; SessionManager().bind_workspace(sys.argv[1], sys.argv[2])' \
 SESSION_ID /absolute/existing/remote/workspace
```

Use the selected profile home when needed. This does not assert historical cwd. No transcript dump needed. Different rebind/cwd is refused. Never bind while old holders run.
5. Reconnect idle ACP, choose Zed Import Threads, open session with matching bound cwd. Zed import sends no cwd; binding permits discovery. To refresh after another surface writes, explicitly load/resume into a fresh editor thread. Already-populated threads are not live synchronized and repeated replay can duplicate display text.
6. Rollback only in another fully quiescent window: restore recorded code checkout/service launch paths and restart affected holders. **Never restore old state.db over appended messages.** Old code loses these shared-writer safeguards: cease writable sharing/binding until updated code is restored. Keep current DB and backups restricted.
7. Future upstream updates: create new integration branch from intended current base, merge/cherry-pick normally, review admission/persistence/compression conflicts, rerun focused and broad baseline-comparison lanes before maintenance-window switch.

Evidence is under /data/hermes/worktrees/zed-writable-production/evidence/65–71*.log and copied to /home/kareem/hermes-work/zed-writable-integration/evidence/. No production deployment is authorized by this document alone.

Secret exposure audit: No secret values were printed. All tests use fresh synthetic temporary HERMES_HOME; no real session reads, production config writes, production dependency changes or live inference calls.
