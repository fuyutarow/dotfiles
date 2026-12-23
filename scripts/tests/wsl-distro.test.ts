import { REPO_ROOT } from "@dotfiles/shared/src/repo-root.ts";
import { describe, expect, test } from "bun:test";
import {
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseManagedDistros } from "#root/wsl-keepalive.ts";
import {
  generatePlan,
  guestSetupScript,
  hostProvisionScript,
  normalizeManagedWslConfig,
  parseGuestUser,
  repairConfigLocal,
  unifiedConfigDiff,
  updateConfigLocal,
  validateOptions,
  writeAliasBlock,
  type Options,
} from "#root/wsl-distro.ts";

const options: Options = {
  name: "Ubuntu-Test",
  image: "Ubuntu-24.04",
  port: 2233,
  alias: "r99-test",
  user: "tester",
  host: "r99-lan",
  dryRun: true,
};

describe("wsl:distro argument contract and dry-run plan", () => {
  test("accepts the declared flags and rejects invalid host, alias, port, and positionals", () => {
    expect(validateOptions({ flags: { ...options }, _: [] })).toStrictEqual(
      options,
    );
    expect(
      validateOptions({ flags: { ...options, host: "other" }, _: [] }),
    ).toBeInstanceOf(Error);
    expect(
      validateOptions({ flags: { ...options, alias: "*" }, _: [] }),
    ).toBeInstanceOf(Error);
    expect(
      validateOptions({ flags: { ...options, port: 65536 }, _: [] }),
    ).toBeInstanceOf(Error);
    expect(
      validateOptions({ flags: { ...options }, _: ["unexpected"] }),
    ).toBeInstanceOf(Error);
  });

  test("honours --user, leaves it optional, and rejects a malformed login name", () => {
    const flags = { ...options, user: "fuyutarow" };
    expect(validateOptions({ flags, _: [] })).toMatchObject({
      user: "fuyutarow",
    });
    // optional: an adopted distro's /etc/wsl.conf may already name the user
    expect(
      validateOptions({ flags: { ...options, user: undefined }, _: [] }),
    ).toMatchObject({ user: undefined });
    expect(
      validateOptions({ flags: { ...options, user: "Bad User" }, _: [] }),
    ).toBeInstanceOf(Error);
    expect(
      validateOptions({ flags: { ...options, user: "a;b" }, _: [] }),
    ).toBeInstanceOf(Error);
  });

  test("--image is optional (adopt) and --host defaults to the r99 jump host", () => {
    expect(
      validateOptions({
        flags: { ...options, image: undefined, host: undefined },
        _: [],
      }),
    ).toMatchObject({ image: undefined, host: undefined });
    const plan = generatePlan({ ...options, host: undefined });
    expect(plan[0]?.argv.slice(0, 2)).toStrictEqual(["ssh", "r99"]);
  });

  test("generates host setup, local config, and final verification steps, with no wake step", () => {
    const plan = generatePlan(options, "cHVibGljLWtleQ==");
    expect(plan.map(({ label }) => label)).toStrictEqual([
      "install the distro if absent (adopt it if already installed), then configure sshd, the port drop-in, the login user and its authorized key over the Windows host",
      "write marked ~/.ssh/config.local block for r99-test (HostName 127.0.0.1, HostKeyAlias r99-test, Port 2233, ProxyJump r99-lan)",
      "verify ssh r99-test and print OS identity",
    ]);
    expect(
      plan.some(({ argv }) =>
        argv.some((part) => /wsl-wake|r99-u24/u.test(part)),
      ),
    ).toBe(false);
    const remote = plan[0]?.argv.join(" ") ?? "";
    expect(remote).toContain("ssh r99-lan");
    expect(remote).toContain("EncodedCommand");
    const script = Buffer.from(
      remote.split("EncodedCommand ")[1] ?? "",
      "base64",
    ).toString("utf16le");
    expect(script).toContain("wsl.exe --list --online");
    expect(script).toContain(
      "wsl.exe --install --distribution $Image --name $Distro --no-launch",
    );
    expect(script).toContain("Port 2233");
    expect(script).toContain("systemctl enable --now ssh");
    expect(plan[2]?.argv).toStrictEqual([
      "ssh",
      "r99-test",
      "uname -a; cat /etc/os-release | head -2",
    ]);
  });
});

