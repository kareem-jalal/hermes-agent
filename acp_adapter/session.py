"""ACP session manager — maps ACP sessions to Hermes AIAgent instances.

Sessions are persisted to the shared SessionDB (``~/.hermes/state.db``) so they
survive process restarts and appear in ``session_search``; ``load_session`` /
``resume_session`` after an editor reconnect restore the full history from there.
"""
from __future__ import annotations

from hermes_constants import get_hermes_home, translate_cwd_for_wsl_backend, windows_path_to_wsl

import copy
import json
import logging
import os
import re
import sys
import threading
import time
import uuid
from datetime import datetime, timezone
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional

logger = logging.getLogger(__name__)


def _require_local_writable_backend() -> None:
    from hermes_cli.config import load_config
    config = load_config()
    backend = os.getenv("TERMINAL_ENV") or (config.get("terminal") or {}).get("backend") or "local"
    if backend != "local":
        raise ValueError("Writable cross-source ACP requires a local terminal backend; remote cwd authority is unvalidated")


def _translate_acp_cwd(cwd: str) -> str:
    """Translate Windows ACP cwd values (``E:\\Projects``, ``\\\\wsl.localhost\\``) to POSIX form
    when Hermes runs in WSL so agents, tools, and persisted sessions agree; no-op elsewhere."""
    return translate_cwd_for_wsl_backend(str(cwd))


def _normalize_cwd_for_compare(cwd: str | None) -> str:
    expanded = os.path.expanduser(str(cwd or ".").strip() or ".")

    # Windows drive paths -> WSL mount form so history filters match across hosts.
    translated = windows_path_to_wsl(expanded)
    if translated is not None:
        expanded = translated
    elif re.match(r"^/mnt/[A-Za-z]/", expanded):
        expanded = f"/mnt/{expanded[5].lower()}/{expanded[7:]}"

    # realpath resolves symlink aliases (macOS ``/var`` vs ``/private/var``, ``/tmp`` vs
    # ``/private/tmp``) that otherwise drop a workspace's own sessions; it is lexical
    # for missing paths (e.g. WSL-translated drives).
    try:
        # Resolve symlink aliases so equivalent spellings of the same directory compare equal — macOS
        # reports editor workspaces as ``/var/...`` while sessions get stored under ``/private/var/...``
        # (and ``/tmp`` vs ``/private/tmp``), which made ACP history filters silently drop a workspace's own
        # sessions. WSL-translated Windows drives — keep the previous normpath behavior. Ported from
        # PrimeIntellect-ai/prime-agent#628.
        return os.path.realpath(expanded)
    except OSError:
        return os.path.normpath(expanded)


def _build_session_title(title: Any, preview: Any, cwd: str | None) -> str:
    leaf = os.path.basename(str(cwd or "").rstrip("/\\"))
    return str(title or "").strip() or str(preview or "").strip() or leaf or "New thread"


def _format_updated_at(value: Any) -> str | None:
    if value is None or (isinstance(value, str) and value.strip()):
        return value
    try:
        return datetime.fromtimestamp(float(value), tz=timezone.utc).isoformat()
    except Exception:
        return None


def _updated_at_sort_key(value: Any) -> float:
    if isinstance(value, (int, float)):
        return float(value)
    raw = str(value).strip() if value is not None else ""
    if not raw:
        return float("-inf")
    for parse in (lambda s: datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp(), float):
        try:
            return parse(raw)
        except Exception:
            continue
    return float("-inf")


def _acp_stderr_print(*args, **kwargs) -> None:
    """Route incidental AIAgent output to stderr; ACP reserves stdout for JSON-RPC."""
    kwargs.setdefault("file", sys.stderr)
    print(*args, **kwargs)


def _register_task_cwd(task_id: str, cwd: str) -> None:
    """Bind a task/session id to the editor cwd for tools. Zed may send a Windows cwd while
    the ACP process runs in WSL; tools need the WSL mount or subprocess creation fails."""
    if not task_id:
        return
    try:
        from tools.terminal_tool import register_task_env_overrides
        register_task_env_overrides(task_id, {"cwd": _translate_acp_cwd(cwd)})
    except Exception:
        logger.debug("Failed to register ACP task cwd override", exc_info=True)


