# Writable ACP review corrections

This candidate corrects the independent review of `3beecbe79b` and is not a deployment approval.

- Explicit future workspace consent now binds all existing compression continuations from the stable root in one SQLite write transaction while holding the root flock. Conflicting descendant cwd aborts the entire transaction. Explicit branch/delegate/tool children remain independent. Publication is ordered by SQLite: existing children are included; later children inherit consent. Original IDs, source, historical cwd and other model metadata are unchanged.
- Common admission checks runtime and binding at the resolved destination after exclusion and rejects unbound/mismatched redirects from a bound handle. It releases both locks on refusal.
- Cached and fresh external loads follow the compression head and recheck it after loading history. The public ACP ID and origin provenance stay fixed; the internal agent targets the resolved child. This is explicit refresh, not live synchronization.
- One process-wide weak-handle at-fork hook replaces per-turn bound callbacks. Completed handles are collectible. Fork-only children still close inherited copies without unlocking the parent's flock.

## Regression coverage

New files:
- `tests/acp_adapter/test_existing_compression_binding.py`: parent/intermediate/tip binding; redirected answer survives stale replacement; conflicting descendant rollback; alternate continuation versus independent fork.
- `tests/acp_adapter/test_compression_refresh.py`: cached/fresh multi-hop load; publication during history read; stable public identity.
- `tests/acp_adapter/test_binding_publication_process.py`: spawned SQLite publisher before/during binding; all resulting rows protected.
- `tests/agent/test_session_flock_lifecycle.py`: 200 completed handles become collectible.
- `tests/agent/test_shared_binding_admission_race.py`: consent/publication between pre-lock probe and acquisition; native-runtime refusal; unbound noncompression redirect refusal.

Run through `HERMES_TEST_FILE_RETRIES=0 scripts/run_tests.sh`, never a real session DB. Existing fork/crash and synthetic Anthropic transport tests remain required gates. The known baseline FTS query-projection assertion is separate from these gates.

## Unchanged bounded contract

Linux, same host/local filesystem, effective local backend for every writer. Validated transport remains custom Omniroute `anthropic_messages`; other permitted full-history transports are not newly validated. Keep selected runtime pinned, micro-compaction disabled, and retention/deletion/administrative repair excluded during shared use. Workspace binding is explicit future execution consent, not historical cwd repair. No live sync or exactly-once populated-thread replay is claimed. Independent re-review and a separately authorized quiescent maintenance window are still required before deployment.