describe("~/.ssh/config.local writer", () => {
  test("repairs a stale WSL block by adding its code alias and smart-open tag", () => {
    const fixture = [
      "# BEGIN dotfiles-wsl:r99-u26",
      "# WSL-Distro: r99-u26",
      "# WSL-Wake: off",
      "Host r99-u26",
      "    HostName localhost",
      "    Port 2226",
      "    User fuyu",
      "    ProxyJump r99",
      "# END dotfiles-wsl:r99-u26",
    ].join("\n");
    const expected = [
      "# BEGIN dotfiles-wsl:r99-u26",
      "# WSL-Distro: r99-u26",
      "# WSL-Wake: off",
      "Host r99-u26 r99-u26-code",
      "    Tag smart-open",
      "    HostName 127.0.0.1",
      "    HostKeyAlias r99-u26",
      "    Port 2226",
      "    User fuyu",
      "    ProxyJump r99",
      "# END dotfiles-wsl:r99-u26",
    ].join("\n");

    expect(normalizeManagedWslConfig(fixture).contents).toBe(expected);
    expect(normalizeManagedWslConfig(expected).contents).toBe(expected);
    expect(normalizeManagedWslConfig(fixture).blocks).toStrictEqual([
      {
        id: "r99-u26",
        missing: ["r99-u26-code alias", "Tag smart-open"],
      },
    ]);
  });

  test("repairs only managed blocks and is idempotent", () => {
    const fixture = [
      "Host unmanaged",
      "    HostName unmanaged.invalid",
      "",
      "# BEGIN dotfiles-wsl:r99-u26",
      "# WSL-Distro: Ubuntu-26.04",
      "Host r99-u26 r99-u26-code",
      "    HostName 100.110.117.86",
      "    Port 2226",
      "    User fuyu",
      "# END dotfiles-wsl:r99-u26",
      "",
      "# BEGIN dotfiles-wsl:r99-u24",
      "# WSL-Distro: Ubuntu-24.04",
      "Host r99-u24 r99-u24-code",
      "    Tag smart-open",
      "    HostName 100.110.117.86",
      "    Port 2222",
      "    User fuyu",
      "# END dotfiles-wsl:r99-u24",
    ].join("\n");
    const repaired = normalizeManagedWslConfig(fixture).contents;
    expect(repaired).toContain(
      "# BEGIN dotfiles-wsl:r99-u26\n# WSL-Distro: Ubuntu-26.04\nHost r99-u26 r99-u26-code\n    Tag smart-open\n    HostName 100.110.117.86\n    Port 2226\n    User fuyu\n# END dotfiles-wsl:r99-u26",
    );
    expect(repaired).toContain(
      "Host unmanaged\n    HostName unmanaged.invalid",
    );
    expect(repaired).toContain(
      "# BEGIN dotfiles-wsl:r99-u24\n# WSL-Distro: Ubuntu-24.04\nHost r99-u24 r99-u24-code\n    Tag smart-open",
    );
    expect(normalizeManagedWslConfig(repaired).contents).toBe(repaired);
  });

  test("changes only the Host line when a managed block already has smart-open", () => {
    const fixture = [
      "Host private-box",
      "    HostName private.invalid",
      "# BEGIN dotfiles-wsl:r99-u26",
      "# WSL-Distro: Ubuntu-26.04",
      "Host r99-u26",
      "    Tag smart-open",
      "    HostName localhost",
      "    Port 2226",
      "    User fuyu",
      "    ProxyJump r99",
      "# END dotfiles-wsl:r99-u26",
      "",
    ].join("\r\n");
    const expected = fixture
      .replace("Host r99-u26\r\n", "Host r99-u26 r99-u26-code\r\n")
      .replace(
        "HostName localhost\r\n",
        "HostName 127.0.0.1\r\n    HostKeyAlias r99-u26\r\n",
      );

    expect(normalizeManagedWslConfig(fixture).contents).toBe(expected);
    expect(normalizeManagedWslConfig(expected).contents).toBe(expected);
  });

  test("repairs a localhost block to 127.0.0.1 with a per-alias HostKeyAlias, idempotently", () => {
    const fixture = [
      "Host unmanaged",
      "    HostName localhost",
      "",
      "# BEGIN dotfiles-wsl:r99-u27",
      "# WSL-Distro: r99-u27",
      "Host r99-u27 r99-u27-code",
      "    Tag smart-open",
      "    HostName localhost",
      "    Port 2227",
      "    User fuyutarow",
      "    ProxyJump r99",
      "# END dotfiles-wsl:r99-u27",
      "",
    ].join("\n");
    const repaired = normalizeManagedWslConfig(fixture);
    expect(repaired.contents).toBe(
      fixture.replace(
        "    HostName localhost\n    Port 2227",
        "    HostName 127.0.0.1\n    HostKeyAlias r99-u27\n    Port 2227",
      ),
    );
    // the unmanaged block keeps its own `localhost`
    expect(repaired.contents).toContain(
      "Host unmanaged\n    HostName localhost",
    );
    expect(repaired.blocks).toStrictEqual([{ id: "r99-u27", missing: [] }]);
    expect(normalizeManagedWslConfig(repaired.contents).contents).toBe(
      repaired.contents,
    );
  });

  test("an existing HostKeyAlias and a direct-address HostName are left alone", () => {
    const fixture = [
      "# BEGIN dotfiles-wsl:r99-u27",
      "Host r99-u27 r99-u27-code",
      "    Tag smart-open",
      "    HostName 127.0.0.1",
      "    HostKeyAlias custom-key",
      "    Port 2227",
      "# END dotfiles-wsl:r99-u27",
      "# BEGIN dotfiles-wsl:r99-u26",
      "Host r99-u26 r99-u26-code",
      "    Tag smart-open",
      "    HostName 100.110.117.86",
      "    Port 2226",
      "# END dotfiles-wsl:r99-u26",
    ].join("\n");
    expect(normalizeManagedWslConfig(fixture).contents).toBe(fixture);
  });

  test("repairConfigLocal check mode shows the HostName and HostKeyAlias rewrite", async () => {
    const root = mkdtempSync(join(tmpdir(), "wsl-repair-loopback-"));
    const path = join(root, "config.local");
    writeFileSync(
      path,
      "# BEGIN dotfiles-wsl:box\nHost box box-code\n    Tag smart-open\n    HostName localhost\n    Port 2230\n# END dotfiles-wsl:box\n",
      { mode: 0o600 },
    );
    const result = await repairConfigLocal(path, true);
    expect(result).not.toBeInstanceOf(Error);
    if (result instanceof Error) return;
    expect(result.changed).toBe(true);
    expect(result.diff).toContain("-    HostName localhost");
    expect(result.diff).toContain("+    HostName 127.0.0.1");
    expect(result.diff).toContain("+    HostKeyAlias box");
    rmSync(root, { recursive: true, force: true });
  });

  test("check mode returns a unified diff and leaves a fixture untouched", async () => {
    const root = mkdtempSync(join(tmpdir(), "wsl-repair-check-"));
    const path = join(root, "config.local");
    const fixture =
      "# BEGIN dotfiles-wsl:box\nHost box\n# END dotfiles-wsl:box\n";
    writeFileSync(path, fixture, { mode: 0o600 });

    const result = await repairConfigLocal(path, true);

    expect(result).not.toBeInstanceOf(Error);
    if (result instanceof Error) return;
    expect(result.changed).toBe(true);
    expect(result.diff).toContain("--- a/~/.ssh/config.local");
    expect(result.diff).toContain("+Host box box-code");
    expect(result.diff).toContain("+    Tag smart-open");
    expect(readFileSync(path, "utf8")).toBe(fixture);
    expect(readdirSync(root)).toStrictEqual(["config.local"]);

    writeFileSync(
      path,
      fixture.replace("Host box\n", "Host box box-code\n    Tag smart-open\n"),
    );
    const clean = await repairConfigLocal(path, true);
    expect(clean).not.toBeInstanceOf(Error);
    if (clean instanceof Error) return;
    expect(clean).toStrictEqual({ changed: false, diff: "" });
    expect(readdirSync(root)).toStrictEqual(["config.local"]);
    rmSync(root, { recursive: true, force: true });
  });

  test("repair-config --check exits 1 for pending changes and 0 when clean", async () => {
    const root = mkdtempSync(join(tmpdir(), "wsl-repair-cli-check-"));
    const sshDir = join(root, ".ssh");
    const path = join(sshDir, "config.local");
    mkdirSync(sshDir, { mode: 0o700 });
    const fixture =
      "# BEGIN dotfiles-wsl:box\nHost box\n    Tag smart-open\n# END dotfiles-wsl:box\n";
    writeFileSync(path, fixture, { mode: 0o600 });
    const script = join(REPO_ROOT, "scripts/wsl-distro.ts");
    const runCheck = () =>
      Bun.spawn(["bun", script, "repair-config", "--check"], {
        env: { ...process.env, HOME: root },
        stdout: "pipe",
        stderr: "pipe",
      });

    const pending = runCheck();
    const [pendingOut, pendingErr, pendingExit] = await Promise.all([
      new Response(pending.stdout).text(),
      new Response(pending.stderr).text(),
      pending.exited,
    ]);
    expect(pendingExit).toBe(1);
    expect(pendingErr).toBe("");
    expect(pendingOut).toContain("+Host box box-code");
    expect(readFileSync(path, "utf8")).toBe(fixture);
    expect(readdirSync(sshDir)).toStrictEqual(["config.local"]);

    writeFileSync(path, fixture.replace("Host box\n", "Host box box-code\n"));
    const clean = runCheck();
    const [cleanOut, cleanErr, cleanExit] = await Promise.all([
      new Response(clean.stdout).text(),
      new Response(clean.stderr).text(),
      clean.exited,
    ]);
    expect(cleanExit).toBe(0);
    expect(cleanErr).toBe("");
    expect(cleanOut).toBe("");
    expect(readdirSync(sshDir)).toStrictEqual(["config.local"]);
    rmSync(root, { recursive: true, force: true });
  });

  test("apply backs up before atomic replacement, preserves mode, and skips clean files", async () => {
    const root = mkdtempSync(join(tmpdir(), "wsl-repair-apply-"));
    const path = join(root, "config.local");
    const fixture =
      "# BEGIN dotfiles-wsl:box\nHost box\n    Tag smart-open\n# END dotfiles-wsl:box\n";
    writeFileSync(path, fixture, { mode: 0o600 });
    const inodeBefore = statSync(path).ino;

    const result = await repairConfigLocal(path);

    expect(result).not.toBeInstanceOf(Error);
    if (result instanceof Error) return;
    expect(result.changed).toBe(true);
    expect(readFileSync(path, "utf8")).toBe(
      fixture.replace("Host box\n", "Host box box-code\n"),
    );
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(path).ino).not.toBe(inodeBefore);
    const backup = readdirSync(root).find((name) =>
      /^config\.local\.bak-\d{8}T\d{9}Z$/u.test(name),
    );
    expect(backup).toBeDefined();
    expect(readFileSync(join(root, backup ?? ""), "utf8")).toBe(fixture);
    expect(
      readdirSync(root).filter((name) => name.includes(".tmp-")).length,
    ).toBe(0);

    const inodeClean = statSync(path).ino;
    const entriesClean = readdirSync(root).toSorted();
    const clean = await repairConfigLocal(path);
    expect(clean).toStrictEqual({ changed: false, diff: "" });
    expect(statSync(path).ino).toBe(inodeClean);
    expect(readdirSync(root).toSorted()).toStrictEqual(entriesClean);
    rmSync(root, { recursive: true, force: true });
  });

  test("unified diff is empty for identical config and includes line context", () => {
    expect(unifiedConfigDiff("same\n", "same\n")).toBe("");
    expect(
      unifiedConfigDiff(
        "before\nHost box\nafter\n",
        "before\nHost box box-code\nafter\n",
      ),
    ).toContain(
      "@@ -1,3 +1,3 @@\n before\n-Host box\n+Host box box-code\n after",
    );
  });

  test("writes a ProxyJump/127.0.0.1 block with the given user, idempotently, leaving other blocks intact", async () => {
    const root = mkdtempSync(join(tmpdir(), "wsl-distro-config-"));
    const path = join(root, "config.local");
    const unrelated = `Host sol sol-code\n    HostName sol.invalid\n    User researcher\n`;
    const hostBlock = `# Windows host block note\nHost r99\n    HostName host.invalid\n    User fuyutarow\n`;
    writeFileSync(path, `${unrelated}\n${hostBlock}`);
    const spec = {
      id: "r99-test",
      distro: "Ubuntu-Test",
      port: 2233,
      user: "fuyutarow",
      proxyJump: "r99",
    };

    await updateConfigLocal(path, spec);
    const once = readFileSync(path, "utf8");
    expect(once).toContain(
      [
        "# BEGIN dotfiles-wsl:r99-test",
        "# WSL-Distro: Ubuntu-Test",
        "Host r99-test r99-test-code",
        "    Tag smart-open",
        "    HostName 127.0.0.1",
        "    HostKeyAlias r99-test",
        "    Port 2233",
        "    User fuyutarow",
        "    ProxyJump r99",
        "# END dotfiles-wsl:r99-test",
      ].join("\n"),
    );
    expect(once).toContain(unrelated.trimEnd());
    expect(once).toContain(hostBlock.trimEnd());
    // a Tailscale address is never written: the block depends on no in-VM tailscaled
    expect(once).not.toMatch(/HostName\s+100\./u);

    await updateConfigLocal(path, spec);
    expect(readFileSync(path, "utf8")).toBe(once);
    rmSync(root, { recursive: true, force: true });
  });

  test("a rewritten block keeps its WSL-Wake directive and can switch the jump host", () => {
    const before = [
      "Host unrelated",
      "    HostName unrelated.invalid",
      "",
      "# BEGIN dotfiles-wsl:r99-u27",
      "# WSL-Distro: r99-u27",
      "# WSL-Wake: off",
      "Host r99-u27 r99-u27-code",
      "    Tag smart-open",
      "    HostName 100.1.2.3",
      "    Port 22",
      "    User old",
      "# END dotfiles-wsl:r99-u27",
      "",
    ].join("\n");
    const after = writeAliasBlock(before, {
      id: "r99-u27",
      distro: "r99-u27",
      port: 2227,
      user: "fuyutarow",
      proxyJump: "r99-lan",
    });
    expect(after).toContain(
      [
        "# BEGIN dotfiles-wsl:r99-u27",
        "# WSL-Distro: r99-u27",
        "# WSL-Wake: off",
        "Host r99-u27 r99-u27-code",
        "    Tag smart-open",
        "    HostName 127.0.0.1",
        "    HostKeyAlias r99-u27",
        "    Port 2227",
        "    User fuyutarow",
        "    ProxyJump r99-lan",
        "# END dotfiles-wsl:r99-u27",
      ].join("\n"),
    );
    expect(after).toContain("Host unrelated\n    HostName unrelated.invalid");
  });

  test("wsl:repair accepts the block shape wsl:distro writes: no change, and the keepalive parser reads it", () => {
    const block = writeAliasBlock("", {
      id: "r99-u27",
      distro: "r99-u27",
      port: 2227,
      user: "fuyutarow",
      proxyJump: "r99",
    });
    expect(normalizeManagedWslConfig(block)).toStrictEqual({
      contents: block,
      blocks: [{ id: "r99-u27", missing: [] }],
    });
    expect(parseManagedDistros(block)).toStrictEqual([
      { alias: "r99-u27", distro: "r99-u27", wake: true },
    ]);
  });
});

