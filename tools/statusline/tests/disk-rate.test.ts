import { afterAll, describe, expect, test } from "bun:test";
import { readdirSync, statfsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  diskReadingsAsync,
  parseQuota,
  type DiskReading,
} from "#src/storage.ts";
import { diskSegment } from "#src/storage-display.ts";
import { DiskRateStateSchema, updateDiskRates } from "#src/disk-rate.ts";
import { execAsyncWithin, readJsonAsync } from "#src/bounded.ts";
import { ESC, RST } from "#src/ansi.ts";

const plain = (text: string) =>
  text.replaceAll(new RegExp(`${ESC}\\[[0-9;]*m`, "gu"), "");
import { Result } from "@dotfiles/shared/src/result.ts";
import { sysSegment } from "#src/host-display.ts";
import { cleanupTempDirs, tempDir } from "#tests/helpers.ts";

const GiB = 1024 ** 3;
test("nonzero subprocess exit preserves quota output", async () => {
  const result = await execAsyncWithin(
    "quota",
    "sh",
    ["-c", "printf 'quota output'; exit 1"],
    1000,
  );
  expect(result.isErr()).toBe(true);
  expect(
    result.match({
      ok: () => null,
      err: (failure) => failure.stdout,
    }),
  ).toBe("quota output");
});
test("quota uses the nearer block limit and displays exhausted capacity", () => {
  const [full, partial] = parseQuota(
    "/dev/home /home 31457280* 31457280 31457280\n/dev/data /data 10485760 20971520 31457280\n/dev/none /none 1 0 0\n",
  );
  expect(full === undefined ? undefined : plain(diskSegment(full))).toBe(
    "Quota /home 0GiB/30.0GiB (0%) free",
  );
  expect(partial?.freeG).toBe(10);
  expect(partial?.totalG).toBe(20);
  expect(parseQuota("")).toStrictEqual([]);
});
const disk = (freeG: number): DiskReading => ({
  kind: "reading",
  path: "/mnt/c",
  label: "Disk C:",
  usedG: 930 - freeG,
  totalG: 930,
  freeG,
  rateRedMinutes: 30,
  rateYellowMinutes: 120,
});
function rateAfter(freeG: number, seconds = 60): DiskReading {
  const first = updateDiskRates([disk(14.6)], undefined, 0);
  const second = updateDiskRates([disk(freeG)], first.state, seconds * 1000);
  const reading = second.entries[0];
  if (reading?.kind === "reading") return reading;
  return expect.unreachable("missing disk reading");
}

