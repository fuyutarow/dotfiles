"""How much a first index of argv[1] would compute. Run by ccc's own interpreter, so that ccc's matcher says which files count.

stdout: {"files": n, "bytes": n, "folders": ["name (bytes)", ...]} with the largest folders first.
"""

import json
import sys
from collections import Counter
from pathlib import Path

from cocoindex_code.file_walk import build_matcher, iter_included_files
from cocoindex_code.settings import load_project_settings

root = Path(sys.argv[1])
settings = load_project_settings(root)
matcher = build_matcher(root, settings.include_patterns, settings.exclude_patterns, settings.max_file_size)
folders: Counter[str] = Counter()
files = 0
for path, inside in iter_included_files(root, root, matcher):
    folders["/".join(inside.parts[:-1][:2]) or "."] += path.stat().st_size
    files += 1
json.dump(
    {
        "files": files,
        "bytes": sum(folders.values()),
        "folders": [f"{name} ({size})" for name, size in folders.most_common(5)],
    },
    sys.stdout,
)