def _expand_acp_enabled_toolsets(toolsets: List[str] | None = None,
                                 mcp_server_names: List[str] | None = None) -> List[str]:
    """Return ACP toolsets plus explicit MCP server toolsets for this session."""
    names = [n for n in (toolsets or ["hermes-acp"]) if n]
    names += [f"mcp-{s}" for s in (mcp_server_names or []) if s]
    return list(dict.fromkeys(names))


def _parse_model_config(mc: Any) -> dict:
    """Decode a persisted model_config JSON blob; ``{}`` when absent/invalid/non-dict."""
    try:
        meta = json.loads(mc) if mc else None
    except (json.JSONDecodeError, TypeError):
        meta = None
    return meta if isinstance(meta, dict) else {}


def _existing_recorded_cwd(value: Any) -> str | None:
    """Only host-valid absolute directories; never remap workstation history."""
    if isinstance(value, str) and os.path.isabs(value) and os.path.isdir(value):
        return value
    return None


def _discovery_cwd(row: dict, meta: dict) -> str | None:
    # Explicit consent is authoritative, including when its directory disappears.
    # Falling back in that case would advertise a different execution workspace.
    if "acp_execution_binding" in meta:
        binding = meta["acp_execution_binding"]
        return _existing_recorded_cwd(binding.get("cwd")) if isinstance(binding, dict) else None
    return _existing_recorded_cwd(meta.get("cwd")) or _existing_recorded_cwd(row.get("cwd"))


def _session_info(sid: str, cwd: str | None, model: Any, history_len: int, title: Any, preview: Any,
                  updated_at: Any) -> Dict[str, Any]:
    return {"session_id": sid, "cwd": cwd, "model": model, "history_len": history_len,
            "title": _build_session_title(title, preview, cwd), "updated_at": _format_updated_at(updated_at)}


def _first_user_preview(history: List[Dict[str, Any]], default: str) -> str:
    return next((str(m.get("content") or "").strip() for m in history
                 if m.get("role") == "user" and str(m.get("content") or "").strip()), default)


@dataclass
class SessionState:
    """Tracks per-session state for an ACP-managed Hermes agent."""

    session_id: str
    agent: Any  # AIAgent instance
    cwd: str = "."
    model: str = ""
    history: List[Dict[str, Any]] = field(default_factory=list)
    cancel_event: Any = None  # threading.Event
    is_running: bool = False
    queued_prompts: List[str] = field(default_factory=list)
    runtime_lock: Any = field(default_factory=threading.Lock)
    current_prompt_text: str = ""
    interrupted_prompt_text: str = ""
    # Per-session allocator for ACP assistant messageIds (lazily created by
    # the server so streamed chunks group into distinct assistant replies).
    message_ids: Any = None
    source: str = "acp"
    read_only: bool = False


