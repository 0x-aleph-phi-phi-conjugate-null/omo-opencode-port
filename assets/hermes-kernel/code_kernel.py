"""Hermes session-kernel runner (vendored minimal runtime).

Provenance: adapted from hermes-agent tools/code_kernel.py
(KERNEL_RUNNER_SOURCE / RUNNER_CELL_SOURCE, Nous Research, MIT; see
LICENSE-Hermes.txt and README.md in this directory). The cell source
below is the upstream generated runner cell verbatim; the framing,
spill, and main loop are the upstream KERNEL_RUNNER_SOURCE tail with
the Windows parent-process watchdog dropped (the host owns kernel
lifetime and kills the process directly).

Wire protocol: one JSON request per stdin line {"id", "code", "cwd"?};
replies framed on stdout as <SENTINEL> <byte-length>\n<json> where
SENTINEL comes from the HERMES_KERNEL_SENTINEL env var. The payload is
run_cell's dict {id,status,stdout,stderr,traceback,execution_count,
cwd,stdout_clipped,stderr_clipped,stale_modules,stdout_spill_path}.
"""
import contextlib
import io
import json
import os
import sys
import traceback

_SENTINEL = os.environ["HERMES_KERNEL_SENTINEL"]
_CAPTURE_LIMIT = 1000000
_SPILL_DIR = os.environ.get("HERMES_KERNEL_SPILL_DIR", "")
_SPILL_CAP = 5000000

_real_stdout = sys.stdout

GLOBALS = {"__name__": "__main__", "__builtins__": __builtins__}
# Only terminal-initiated cwd changes override Python's own os.chdir between cells.
_LAST_TERMINAL_CWD = None
# Relative PYTHONPATH components (an empty one means the cwd) were made absolute against the
# launch directory at startup; a terminal cd re-roots them so imports resolve where a fresh
# kernel in that directory would.
def _rooted(root, component):
    return os.path.normpath(os.path.join(root, component))


def _capture_pythonpath_block():
    """Keep one record per configured component, even when startup deduplicated its path."""
    components = os.environ.get("PYTHONPATH", "").split(os.pathsep)
    if all(os.path.isabs(part) for part in components):
        return []
    try:
        launch = os.getcwd()
    except OSError:
        return []
    # Skip the runner. Startup hooks may insert paths anywhere before we run.
    owners = {entry: entry for entry in reversed(sys.path[1:]) if isinstance(entry, str)}
    block = []
    for part in components:
        path = _rooted(launch, part)
        if path in owners:
            block.append((part, owners[path]))
    return block


_PYTHONPATH_BLOCK = _capture_pythonpath_block()


def _move_to_terminal_cwd(new_cwd):
    global _PYTHONPATH_BLOCK
    os.chdir(new_cwd)
    if not _PYTHONPATH_BLOCK:
        return
    root = os.getcwd()
    # Identify startup strings by identity so a cell's equal-valued additions stay put.
    slots = {id(entry): i for i, entry in reversed(list(enumerate(sys.path))) if i}
    moved, owners, replacements = [], {}, {}
    position = 0
    for part, entry in _PYTHONPATH_BLOCK:
        slot = slots.get(id(entry))
        if slot is None:  # a cell removed this entry
            continue
        replacements.setdefault(slot, [])
        # A duplicate that becomes distinct belongs after all preceding components,
        # not necessarily beside the entry it shared in the previous directory.
        position = max(position, slot)
        path = _rooted(root, part)
        if path not in owners:
            owners[path] = path
            replacements[position].append(path)
        moved.append((part, owners[path]))
    sys.path[:] = [path for i, entry in enumerate(sys.path) for path in replacements.get(i, (entry,))]
    _PYTHONPATH_BLOCK = moved


def _clip(text):
    return (text, False) if len(text) <= _CAPTURE_LIMIT else (text[:_CAPTURE_LIMIT], True)


_MODULE_RECORDS = {}
_STDLIB_PREFIX = os.path.dirname(os.__file__) + os.sep
_INSTALLED_MARKERS = (os.sep + "site-packages" + os.sep, os.sep + "dist-packages" + os.sep)


