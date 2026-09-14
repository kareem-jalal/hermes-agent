"""Real process publication races serialize with lineage consent in SQLite."""
import multiprocessing
import pytest
from hermes_state import SessionDB
from acp_adapter.session import SessionManager


def publish(path, ready, go, result):
    db = SessionDB(db_path=path)
    try:
        ready.set()
        assert go.wait(20)
        db.publish_compression_child(parent_session_id="child", child_session_id="tip", source="telegram",
            messages=[{"role": "user", "content": "latest"}], require_compression_lease=False)
        result.put("published")
    finally:
        db.close()


@pytest.mark.linux_only
@pytest.mark.parametrize("publication_first", [False, True])
def test_binding_serializes_with_process_publication(tmp_path, publication_first):
    path = tmp_path / "state.db"
    db = SessionDB(db_path=path)
    ctx = multiprocessing.get_context("spawn")
    ready, go, result = ctx.Event(), ctx.Event(), ctx.Queue()
    db.create_session(session_id="parent", source="telegram")
    db.publish_compression_child(parent_session_id="parent", child_session_id="child", source="telegram",
        messages=[{"role": "user", "content": "summary"}], require_compression_lease=False)
    proc = ctx.Process(target=publish, args=(path, ready, go, result))
    proc.start()
    try:
        assert ready.wait(20)
        if publication_first:
            go.set()
            assert result.get(timeout=20) == "published"
            SessionManager(db=db).bind_workspace("parent", str(tmp_path))
        else:
            # Pause inside the binding transaction with the child process ready
            # to publish. The process cannot publish an unbound child in between.
            execute = db._execute_write
            def interleave(fn, *args, **kwargs):
                def transaction(conn):
                    go.set()
                    return fn(conn)
                return execute(transaction, *args, **kwargs)
            db._execute_write = interleave
            SessionManager(db=db).bind_workspace("parent", str(tmp_path))
            db._execute_write = execute
            assert result.get(timeout=20) == "published"
        proc.join(20)
        assert proc.exitcode == 0
        for sid in ("parent", "child", "tip"):
            assert db.get_session_model_config_value(sid, "acp_execution_binding")["cwd"] == str(tmp_path)
        with pytest.raises(RuntimeError, match="snapshot replacement refused"):
            db.replace_messages("tip", [{"role": "user", "content": "stale"}])
    finally:
        if proc.is_alive():
            proc.terminate()
            proc.join(10)
        db.close()
        result.close()