describe("disk rate", () => {
  test("two persisted samples 60s apart produce GiB/min and the requested format", () => {
    const reading = rateAfter(11.5);
    expect(reading.rateGibPerMin).toBeCloseTo(3.1);
    expect(plain(diskSegment(reading))).toBe(
      "Disk C: 11.5GiB/930GiB (1%) free ↓3.1GiB/min",
    );
    expect(diskSegment(reading)).toContain(
      "\u001B[38;5;167m11.5GiB\u001B[0m\u001B[38;5;241m/930GiB (1%) free",
    );
  });
  test("under 30s has no rate; the exact 30s boundary does", () => {
    expect(rateAfter(11.5, 29).rateGibPerMin).toBeUndefined();
    expect(plain(diskSegment(rateAfter(11.5, 29)))).toBe(
      "Disk C: 11.5GiB/930GiB (1%) free",
    );
    expect(rateAfter(11.5, 30).rateGibPerMin).toBeCloseTo(6.2);
  });
  test("freeing uses ↑ in the dim disk suffix", () => {
    const reading = rateAfter(17.7);
    expect(reading.rateGibPerMin).toBeCloseTo(-3.1);
    expect(diskSegment(reading)).toEndWith("free ↑3.1GiB/min\u001B[0m");
  });
  test("rates below the display floor stay hidden", () => {
    expect(
      plain(diskSegment({ ...disk(11.5), rateGibPerMin: 0.049 })),
    ).not.toContain("↓");
    expect(
      plain(diskSegment({ ...disk(11.5), rateGibPerMin: -0.049 })),
    ).not.toContain("↑");
    expect(
      plain(diskSegment({ ...disk(11.5), rateGibPerMin: 0.05 })),
    ).toContain("↓0.050GiB/min");
  });
  test.each([
    [29, "38;5;167"],
    [30, "38;5;167"],
    [119, "38;5;178"],
    [120, "38;5;178"],
  ])("free %d GiB colors by percent and keeps the rate dim", (free, color) => {
    const output = diskSegment({ ...disk(free), rateGibPerMin: 1 });
    expect(output).toEndWith(`free ↓1.0GiB/min\u001B[0m`);
    expect(output).toContain(`\u001B[${color}m`);
  });
  test("configured durations do not override the secondary role", () => {
    const output = diskSegment({
      ...disk(11.5),
      rateGibPerMin: 1,
      rateRedMinutes: 5,
      rateYellowMinutes: 10,
    });
    expect(output).toEndWith("free ↓1.0GiB/min\u001B[0m");
  });
  test("significant figures use decimal GiB notation", () => {
    expect(plain(diskSegment(disk(0.012345)))).toContain(
      "0.0123GiB/930GiB (0%) free",
    );
    expect(plain(diskSegment(disk(100)))).toContain("100GiB/930GiB (11%) free");
    expect(plain(diskSegment({ ...disk(0), rateGibPerMin: 12.345 }))).toContain(
      "0GiB/930GiB (0%) free ↓12GiB/min",
    );
  });
  test("frequent renders retain a baseline, bound history and discard removed drives", () => {
    let result = updateDiskRates([disk(100)], undefined, 0);
    for (let second = 1; second <= 600; second++)
      result = updateDiskRates(
        [disk(100 - second / 60)],
        result.state,
        second * 1000,
      );
    const reading = result.entries[0];
    expect(
      reading?.kind === "reading" ? reading.rateGibPerMin : undefined,
    ).toBeCloseTo(1);
    expect(result.state.drives["/mnt/c"]?.samples.length).toBeLessThanOrEqual(
      61,
    );
    expect(
      updateDiskRates([], result.state, 601_000).state.drives,
    ).toStrictEqual({});
  });
  test("regression smooths a burst instead of using only the latest interval", () => {
    let result = updateDiskRates([disk(100)], undefined, 0);
    result = updateDiskRates([disk(99)], result.state, 60_000);
    result = updateDiskRates([disk(98)], result.state, 120_000);
    result = updateDiskRates([disk(98)], result.state, 180_000);
    const reading = result.entries[0];
    expect(
      reading?.kind === "reading" ? reading.rateGibPerMin : undefined,
    ).toBeCloseTo(0.7);
  });
  test("old samples, backwards clocks and capacity changes restart the window", () => {
    const first = updateDiskRates([disk(100)], undefined, 60_000);
    for (const now of [0, 400_000]) {
      const result = updateDiskRates([disk(90)], first.state, now);
      expect(
        result.entries[0]?.kind === "reading"
          ? result.entries[0].rateGibPerMin
          : 1,
      ).toBeUndefined();
    }
    const result = updateDiskRates(
      [{ ...disk(90), totalG: 1000 }],
      first.state,
      120_000,
    );
    expect(
      result.entries[0]?.kind === "reading"
        ? result.entries[0].rateGibPerMin
        : 1,
    ).toBeUndefined();
  });

  test("missing/corrupt state is silent and repaired atomically", async () => {
    const dir = tempDir("disk-rate-");
    const configPath = join(dir, "storage.toml");
    const statePath = join(dir, "disk-rate.json");
    writeFileSync(
      configPath,
      `schema = 1\n[drive.host]\nlabel = "test"\npath = ${JSON.stringify(dir)}\ndeny_gib = 0\ndeny_pct = 0\nrate_red_minutes = 30\nrate_yellow_minutes = 120\n`,
    );
    for (const corrupt of [
      undefined,
      "not json",
      '{"schema":1,"drives":{"x":42}}',
    ]) {
      if (corrupt !== undefined) writeFileSync(statePath, corrupt);
      for (const read of [diskReadingsAsync]) {
        const result = await read({ configPath, statePath, now: 60_000 });
        expect(result.isOk()).toBe(true);
        const entry = result.unwrapOr([])[0];
        expect(
          entry?.kind === "reading" ? entry.rateGibPerMin : 1,
        ).toBeUndefined();
        expect(
          (await readJsonAsync(statePath, DiskRateStateSchema))?.drives[dir]
            ?.samples,
        ).toHaveLength(1);
        expect(readdirSync(dir).some((name) => name.endsWith(".tmp"))).toBe(
          false,
        );
      }
    }
  });
  test("separate read invocations consume prior free bytes for each drive", async () => {
    const dir = tempDir("disk-rate-persist-");
    const configPath = join(dir, "storage.toml");
    const statePath = join(dir, "disk-rate.json");
    writeFileSync(
      configPath,
      `schema = 1\n[drive.host]\nlabel = "test"\npath = ${JSON.stringify(dir)}\ndeny_gib = 0\ndeny_pct = 0\nrate_red_minutes = 30\nrate_yellow_minutes = 120\n`,
    );
    const st = statfsSync(dir);
    const freeBytes = st.bavail * st.bsize;
    const totalBytes = st.blocks * st.bsize;
    writeFileSync(
      statePath,
      JSON.stringify({
        schema: 1,
        drives: {
          [dir]: {
            totalBytes,
            samples: [{ at: 0, freeBytes: freeBytes + 3.1 * GiB }],
          },
        },
      }),
    );
    const result = await diskReadingsAsync({
      configPath,
      statePath,
      now: 60_000,
    });
    const entry = result.unwrapOr([])[0];
    expect(
      entry?.kind === "reading" ? entry.rateGibPerMin : undefined,
    ).toBeCloseTo(3.1, 1);
  });
});