class SessionManager:
    """Thread-safe manager for ACP sessions backed by Hermes AIAgent instances.

    Sessions are held in-memory for fast access **and** persisted to the shared
    SessionDB so they survive restarts and are searchable via ``session_search``."""

    def __init__(self, agent_factory=None, db=None):
        """``agent_factory``: AIAgent-like factory (tests); default builds a real AIAgent from
        the runtime provider config. ``db``: SessionDB; default lazily opens ``~/.hermes/state.db``."""
        self._sessions: Dict[str, SessionState] = {}
        self._lock = threading.Lock()
        self._agent_factory = agent_factory
        self._db_instance = db  # None → lazy-init on first use

    # ---- public API ---------------------------------------------------------

    def create_session(self, cwd: str = ".") -> SessionState:
        """Create a new session with a unique ID and a fresh AIAgent."""
        cwd = _translate_acp_cwd(cwd)
        session_id = str(uuid.uuid4())
        agent = self._make_agent(session_id=session_id, cwd=cwd)
        state = self._install_state(session_id, agent, cwd, getattr(agent, "model", "") or "", [])
        logger.info("Created ACP session %s (cwd=%s)", session_id, cwd)
        return state

    def get_session(self, session_id: str) -> Optional[SessionState]:
        """Return the session, transparently restoring it from the DB (e.g. after
        a process restart) when it is not in memory; ``None`` if unknown."""
        with self._lock:
            state = self._sessions.get(session_id)
        return state if state is not None else self._restore(session_id)

    def fork_session(self, session_id: str, cwd: str = ".") -> Optional[SessionState]:
        """Deep-copy a session's history into a new session."""
        cwd = _translate_acp_cwd(cwd)
        original = self.get_session(session_id)  # checks DB too
        if original is None:
            return None
        new_id = str(uuid.uuid4())
        agent = self._make_agent(session_id=new_id, cwd=cwd, model=original.model or None)
        model = getattr(agent, "model", original.model) or original.model
        state = self._install_state(new_id, agent, cwd, model, copy.deepcopy(original.history))
        logger.info("Forked ACP session %s -> %s", session_id, new_id)
        return state

    def list_sessions(self, cwd: str | None = None) -> List[Dict[str, Any]]:
        """Read current-profile metadata across sources; unknown cwd stays None.

        The standard ACP list requires a usable host directory. Historical cwd
        enables discovery, not write consent; external loads remain read-only
        without an explicit future execution binding. Enumeration never constructs
        agents or creates a database.
        """
        normalized_cwd = _normalize_cwd_for_compare(cwd) if cwd else None
        db = self._db_instance
        owned_reader = False
        persisted_rows: dict[str, dict[str, Any]] = {}
        try:
            if db is None and (get_hermes_home() / "state.db").is_file():
                from hermes_state import SessionDB
                db = SessionDB(db_path=get_hermes_home() / "state.db", read_only=True)
                owned_reader = True
            for row in (db.list_sessions_rich(limit=1000) if db is not None else ()):
                persisted_rows[str(row["id"])] = dict(row)
        except Exception:
            logger.debug("Failed to load ACP sessions from DB", exc_info=True)
        finally:
            if owned_reader:
                db.close()

        def _matches(session_cwd: str) -> bool:
            return not normalized_cwd or bool(session_cwd and _normalize_cwd_for_compare(session_cwd) == normalized_cwd)

        # In-memory sessions first.
        with self._lock:
            seen_ids = set(self._sessions.keys())
            results = []
            for s in self._sessions.values():
                if not s.history or not _matches(s.cwd):
                    continue
                persisted = persisted_rows.get(s.session_id, {})
                results.append(_session_info(
                    s.session_id, s.cwd, s.model, len(s.history), persisted.get("title"),
                    _first_user_preview(s.history, persisted.get("preview") or ""),
                    persisted.get("last_active") or persisted.get("started_at") or time.time(),
                ))

        # Then persisted sessions not currently in memory.
        for sid, row in persisted_rows.items():
            message_count = int(row.get("message_count") or 0)
            meta = _parse_model_config(row.get("model_config"))
            session_cwd = _discovery_cwd(row, meta)
            if sid in seen_ids or message_count <= 0 or not _matches(session_cwd):
                continue
            results.append(_session_info(
                sid, session_cwd, row.get("model") or "", message_count, row.get("title"),
                row.get("preview"), row.get("last_active") or row.get("started_at"),
            ))

        for info in results:
            row = persisted_rows.get(info["session_id"], {})
            info["source"] = row.get("source") or "acp"
            info["historical_cwd"] = _parse_model_config(row.get("model_config")).get("cwd") or row.get("cwd")
        results.sort(key=lambda item: _updated_at_sort_key(item.get("updated_at")), reverse=True)
        return results

    def bind_workspace(self, session_id: str, cwd: str) -> None:
        """Explicit consent for future ACP execution, never historical cwd repair."""
        from agent.session_flock import SessionFlock
        _require_local_writable_backend()
        cwd = _translate_acp_cwd(cwd)
        if not os.path.isabs(cwd) or not os.path.isdir(cwd):
            raise ValueError("External session cwd must be an absolute existing directory")
        cwd = os.path.realpath(cwd)
        db = self._get_db()
        if db is None:
            raise RuntimeError("Session database unavailable")
        lock = SessionFlock(db.db_path, db._session_turn_lease_key(session_id))
        if not lock.acquire(wait_seconds=0):
            raise RuntimeError("Session busy; binding was not changed")
        try:
            db.bind_acp_execution_lineage(session_id, cwd)
        finally:
            lock.release()

    def _external_history(self, db, session_id, *, writable):
        """Read a continuation snapshot; keep the public ACP handle unchanged.

        Recheck after loading because atomic publication need not hold a flock.
        A subsequent publication is an ordinary post-refresh change, not live sync.
        """
        for _ in range(100):
            head = db.get_compression_tip(session_id)
            history = db.get_messages_as_conversation(head, repair_alternation=True, include_row_ids=writable)
            if head == db.get_compression_tip(session_id):
                return head, history
        raise RuntimeError("Session busy; compression changed during refresh")

    def update_cwd(self, session_id: str, cwd: str) -> Optional[SessionState]:
        """Update the working directory for a session and its tool overrides."""
        cwd = _translate_acp_cwd(cwd)
        with self._lock:
            state = self._sessions.get(session_id)
        if state is None:
            state = self._restore(session_id, cwd=cwd)
        if state is None:
            return None
        if state.source != "acp" and (not os.path.isabs(cwd) or not os.path.isdir(cwd)):
            raise ValueError("External session cwd must be an absolute existing directory")
        if state.source != "acp":
            if state.is_running:
                raise RuntimeError("Session busy; refresh refused")
            if not state.read_only and os.path.realpath(cwd) != os.path.realpath(state.cwd):
                raise ValueError("Workspace binding mismatch")
            db = self._get_db()
            head, state.history = self._external_history(db, session_id, writable=not state.read_only)
            state.agent.session_id = head
        state.cwd = cwd
        _register_task_cwd(session_id, cwd)
        self._persist(state)
        return state

    def save_session(self, session_id: str) -> None:
        """Persist a session; called by the server after prompt completion,
        history-mutating slash commands, and model switches."""
        with self._lock:
            state = self._sessions.get(session_id)
        if state is not None:
            self._persist(state)

    # ---- persistence via SessionDB ------------------------------------------

    def _install_state(self, session_id: str, agent: Any, cwd: str, model: str,
                       history: List[Dict[str, Any]], *, persist: bool = True) -> SessionState:
        """Build a SessionState, register it in memory, bind its cwd for tools, optionally persist."""
        state = SessionState(session_id=session_id, agent=agent, cwd=cwd, model=model,
                             history=history, cancel_event=threading.Event())
        with self._lock:
            self._sessions[session_id] = state
        _register_task_cwd(session_id, cwd)
        if persist:
            self._persist(state)
        return state

    def _get_db(self):
        """Lazily initialise the SessionDB; ``None`` if unavailable (e.g. import error in a
        minimal test env). ``HERMES_HOME`` is resolved here, not via the import-time
        ``DEFAULT_DB_PATH``, so test fixtures that change the env var later are honoured."""
        if self._db_instance is None:
            try:
                from hermes_state import SessionDB
                self._db_instance = SessionDB(db_path=get_hermes_home() / "state.db")
            except Exception:
                logger.debug("SessionDB unavailable for ACP persistence", exc_info=True)
        return self._db_instance

    def _persist(self, state: SessionState) -> None:
        """Create/update the session record, then sync the live message set."""
        if state.read_only or state.source != "acp":
            # External agents append through the common runner. Never replace
            # canonical rows or overwrite origin runtime metadata after unlock.
            return
        db = self._get_db()
        if db is None:
            return

        # Ensure model is a plain string (not a MagicMock or other proxy).
        model_str = str(state.model) if state.model else None
        session_meta = {"cwd": state.cwd}
        for key in ("provider", "base_url", "api_mode"):
            value = getattr(state.agent, key, None)
            if isinstance(value, str) and value.strip():
                session_meta[key] = value.strip()

        try:
            if db.get_session(state.session_id) is None:
                if not state.history:
                    # Empty editor probes stay ephemeral; copied fork history persists.
                    return
                db.create_session(session_id=state.session_id, source="acp", model=model_str,
                                  model_config=session_meta)
            else:
                try:
                    db.update_session_meta(state.session_id, json.dumps(session_meta), model_str)
                except Exception:
                    logger.debug("Failed to update ACP session metadata", exc_info=True)

            # An agent that owns persistence to this same DB already flushed the transcript
            # incrementally (append_message) and keeps pre-compaction turns as archived
            # active=0 rows; replace_messages() would DELETE those (and, after a compression
            # id rotation, clobber the ended parent transcript). Skip it in that case.
            # Calling replace_messages() here would then be a redundant double-write that DELETEs exactly
            # those archived rows (and, after a compression-driven id rotation where agent.session_id no
            # longer equals state.session_id, clobbers the ended parent transcript) — silent data loss for
            # any ACP conversation long enough to compress. Only fall back to the destructive atomic replace
            # when the agent is NOT persisting itself to this DB (e.g. a test agent factory, or a fresh
            # create/fork whose copied history the agent has not flushed yet). That path still rolls back on
            # a mid-rewrite failure so the previously persisted conversation survives (salvaged from
            # #13675).
            agent = state.agent
            if getattr(agent, "_session_db", None) is db and getattr(agent, "_session_db_created", False):
                return
            # A non-owning agent (model switch, /restore: fresh agent, _session_db_created=False)
            # may still sit on archived rows, so replace ONLY the active=1 set: on a fresh
            # create/fork every row is active (== full replace), and archived rows survive.
            # Unconditional because an existence probe would fail OPEN on DB error and can
            # race a concurrent archive_and_compact. Still rolls back on mid-rewrite failure.
            db.replace_messages(state.session_id, state.history, active_only=True)
        except Exception:
            logger.warning("Failed to persist ACP session %s", state.session_id, exc_info=True)

    def _restore(self, session_id: str, cwd: str | None = None) -> Optional[SessionState]:
        """Restore ACP execution or an explicitly bound, read-only external view.

        External views must not become a second writer of the canonical session.
        Their editor cwd is ephemeral, not a rewrite of historical provenance.
        """
        db = self._get_db()
        if db is None:
            return None
        try:
            row = db.get_session(session_id)
        except Exception:
            logger.debug("Failed to query DB for ACP session %s", session_id, exc_info=True)
            return None
        if row is None:
            return None
        external = row.get("source") != "acp"
        if external and cwd is None:
            return None  # external sessions require explicit editor binding
        if external and (not os.path.isabs(cwd) or not os.path.isdir(cwd)):
            raise ValueError("External session cwd must be an absolute existing directory")

        meta = _parse_model_config(row.get("model_config"))
        binding = meta.get("acp_execution_binding", {}).get("cwd")
        writable_external = external and bool(binding)
        if writable_external:
            _require_local_writable_backend()
        if writable_external and os.path.realpath(cwd) != binding:
            raise ValueError("Workspace binding mismatch")
        cwd, model = cwd if cwd is not None else meta.get("cwd", "."), row.get("model") or None

        # repair_alternation: this list becomes the resumed agent's LIVE conversation; a durable
        # ``user;user`` violation in state.db would otherwise re-fire the pre-request repair every request.
        head = session_id
        try:
            if external:
                head, history = self._external_history(db, session_id, writable=writable_external)
            else:
                history = db.get_messages_as_conversation(session_id, repair_alternation=True)
        except Exception:
            logger.warning("Failed to load messages for ACP session %s", session_id, exc_info=True)
            history = []

        from hermes_state import SessionDB
        runtime = SessionDB.session_gateway_runtime(row)
        try:
            agent = self._make_agent(
                session_id=head, cwd=cwd, model=model, api_mode=runtime.get("api_mode"),
                requested_provider=runtime.get("provider"),
                base_url=runtime.get("base_url"),
                **({"read_only": True} if external and not writable_external else {}))
        except Exception:
            logger.warning("Failed to recreate agent for ACP session %s", session_id, exc_info=True)
            return None
        state = self._install_state(session_id, agent, cwd, model or getattr(agent, "model", "") or "",
                                    history, persist=False)
        if external:
            agent.session_id = head
        state.source = row.get("source") or "acp"
        state.read_only = external and not writable_external
        logger.info("Restored ACP session %s from DB (%d messages)", session_id, len(history))
        return state

    # ---- internal -----------------------------------------------------------

    def _make_agent(self, *, session_id: str, cwd: str, model: str | None = None,
                    requested_provider: str | None = None, base_url: str | None = None, api_mode: str | None = None,
                    read_only: bool = False):
        if self._agent_factory is not None:
            return self._agent_factory()

        from run_agent import AIAgent
        from hermes_cli.config import load_config
        from hermes_cli.runtime_provider import resolve_runtime_provider

        config = load_config()
        model_cfg = config.get("model")
        default_model, config_provider = "", None
        if isinstance(model_cfg, dict):
            default_model, config_provider = str(model_cfg.get("default") or ""), model_cfg.get("provider")
        elif isinstance(model_cfg, str):
            default_model = model_cfg.strip()

        configured_mcp_servers = [
            name for name, cfg in (config.get("mcp_servers") or {}).items()
            if not isinstance(cfg, dict) or cfg.get("enabled", True) is not False
        ]
        kwargs = {
            "platform": "acp", "quiet_mode": True, "session_id": session_id, "session_db": None if read_only else self._get_db(),
            "enabled_toolsets": _expand_acp_enabled_toolsets(["hermes-acp"], mcp_server_names=configured_mcp_servers),
            "model": model or default_model,
        }
        # Persisted custom is a billing class, not a credential route. Resolve
        # outside the permissive fallback: unknown routes must fail closed.
        restored_custom = requested_provider == "custom" and bool(base_url)
        if restored_custom:
            from hermes_cli.runtime_provider_custom import find_custom_provider_identity
            identity = find_custom_provider_identity(base_url)
            if not identity:
                raise ValueError("Cannot verify historical custom endpoint; select a configured provider")
            runtime = resolve_runtime_provider(requested=identity)
            # Names can collide across providers/custom_providers. Verify the
            # resolver's actual destination before pairing credentials with history.
            if (runtime.get("base_url") or "").strip().rstrip("/") != base_url.strip().rstrip("/"):
                raise ValueError("Cannot verify historical custom endpoint; select a configured provider")
        try:
            try:
                if not restored_custom:
                    runtime = resolve_runtime_provider(requested=requested_provider or config_provider)
            except Exception:
                if not requested_provider or requested_provider == config_provider:
                    raise
                runtime = resolve_runtime_provider(requested=config_provider)
                # A route fallback must not pair fresh credentials with a stale endpoint.
                base_url, api_mode = None, None
            kwargs.update({
                "provider": runtime.get("provider"), "api_mode": api_mode or runtime.get("api_mode"),
                "base_url": base_url or runtime.get("base_url"), "api_key": runtime.get("api_key"),
                "command": runtime.get("command"), "args": list(runtime.get("args") or []),
            })
        except Exception:
            logger.debug("ACP session falling back to default provider resolution", exc_info=True)

        _register_task_cwd(session_id, cwd)

        # Bounded wait for the background MCP discovery started by entry.py: the agent
        # snapshots tools once at build and never re-reads the registry, so without this
        # join a slow-but-reachable server would be invisible all session. ensure_* also
        # (re)starts discovery if the entry spawn never ran or connected zero servers.
        # Bounded by ``mcp_discovery_timeout`` (config.yaml, ~1.5s); late servers are
        # picked up by HermesACPAgent._schedule_mcp_late_refresh.
        try:
            from hermes_cli.mcp_startup import ensure_mcp_discovery_before_agent_build

            ensure_mcp_discovery_before_agent_build(logger=logger, thread_name="acp-mcp-discovery")
        except Exception:
            logger.debug("ACP: bounded MCP discovery wait failed", exc_info=True)

        agent = AIAgent(**kwargs)
        # Codex app-server sessions spawn lazily on the first turn; stamp the ACP
        # workspace so the Codex runtime starts from the editor cwd, not ours.
        agent.session_cwd = cwd
        # ACP stdio: stdout is protocol-only JSON-RPC; agent chatter goes to stderr.
        agent._print_fn = _acp_stderr_print
        return agent


# ---- BEGIN PLUGIN-COMPAT (revert-scheduled; see COMPAT_MANIFEST.md) ----
# Names external plugins imported from this module before the Sep 2026 decomposition.
# Internal code MUST NOT use these (scripts/check_compat_pointers.py fails CI if it does).
# The whole block is removed by reverting the commit that added it.
from threading import Lock  # noqa: F401,E402
# ---- END PLUGIN-COMPAT ----
