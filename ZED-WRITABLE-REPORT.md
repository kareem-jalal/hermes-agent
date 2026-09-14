# Writable cross-source ACP candidate — deployment HOLD

## Implemented
This extends the earlier read-only slice. Explicitly bound external sessions are writable through ACP prompt, keeping their canonical ID/source. Binding is separate `model_config.acp_execution_binding` metadata; `cwd` remains historical provenance. No-cwd Zed Import can now discover a bound session from a fresh adapter process. Unknown/unbound sessions remain read-only and omitted when no valid historical cwd exists.

A Linux `fcntl.flock` handle keyed by real DB path (profile) and compression-lineage session ID now wraps existing durable turn admission. Existing SQLite holder-qualified lease/fencing remains for compatibility. Lock is held throughout the common AIAgent generation/tool/approval/finalizer region and released in the existing finally. A contender polls (interruptible) up to the existing 1800-second budget. Separate sessions do not contend. Lock files are never deleted; descriptor close/crash releases exclusion. Recursive use of the same handle raises rather than granting another writer.

Every Linux durable turn reloads SessionDB after acquiring both locks, even after immediate acquisition (previous code refreshed only after waiting). External ACP adapter saves no longer rewrite rows or overwrite original runtime metadata. AIAgent append batching + persisted markers/row IDs remain authoritative. External destructive slash commands are refused because their handlers run outside turn admission.

Explicit ACP load/resume now rereads external DB history even when a state is cached. Reopen into a fresh Zed thread to replay: this is serialized turns + explicit refresh, NOT live synchronization or exactly-once UI replay into an already populated thread.

## Explicit future workspace binding (Linux, adapter host)
After the deployment gates below are resolved, run from the deployed checkout, in the selected profile. Use the remote execution directory, not a local-editor path. This authorizes future execution there; it does not assert where old messages originated.

```sh
HERMES_HOME=/data/hermes/hermes-home venv/bin/python -c \
 'import sys; from acp_adapter.session import SessionManager; SessionManager().bind_workspace(sys.argv[1], sys.argv[2])' \
 SESSION_ID /absolute/existing/remote/workspace
```

For advisor/dev/ops substitute `/data/hermes/hermes-home/profiles/PROFILE`. Do not configure scout or webresearch in Zed. Restart/reconnect only the idle ACP connection, Import Threads, then open the session using the bound cwd. Different cwd is refused before constructing an external agent; unknown cwd never becomes `.`. A second binding to a different directory is refused; no silent rebinding API is offered. The command requires knowing the canonical session ID and intentionally does not dump transcripts.

## Verification receipts
Remote worktree: `/data/hermes/worktrees/zed-cross-source`; base `b9271bcb34e1a8b8fe0eeaef0ef4a6e1f93ba543`.

- `evidence/30-flock-red.log`: missing implementation; `31-flock-green.log`: actual spawned-process contention, different-session independence, SIGKILL release passed.
- `32-admission-red.log`: stale empty history despite durable turns; `33-admission-green.log`: 17 admission/lease tests passed.
- `34-writable-red.log`: missing bind operation; `35-writable-green.log`: new writable case passed but existing read-only row-ID comparison regressed (fixed; this log is NOT a wholly green receipt).
- `36-prompt-red.log`: real server prompt appended via a synthetic runner using actual admission/SessionDB; destructive slash incorrectly executed. Fixed guard.
- `37-combined-green.log`: **27 files, 203 passed, 0 failed**, 26.2 s, no retries. Includes prior restore replay and provenance cases. Additional cwd mismatch checks are included in the subsequent final run.

Tests use canonical `scripts/run_tests.sh`, isolated `.venv` and the previously approved read-only production dependency `.pth`. HERMES_HOME is temporary; DBs/transcripts are synthetic. No credentials or inference calls. The writable prompt test replaces model generation, not DB/admission/server dispatch. It is not installed-Zed UI proof or full production AIAgent-provider proof. Reentrance/cancel and cwd mismatch additions are characterization tests, not separate witnessed RED cycles.

