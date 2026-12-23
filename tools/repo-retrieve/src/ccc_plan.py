"""Read-only plan using the installed ccc walk and matcher; never imports its indexer.

Run under ccc's interpreter (as ccc_scope.py is). stdout is JSONL, one file per line.
Unreadable files abort the plan rather than silently undercounting the workload.
"""

import hashlib
import json
import math
import re
from importlib.metadata import PackageNotFoundError, version as package_version
import stat
import sys
from pathlib import Path, PurePath

from cocoindex_code.file_walk import build_matcher, iter_included_files
from cocoindex_code.settings import load_project_settings

# Inclusive tolerance for stray controls in otherwise valid UTF-8 text.
# Measured 2026-10-25: ccc 0.2.42 indexed a 6,441-byte Markdown fixture with
# one 0x08 as 7 chunks; it also indexed a NUL-bearing variant. This admission
# policy intentionally rejects NULs and control density above 0.1% to protect
# against binary content, rather than mirroring ccc's permissive decoding.
MAX_CONTROL_BYTE_DENSITY = 0.001

DATA_EXTENSIONS = {
    ".json",
    ".jsonl",
    ".csv",
    ".tsv",
    ".parquet",
    ".ndjson",
    ".log",
    ".lock",
    ".svg",
}


def kind(path: Path, text: str) -> str:
    if path.suffix.lower() in DATA_EXTENSIONS or path.name.lower().endswith(".min.js"):
        return "data"
    if path.suffix.lower() == ".ipynb" and text:
        notebook = json.loads(text)
        if any(cell.get("outputs") for cell in notebook.get("cells", [])):
            return "data"
    if not text:
        return "text"
    # Content rules also catch machine output with a code/prose extension.
    lines = text.splitlines()
    longest = max(map(len, lines), default=0)
    nonspace = [c for c in text if not c.isspace()]
    numeric_punctuation = sum(c.isdigit() or not c.isalnum() for c in nonspace)
    if longest > 4000 or (
        len(nonspace) > 200 and numeric_punctuation / len(nonspace) > 0.60
    ):
        return "data"
    if len(text) > 2000 and len(lines) < len(text) / 1000:
        return "data"
    return "text"