test.each(["Disk /", "Disk WSL", "Disk C:", "Disk /Volumes/data"])(
  "%s uses the same free/total formatter on the Sys line",
  (label) => {
    const reading = {
      ...disk(58.2),
      label,
      totalG: 931,
      rateGibPerMin: 0.089,
    };
    const segment = diskSegment(reading);
    expect(segment).toBe(
      `${label} ${ESC}[38;5;167m58.2GiB${RST}${ESC}[38;5;241m/931GiB (6%) free ↓0.089GiB/min${RST}`,
    );
    const row = sysSegment(
      Result.ok(0),
      Result.ok({ frac: "1/2G", pct: 50 }),
      undefined,
      Result.ok([reading]),
    );
    expect(row).toContain(segment);
  },
);

test.each([
  [92.07, "38;5;167"],
  [139.5, "38;5;178"],
  [186, "38;5;71"],
])("disk free amount uses free percentage threshold %s", (freeG, col) => {
  expect(diskSegment(disk(freeG))).toContain(`${ESC}[${col}m`);
});

test("unknown capacity retains coloured free space and the unchanged rate", () => {
  expect(
    diskSegment({
      ...disk(58.2),
      totalG: undefined,
      rateGibPerMin: 0.089,
    }),
  ).toBe(
    `Disk C: ${ESC}[38;5;71m58.2GiB${RST}${ESC}[38;5;241m free ↓0.089GiB/min${RST}`,
  );
});

test("unknown free space and capacity render a named n/a", () => {
  const reading = { ...disk(0), freeG: undefined, totalG: undefined };
  expect(plain(diskSegment(reading))).toBe(
    "Disk C: n/a (invalid free space reading)",
  );
  expect(updateDiskRates([reading], undefined, 0).state.drives).toStrictEqual(
    {},
  );
});

test("free percentage rounds the unrounded free/total ratio", () => {
  expect(plain(diskSegment({ ...disk(5.6), totalG: 10 }))).toBe(
    "Disk C: 5.60GiB/10.0GiB (56%) free",
  );
});

afterAll(cleanupTempDirs);