## Exact coverage gaps / deployment gates
**Do not deploy this candidate as complete four-surface writer safety.** Common `AIAgent.run_conversation` protects durable generation on CLI/Desktop/gateway/ACP, but it is NOT the entire outer writer transaction:

1. Gateway `run_turn.py` performs hygiene compression/rewrite before AIAgent (e.g. `_hmwa` hygiene path around `rewrite_transcript`, lines ~985–997). Its outer `SessionTurnLeaseRegistry` is process-local. CLI staged user persistence/close safety-net (`agent/session_persistence.py`) and external manual commands likewise can occur outside the common lock. These need the SAME outer cooperative bracket or proven fencing coverage; not established here. ACP external slash commands are therefore refused, not claimed safe.
2. ACP-owned `_persist` fallback still uses snapshot replacement for non-persisting factories/forks. External bound sessions skip it, but generic metadata saves, binding changes and commands from old processes do not cooperate with the new flock. Binding must be done in a quiescent deployment window. SQLite row leases remain, but cannot be claimed as full fencing for every metadata/manual path.
3. New/no-durable-row and `_persist_disabled` agents bypass admission as before. Linux only; non-Linux keeps old lease behavior. Shared/network filesystems and cross-host writers are not supported. Reentrant nested logical turns must not be introduced; separate handles contend rather than recursively acquiring.
4. Restored runtime comes from canonical gateway-runtime precedence; adapter save preserves provenance. Full real-provider initialization and provider-native continuation caches after external writes have not been validated. The reload may change context bytes relative to prior in-memory enriched context; cache behavior needs broader regression evidence.
5. Binding validates existing directory on adapter host, not remote terminal backend host/root authority. Use local Linux execution only until backend binding validation is implemented. Cached ACP model switch/MCP attachment can still alter execution configuration; no full cross-surface configuration arbitration is claimed.
6. Refresh is a DB snapshot, not a lock-held replay/subscription barrier. Repeated replay into the same populated editor can duplicate text. Use a fresh thread/reopen. No auto-reconnect or broadcast service.

## Production inspection, rollback and safe deployment procedure
Production is clean at `5eb99eb2844b22ebb723711b8e6a0bbb80bb5f04` on `main`, which differs from the tested worktree base. Running user services include `hermes-gateway-8c0eb042.service`, `hermes-serve-remote.service`, and `hermes-relay.service`. No service stopped/restarted, no live turn killed, no production files/config/packages/session bindings changed. No real transcript queried. Activity was not inferred from service status, and no idle window was established.

Pending: close gaps above; transfer candidate onto a new branch based on current production/fork main (cherry-pick, resolve—not overwrite production with the old base), run ACP/agent/persistence/CLI/gateway/Desktop regression lanes plus genuine simultaneous cross-surface synthetic integration tests. Record predeployment SHA and clean status, save restricted backup of only changed deployment files/service definitions if needed; use versioned source checkout as rollback handle. Have user schedule quiescence across all profiles/writers and approvals. Only then update source atomically/restart holders through supported updater lifecycle; verify code SHAs and run synthetic smoke tests. If a turn/approval remains active, wait or defer, never kill it. Do not blindly switch/install global packages.

Rollback: in the same quiescent window restore the recorded production code revision/checkout and previous service launch paths, then restart only affected holders. Binding metadata is additive; older code ignores it, but bound sessions will not have writable ACP access. Do not restore an old state.db over new messages. Retain the current DB and preserve session history.

## Fork maintenance
Verified with `gh repo view lemonblock/hermes-agent`: canonical `LeMonBLOCK/hermes-agent`, ADMIN permission, default `main`. Candidate should be a dedicated `fix/zed-writable-cross-source` branch, not a default-branch rewrite. For updates: fetch upstream and fork main, create a new integration branch from the intended current base, cherry-pick candidate commits (or merge upstream normally); resolve semantics around turn admission/persistence, rerun the canonical test lanes and multiprocess probes, then push a new branch. Never force-push or replace fork main. Existing installed processes must restart at a safe boundary to use new locking code.

Secret exposure audit: No secret values were printed. Source/test archives contain code and synthetic data only; no real profile or credential files were copied.
