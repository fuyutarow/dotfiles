import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { afterAll, expect, test } from "bun:test";
import {
  mkdtemp,
  mkdir,
  writeFile,
  chmod,
  readFile,
  rm,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { uvCccScript } from "#src/ccc-engine.ts";
import { jsonOf, z } from "@dotfiles/hooks/zod.ts";

const roots: string[] = [];
afterAll(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});
const router = join(REPO_ROOT, "tools/repo-retrieve/src/repo-retrieve.ts");
const entry = join(REPO_ROOT, "config/cocoindex/ccc-entry.ts");
async function fixture() {
  const home = await mkdtemp(join(tmpdir(), "ccc-entry-"));
  roots.push(home);
  const vendor = join(home, "vendor");
  const project = join(home, "project");
  await mkdir(vendor);
  await mkdir(join(project, ".cocoindex_code"), { recursive: true });
  const settings = join(project, ".cocoindex_code/settings.yml");
  await writeFile(settings, "include_patterns: ['**/*.ts']\n");
  await writeFile(join(project, "source.ts"), "const value = 1;\n");
  const calls = join(home, "calls");
  const python = Bun.which("python3");
  expect(python).not.toBeNull();
  const interpreter = python ?? process.execPath;
  const pythonLib = join(vendor, "pythonlib", "cocoindex_code");
  await mkdir(pythonLib, { recursive: true });
  await writeFile(join(pythonLib, "__init__.py"), "");
  await writeFile(
    join(pythonLib, "settings.py"),
    "from pathlib import Path\nclass Settings:\n    include_patterns = ['**/*.ts']\n    exclude_patterns = []\n    max_file_size = 1000000\ndef load_project_settings(root):\n    result = Settings()\n    if 'payload.json' in (Path(root) / '.cocoindex_code/settings.yml').read_text(): result.include_patterns = ['**/*.json']\n    return result\n",
  );
  await writeFile(
    join(pythonLib, "file_walk.py"),
    "from pathlib import Path\nclass Matcher:\n    def __init__(self, includes): self.suffixes = tuple('.json' if 'json' in value else '.ts' for value in includes)\n    def is_dir_included(self, path): return True\n    def is_file_included(self, path): return Path(path).suffix in self.suffixes\ndef build_matcher(root, includes, excludes, max_file_size): return Matcher(includes)\ndef iter_included_files(root, current, matcher):\n    for path in Path(current).rglob('*'):\n        relative = path.relative_to(root)\n        if path.is_file() and not any(part.startswith('.') for part in relative.parts) and matcher.is_file_included(relative): yield path, relative\n",
  );
  const backend = uvCccScript(home);
  await mkdir(dirname(backend), { recursive: true });
  await writeFile(
    backend,
    `#!${interpreter}\nimport json, os, sys\nfrom pathlib import Path\nargs = sys.argv[1:]\nwith open(${JSON.stringify(calls)}, 'a') as stream: stream.write(json.dumps(args) + '\\n')\nif args and args[0] == 'index':\n    mapping = os.environ.get('COCOINDEX_CODE_DB_PATH_MAPPING', '')\n    if '=' in mapping:\n        source, target = mapping.split('=', 1)\n        db = Path(target) / Path.cwd().relative_to(source)\n    else: db = Path('.cocoindex_code')\n    db.mkdir(parents=True, exist_ok=True)\n    (db / 'target_sqlite.db').write_text('fixture')\nelif args and args[0] == 'status': print('Chunks: 10')\nelif args[:2] == ['daemon', 'status']: print('Projects:\\n  ' + os.getcwd() + ' [idle]')\nelif args and args[0] == 'search': print(json.dumps(args)); sys.exit(7)\n`,
  );
  // executable-ok: rr reads the engine's first line to find its interpreter, so it is a file of its own
  await chmod(backend, 0o755);
  const env = {
    ...process.env,
    HOME: home,
    XDG_STATE_HOME: join(home, "state"),
    XDG_RUNTIME_DIR: join(home, "runtime"),
    COCOINDEX_CODE_DB_PATH_MAPPING: "",
    REPO_RETRIEVE_AUTO_INDEX: "0",
    PYTHONPATH: join(vendor, "pythonlib"),
  };
  async function run(args: string[]) {
    const child = Bun.spawn(args, {
      cwd: project,
      env,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 15_000,
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { stdout, stderr, code };
  }
  const callSchema = z.array(z.string());
  const log = async (): Promise<string[][]> => {
    if (!(await Bun.file(calls).exists())) return [];
    const parsed = jsonOf(z.array(callSchema)).safeParse(
      `[${(await Bun.file(calls).text()).trim().split("\n").join(",")}]`,
    );
    return parsed.success ? parsed.data : [];
  };
  const ccc = (...args: string[]) => run([process.execPath, entry, ...args]);
  return { home, backend, run, ccc, log };
}

test("ccc as its makers describe it is carried out by rr; every other verb reaches the engine as it was typed", async () => {
  const f = await fixture();
  const original = await readFile(f.backend, "utf8");
  const indexed = await f.ccc("index");
  expect(indexed.code, indexed.stderr).toBe(0);
  expect(indexed.stdout).toContain("RESULT: INDEXED");
  await f.ccc(
    "search",
    "database",
    "pooling",
    "--lang",
    "python",
    "--limit",
    "5",
  );
  expect((await f.log()).at(-1)).toStrictEqual([
    "search",
    "--json",
    "--limit=5",
    "--offset=0",
    "--lang=python",
    "--",
    "database pooling",
  ]);
  await f.ccc("status");
  expect((await f.log()).at(-1)).toStrictEqual(["status"]);
  await f.ccc("index", "--help");
  expect((await f.log()).at(-1)).toStrictEqual(["index", "--help"]);
  expect(await readFile(f.backend, "utf8")).toBe(original);
});

test("rr admitted index reaches backend index exactly once and writes watermark", async () => {
  const f = await fixture();
  const result = await f.run([process.execPath, router, "index"]);
  expect(result.stderr).not.toContain("PLAN REFUSED");
  expect(result.code, result.stderr).toBe(0);
  expect((await f.log()).filter((args) => args[0] === "index")).toStrictEqual([
    ["index"],
  ]);
  expect(
    await Bun.file(
      join(f.home, ".local/share/cocoindex-code/db/project/INDEXED_AT"),
    ).exists(),
  ).toBe(true);
}, 20_000);

test("without uv's script ccc says how to install it", async () => {
  const f = await fixture();
  await rm(f.backend);
  const ran = await f.ccc("status");
  expect(ran.code).toBe(127);
  expect(ran.stderr).toContain("mise run cc:install-mcp");
});