def main() -> None:
    root = Path(sys.argv[1]).resolve()
    settings = load_project_settings(root)
    if len(sys.argv) > 2 and sys.argv[2] == "--validate-excludes":
        request = json.load(sys.stdin)
        directories = {
            parent
            for path in request["paths"]
            for parent in PurePath(path).parents
            if parent != PurePath(".")
        }
        patterns = request["patterns"]
        # The caller supplies escaped exact paths, never general globs or
        # negations. Enforce that contract before using a single union matcher.
        literals = [re.sub(r"\\(.)", r"\1", pattern) for pattern in patterns]
        for literal, pattern in zip(literals, patterns, strict=True):
            escaped = "".join(
                f"\\{char}" if char in "\\*?[]{}!" else char for char in literal
            )
            if escaped != pattern:
                raise ValueError(
                    f"exclude suggestion must be an escaped exact path: {pattern}"
                )
        candidate = build_matcher(
            root,
            settings.include_patterns,
            [*settings.exclude_patterns, *patterns],
            settings.max_file_size,
        )
        pruned = {
            directory.as_posix()
            for directory in directories
            if not candidate.is_dir_included(directory)
        }
        # An exact exclusion can prune only its own directory and descendants.
        # Every ancestor is present, so its own path must appear in pruned.
        # Preserve independent answers, including directory names like x.json.
        safe = [literal not in pruned for literal in literals]
        print(json.dumps(safe))
        return
    matcher = build_matcher(
        root,
        settings.include_patterns,
        settings.exclude_patterns,
        settings.max_file_size,
    )
    # Policy lives in index-plan.ts. Metadata for every effective candidate is
    # retained, but rejected workloads never require unbounded content reads.
    # Limits arrive on stdin (`--limits -`): the last build's file list exceeds one argv string.
    if sys.argv[2:4] != ["--limits", "-"]:
        raise ValueError("planner requires content limits on stdin from index-plan.ts")
    limits = json.load(sys.stdin)
    allowances = limits.get("file_byte_allowances", {})
    try:
        installed = package_version("cocoindex-code")
    except PackageNotFoundError:
        installed = "unknown"  # never equals a recorded version: bill everything
    # Incremental charge: ccc re-embeds only files whose memo entry misses, so only
    # the files whose content the last completed build did not hold are billed (read,
    # classified, counted against the aggregate caps). Memo hits use extension and stat
    # estimates for corpus share. A different installed ccc may change process_file's
    # logic fingerprint, which misses every memo entry: then every file is billed.
    previous = limits.get("previous")
    incremental = previous is not None and limits.get("recorded_ccc") == installed
    held = {entry["path"]: entry for entry in previous or []}

    for name in allowances:
        candidate = root / name
        if candidate.resolve() != candidate or candidate.is_dir():
            raise ValueError(f"noncanonical file byte allowance: {name}")
    total_bytes = 0
    for absolute, relative in iter_included_files(root, root, matcher):
        if relative.as_posix() in allowances and absolute.resolve() != root / relative:
            raise ValueError(f"noncanonical candidate: {relative}")
        file_limit = allowances.get(relative.as_posix(), limits["max_file_bytes"])
        metadata = absolute.stat()
        size = metadata.st_size
        mtime_ms = metadata.st_mtime_ns // 1_000_000
        regular = stat.S_ISREG(metadata.st_mode)
        # The stored hash stands while size and mtime do; a same-size file with
        # another mtime is hashed to tell a touch from an edit.
        prior = held.get(relative.as_posix())
        digest = None
        if prior is not None and prior["size"] == size:
            if prior["mtime_ms"] == mtime_ms:
                digest = prior["sha256"]
            elif regular and size <= file_limit:
                with absolute.open("rb") as stream:
                    digest = hashlib.file_digest(stream, "sha256").hexdigest()
        is_billed = not (
            incremental and prior is not None and digest == prior["sha256"]
        )
        if is_billed:
            total_bytes += size
        blob = not regular
        listed_size = size
        category = kind(absolute, "")
        chunks = math.ceil(size / 800)
        if (
            is_billed
            and not blob
            and size <= file_limit
            and total_bytes <= limits["max_total_bytes"]
        ):
            with absolute.open("rb") as stream:
                # One extra byte detects growth after stat without reading a
                # concurrently growing file to EOF. Oversized files aren't opened.
                raw = stream.read(min(file_limit, limits["max_total_bytes"]) + 1)
            # A file left without a digest here exceeds a limit, so no build follows.
            if len(raw) <= min(file_limit, limits["max_total_bytes"]):
                digest = hashlib.sha256(raw).hexdigest()
                listed_size = len(raw)
            size = max(size, len(raw))
            total_bytes += size - metadata.st_size
            try:
                text = raw.decode("utf-8")
            except UnicodeDecodeError:
                blob = True
                text = ""
            control_bytes = sum(
                (byte < 32 and byte not in (9, 10, 12, 13)) or byte == 127
                for byte in raw
            )
            blob = (
                blob
                or b"\x00" in raw
                or control_bytes > len(raw) * MAX_CONTROL_BYTE_DENSITY
            )
            category = "data" if blob else kind(absolute, text)
            chunks = math.ceil(len(text) / 800) if text.strip() else 0
        if blob:
            category = "data"
        print(
            json.dumps(
                {
                    "path": relative.as_posix(),
                    "bytes": size,
                    "est_chunks": chunks,
                    "kind": category,
                    "blob": blob,
                    **({} if is_billed else {"billed": False}),
                    **(
                        {}
                        if digest is None
                        else {
                            "listed": {
                                "size": listed_size,
                                "mtime_ms": mtime_ms,
                                "sha256": digest,
                            }
                        }
                    ),
                }
            ),
            flush=True,
        )
    print(
        json.dumps({"type": "enumeration", "ccc": installed, "incremental": incremental}),
        flush=True,
    )


main()