describe("guest setup script", () => {
  const script = guestSetupScript(
    { ...options, user: "fuyutarow" },
    "cHVibGljLWtleQ==",
  );

  test("is valid bash", () => {
    const check = Bun.spawnSync(["bash", "-n"], {
      stdin: new TextEncoder().encode(script),
    });
    expect(check.stderr.toString()).toBe("");
    expect(check.exitCode).toBe(0);
  });

  test("reads an existing wsl.conf [user] default and never rewrites it", () => {
    expect(script).toContain("existing=$(sed -n ");
    // every write to /etc/wsl.conf sits inside a branch that proves there is no [user] section
    const writes = script
      .split("\n")
      .filter((line) => /(?:>|>>) \/etc\/wsl\.conf$/u.test(line.trim()));
    expect(writes).toHaveLength(2);
    for (const line of writes) expect(line.startsWith(" ")).toBe(true);
    expect(script).toContain("if [ ! -f /etc/wsl.conf ]; then");
    expect(script).toContain(
      "elif ! grep -Eq '^[[:space:]]*\\[user\\][[:space:]]*$' /etc/wsl.conf; then",
    );
    // a dotfiles-chosen user can never replace the one the distro already has
    expect(script).toContain('[ "$requested" != "$existing" ]');
    expect(script).not.toContain("default=fuyu\n");
  });

  test("creates the login user only when absent and never hardcodes fuyu", () => {
    expect(script).toContain("requested='fuyutarow'");
    expect(script).toContain('if ! id "$user" >/dev/null 2>&1; then');
    expect(script).toContain('useradd --create-home --shell /bin/bash "$user"');
    expect(script.match(/useradd/gu)).toHaveLength(1);
    expect(script).not.toMatch(/\bfuyu\b/u);
    expect(script).toContain('"$home/.ssh/authorized_keys"');
    expect(script).toContain("systemctl enable --now ssh");
    expect(script).toContain("dotfiles-wsl-user: %s");
  });

  test("without --user the script asks for one only when the distro names none", () => {
    const noUser = guestSetupScript(
      { ...options, user: undefined },
      "cHVibGljLWtleQ==",
    );
    expect(noUser).toContain("requested=''");
    expect(noUser).toContain("pass --user");
  });

  test("the host script skips install for an installed distro and requires image and user only to install", () => {
    const host = hostProvisionScript(
      { ...options, user: undefined, image: undefined },
      "cHVibGljLWtleQ==",
    );
    expect(host).toContain("already installed: $Distro");
    expect(host).toContain("is not installed: --image is required");
    expect(host).toContain("is not installed: --user is required");
    expect(host.indexOf("wsl.exe --list --quiet")).toBeLessThan(
      host.indexOf("wsl.exe --list --online"),
    );
  });

  test("the host script strips NUL with a string overload pwsh 7 accepts, never Replace(char, string)", () => {
    const host = hostProvisionScript(
      { ...options, user: "fuyutarow" },
      "cHVibGljLWtleQ==",
    );
    // PowerShell binds .Replace([char]0, '') to Replace(char, char) and fails: '' is not one char
    expect(host).not.toContain(".Replace([char]0, '')");
    expect(host).not.toContain(".Replace([char]0,");
    expect(host.split(".Replace([string][char]0, '')")).toHaveLength(3);
  });

  test("parseGuestUser reads the reported user and rejects junk", () => {
    expect(parseGuestUser("x\ndotfiles-wsl-user: fuyutarow\n")).toBe(
      "fuyutarow",
    );
    expect(parseGuestUser("dotfiles-wsl-user: Bad;Name\n")).toBeUndefined();
    expect(parseGuestUser("nothing\n")).toBeUndefined();
  });
});

describe("dry-run output", () => {
  test("prints the ProxyJump block and the adopt plan, with no wake and no r99-u24 dependency", async () => {
    const root = mkdtempSync(join(tmpdir(), "wsl-distro-dry-"));
    const script = join(REPO_ROOT, "scripts/wsl-distro.ts");
    const proc = Bun.spawn(
      [
        "bun",
        script,
        "--name",
        "r99-u27",
        "--alias",
        "r99-u27",
        "--port",
        "2227",
        "--user",
        "fuyutarow",
        "--dry-run",
      ],
      { env: { ...process.env, HOME: root }, stdout: "pipe", stderr: "pipe" },
    );
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(err).toBe("");
    expect(code).toBe(0);
    expect(out).toContain(
      "HostName 127.0.0.1\n    HostKeyAlias r99-u27\n    Port 2227\n    User fuyutarow\n    ProxyJump r99\n",
    );
    expect(out).toContain("ssh r99 pwsh -NoProfile -EncodedCommand");
    expect(out).toContain("already installed");
    expect(out).not.toMatch(/wsl-wake|wake r99-u24|tailscale address/iu);
    expect(readdirSync(root)).toStrictEqual([]);
    rmSync(root, { recursive: true, force: true });
  });
});