def _edited_modules(report):
    """Record the source mtime and import spec of every imported project module; with
    *report*, name those whose file changed while the same import stayed loaded (a reload or
    re-import installs a new spec, so it is not named). Each change is named once."""
    edited = []
    for name, module in list(sys.modules.items()):
        try:
            # Read the module dict directly: attribute access would trigger lazy loaders.
            fields = object.__getattribute__(module, "__dict__")
            path, spec = fields.get("__file__"), fields.get("__spec__")
            if (not isinstance(name, str) or not isinstance(path, str) or not path.endswith(".py")
                    or path.startswith(_STDLIB_PREFIX) or any(marker in path for marker in _INSTALLED_MARKERS)):
                continue
            mtime = os.stat(path).st_mtime_ns
        except Exception:  # anything may sit in sys.modules
            continue
        seen = _MODULE_RECORDS.get(name)
        if report and seen is not None and seen[0] != mtime and seen[1] is spec:
            edited.append(name)
        if report or seen is None or seen[1] is not spec:
            _MODULE_RECORDS[name] = (mtime, spec)
    return sorted(edited)


def _scan_edited_modules(report):
    """The scan reads state a cell may have left in any shape; it must never fail a cell."""
    try:
        return _edited_modules(report)
    except Exception:
        return []


def _starting_directory():
    """Where this cell's relative paths resolve: an earlier cell may have moved or removed it."""
    try:
        return os.getcwd()
    except OSError:
        return ""


def run_cell(request, execution_count):
    """Exec one cell; returns (response payload, FULL stdout text)."""
    global _LAST_TERMINAL_CWD
    out, err = io.StringIO(), io.StringIO()
    status, trace = "ok", ""
    # An imported module keeps the code it was loaded with: name the ones edited on disk since
    # the last cell, so a fix that "still fails" is not mistaken for a wrong fix.
    stale_modules = _scan_edited_modules(True)
    started_in = ""
    try:
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            # The session's terminal cwd moves the cell, not the kernel. Only a CHANGED terminal
            # cwd overrides a cell's own os.chdir, so Python-side chdir still persists otherwise.
            terminal_cwd = request.get("cwd")
            if terminal_cwd and terminal_cwd != _LAST_TERMINAL_CWD:
                _move_to_terminal_cwd(terminal_cwd)
                _LAST_TERMINAL_CWD = terminal_cwd
            started_in = _starting_directory()
            exec(compile(request["code"], "<cell>", "exec"), GLOBALS)
    except SystemExit as exc:
        status, trace = "exit", "SystemExit: " + repr(exc.code)
    except BaseException:
        status, trace = "error", traceback.format_exc()
    _scan_edited_modules(False)  # modules this cell imported are watched from now on
    stdout_text, stdout_clipped = _clip(out.getvalue())
    stderr_text, stderr_clipped = _clip(err.getvalue())
    return {
        "stale_modules": stale_modules,
        "id": request.get("id", ""), "status": status,
        "stdout": stdout_text, "stderr": stderr_text,
        "stdout_clipped": stdout_clipped, "stderr_clipped": stderr_clipped,
        "traceback": trace, "execution_count": execution_count, "cwd": started_in,
    }, out.getvalue()


def _spill(text, spill_name):
    """Best-effort: write the full stdout to disk, return its path or ""."""
    if not _SPILL_DIR:
        return ""
    try:
        spill_path = os.path.join(_SPILL_DIR, spill_name)
        fd = os.open(spill_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL
                     | getattr(os, "O_NOFOLLOW", 0), 0o600)
        try:
            f = os.fdopen(fd, "w", encoding="utf-8", errors="replace")
        except Exception:
            os.close(fd)
            raise
        with f:
            f.write(text[:_SPILL_CAP])
            if len(text) > _SPILL_CAP:
                f.write("\n\n[... spill capped ...]")
        return spill_path
    except Exception:
        return ""


def _reply(payload):
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    _real_stdout.buffer.write(("\n" + _SENTINEL + " " + str(len(body)) + "\n").encode("utf-8"))
    _real_stdout.buffer.write(body)
    _real_stdout.buffer.flush()


def main():
    execution_count = 0
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            request = json.loads(line)
        except ValueError:
            continue
        execution_count += 1
        payload, full_stdout = run_cell(request, execution_count)
        payload["stdout_spill_path"] = (
            _spill(full_stdout, "cell_%06d_stdout.txt" % execution_count)
            if payload["stdout_clipped"] else ""
        )
        _reply(payload)
        if payload["status"] == "exit":
            break


if __name__ == "__main__":
    main()
