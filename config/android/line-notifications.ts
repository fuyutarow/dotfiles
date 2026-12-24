// Reapply the ADB-writable part of the Pixel 9a LINE vibration policy, then audit the
// effective Android state. The custom Mode and its app exceptions must be created in
// Settings: Android's `cmd notification` can toggle DND but cannot define that Mode.
// Consumer: a human running `mise run android:line` or `android:line:check`.
// Verdicts: PASS/FAIL lines; exit 0 = policy holds, 1 = policy drift, 2 = tool failure.

import { Result, TaggedError } from "@dotfiles/shared/src/result.ts";
import { cli } from "cleye";

const LINE_PACKAGE = "jp.naver.line.android";
const MESSAGE_CHANNEL = `${LINE_PACKAGE}.notification.NewMessages`;
const INCOMING_CALL_CHANNEL = `${LINE_PACKAGE}.notification.VoIP.01.Incoming`;
const MODE_NAME = "カナモード";
const EXPECTED_MODEL = "Pixel 9a";
const EXPECTED_ANDROID = "17";

/** An adb command gave no usable answer. */
class AuditStopped extends TaggedError("AuditStopped")<{ message: string }> {}

class AdbCommandFailed extends TaggedError("AdbCommandFailed")<{
  message: string;
}> {}

/** No single authorized device could be chosen. */
class DeviceNotSelected extends TaggedError("DeviceNotSelected")<{
  message: string;
}> {}

/** The policy cannot be audited because the current Android user is unknown. */
class CurrentUserUnknown extends TaggedError("CurrentUserUnknown")<{
  message: string;
}> {}

/** The connected device is not the one this policy may change. */
class DeviceRefused extends TaggedError("DeviceRefused")<{
  message: string;
}> {}

/** The command line or the host cannot start an audit. */
class AuditNotStarted extends TaggedError("AuditNotStarted")<{
  message: string;
}> {}

type InspectError = AdbCommandFailed | CurrentUserUnknown;
type ApplyError = InspectError | DeviceRefused;

type Probe = {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
};

async function run(
  command: string[],
  timeoutMs = 15_000,
): Promise<Result<Probe, AdbCommandFailed>> {
  const spawned = await Result.tryPromise({
    try: async () => {
      const signal = AbortSignal.timeout(timeoutMs);
      const proc = Bun.spawn(command, {
        stdout: "pipe",
        stderr: "pipe",
        stdin: "ignore",
        signal,
        env: { ...process.env },
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      if (stdout.length > 16_000_000) {
        return Result.err(
          new AdbCommandFailed({
            message: `${command[0]} output exceeded the safe inspection limit`,
          }),
        );
      }
      return Result.ok({
        code,
        stdout,
        stderr: stderr.slice(0, 2_000),
        timedOut: signal.aborted,
      });
    },
    catch: (error: unknown) => new AdbCommandFailed({ message: String(error) }),
  });
  return spawned.andThen((value) => value);
}

async function adb(
  args: string[],
  serial?: string,
): Promise<Result<string, AdbCommandFailed>> {
  const command = [
    "adb",
    ...(serial !== undefined && serial !== "" ? ["-s", serial] : []),
    ...args,
  ];
  const outcome = await run(command);
  if (outcome.isErr()) return Result.err(outcome.error);
  const result = outcome.value;
  if (result.timedOut)
    return Result.err(
      new AdbCommandFailed({ message: `adb ${args[0]} timed out` }),
    );
  if (result.code !== 0) {
    return Result.err(
      new AdbCommandFailed({
        message: `adb ${args[0]} failed: ${result.stderr.trim()}`,
      }),
    );
  }
  return Result.ok(result.stdout);
}

async function connectedDevice(
  requestedSerial?: string,
): Promise<Result<string, AdbCommandFailed | DeviceNotSelected>> {
  const result = await adb(["devices"]);
  if (result.isErr()) return Result.err(result.error);
  const output = result.value;
  const devices = output
    .split("\n")
    .slice(1)
    .map((line) => line.trim().split(/\s+/u))
    .filter((parts) => parts.length >= 2 && parts[1] === "device")
    .map((parts) => parts[0])
    .flatMap((serial) => (serial === undefined ? [] : [serial]));
  if (requestedSerial !== undefined && requestedSerial !== "") {
    if (!devices.includes(requestedSerial)) {
      return Result.err(
        new DeviceNotSelected({
          message: "requested Android device is not connected and authorized",
        }),
      );
    }
    return Result.ok(requestedSerial);
  }
  if (devices.length !== 1) {
    return Result.err(
      new DeviceNotSelected({
        message: `expected exactly one authorized Android device; found ${devices.length}`,
      }),
    );
  }
  const serial = devices[0];
  if (serial === undefined)
    return Result.err(
      new DeviceNotSelected({ message: "Android device serial is missing" }),
    );
  return Result.ok(serial);
}

export type PolicyFinding = { name: string; ok: boolean; detail: string };

function isActiveMode(line: string): boolean {
  return (
    line.includes("state=STATE_TRUE") ||
    line.includes("conditionOverride=OVERRIDE_ACTIVATE")
  );
}

function finding(name: string, ok: boolean, detail: string): PolicyFinding {
  return { name, ok, detail };
}

export function inspectNotificationPolicy(
  dump: string,
  zenMode: string,
  currentUser = 0,
): PolicyFinding[] {
  const zenSection = dump.split("  Zen Mode:")[1]?.split("  Zen Log:")[0] ?? "";
  const rankingSection =
    dump.split("  Ranking Config:")[1]?.split("  Notification listeners:")[0] ??
    "";
  const policy = zenSection.match(
    /mConsolidatedPolicy=NotificationManager\.Policy\[([^\n]+)\]/u,
  )?.[1];
  const categories =
    policy
      ?.match(/priorityCategories=(.*?),priorityCallSenders=/u)?.[1]
      ?.split(",")
      .filter(Boolean) ?? [];
  const allowedCategories = new Set([
    "PRIORITY_CATEGORY_ALARMS",
    "PRIORITY_CATEGORY_MEDIA",
  ]);
  const categoriesSafe =
    categories.length === allowedCategories.size &&
    categories.every((category) => allowedCategories.has(category));
  const modeLines = zenSection
    .split("\n")
    .filter((line) => line.includes("ZenRule["));
  // Custom manual Modes use OVERRIDE_ACTIVATE even when the condition's raw
  // state remains STATE_FALSE. The Settings UI then shows "OFF にする".
  const selectedModeActive = modeLines.some(
    (line) => line.includes(`name=${MODE_NAME},`) && isActiveMode(line),
  );
  const otherActiveModes = modeLines.filter(
    (line) => isActiveMode(line) && !line.includes(`name=${MODE_NAME},`),
  );

  let currentPackage: string | undefined;
  let packageUser: number | undefined;
  let lineMessageVibrates = false;
  let lineMessageBypasses = false;
  let lineCallVibrates = false;
  let lineCallBypasses = false;
  const bypassingPackages = new Set<string>();
  for (const line of rankingSection.split("\n")) {
    const app = line.match(/^\s*AppSettings: (\S+) \((\d+)\)/u);
    if (app !== null) {
      currentPackage = app[1];
      packageUser = Math.floor(Number(app[2]) / 100_000);
    }
    if (
      !line.includes("NotificationChannel{") ||
      line.includes("mDeleted=true")
    ) {
      continue;
    }
    const channelId = line.match(/mId='([^']+)'/u)?.[1];
    if (
      currentPackage === LINE_PACKAGE &&
      packageUser === currentUser &&
      channelId === MESSAGE_CHANNEL
    ) {
      lineMessageVibrates = line.includes("mVibrationEnabled=true");
      lineMessageBypasses = line.includes("mBypassDnd=true");
    }
    if (
      currentPackage === LINE_PACKAGE &&
      packageUser === currentUser &&
      channelId === INCOMING_CALL_CHANNEL
    ) {
      const importance = Number(line.match(/mImportance=(\d+)/u)?.[1]);
      lineCallVibrates =
        line.includes("mVibrationEnabled=true") && importance >= 3;
      lineCallBypasses = line.includes("mBypassDnd=true");
    }
    if (
      line.includes("mBypassDnd=true") &&
      currentPackage !== undefined &&
      currentPackage !== ""
    ) {
      bypassingPackages.add(currentPackage);
    }
  }
  const onlyLineBypasses =
    bypassingPackages.size === 1 && bypassingPackages.has(LINE_PACKAGE);

  return [
    finding(
      "mode",
      zenMode.trim() === "1" &&
        zenSection.includes("mZenMode=ZEN_MODE_IMPORTANT_INTERRUPTIONS") &&
        selectedModeActive &&
        otherActiveModes.length === 0,
      `active Mode must be '${MODE_NAME}' alone`,
    ),
    finding(
      "exceptions",
      categoriesSafe && policy?.includes("allowPriorityChannels=true") === true,
      "only alarms/media and priority channels may interrupt",
    ),
    finding(
      "apps",
      onlyLineBypasses && lineMessageBypasses && lineCallBypasses,
      "LINE messages and calls must be the only app's DND-bypassing channels",
    ),
    finding(
      "line-vibration",
      lineMessageVibrates,
      "LINE new-message channel must have vibration enabled",
    ),
    finding(
      "line-call-vibration",
      lineCallVibrates,
      "LINE incoming-call channel must be alerting with vibration enabled",
    ),
  ];
}

function ringerMode(audioDump: string): string | undefined {
  return audioDump.match(/Ringer mode:\s*\n- mode \(internal\) = (\w+)/u)?.[1];
}

async function inspect(
  serial: string,
): Promise<Result<PolicyFinding[], InspectError>> {
  const [model, android, user, lockscreen, zen, notifications, audio] =
    await Promise.all([
      adb(["shell", "getprop", "ro.product.model"], serial),
      adb(["shell", "getprop", "ro.build.version.release"], serial),
      adb(["shell", "am", "get-current-user"], serial),
      adb(
        [
          "shell",
          "settings",
          "get",
          "secure",
          "lock_screen_show_notifications",
        ],
        serial,
      ),
      adb(["shell", "settings", "get", "global", "zen_mode"], serial),
      adb(["shell", "dumpsys", "notification"], serial),
      adb(["shell", "dumpsys", "audio"], serial),
    ]);
  const combined = Result.all([
    model,
    android,
    user,
    lockscreen,
    zen,
    notifications,
    audio,
  ]);
  if (combined.isErr()) return Result.err(combined.error);
  const [
    modelText,
    androidText,
    userText,
    lockscreenText,
    zenText,
    notificationsText,
    audioText,
  ] = combined.value;
  const currentUser = Number(userText.trim());
  if (!Number.isSafeInteger(currentUser) || currentUser < 0) {
    return Result.err(
      new CurrentUserUnknown({
        message: `unexpected Android current user: ${userText.trim()}`,
      }),
    );
  }
  return Result.ok([
    finding(
      "device",
      modelText.trim() === EXPECTED_MODEL &&
        androidText.trim() === EXPECTED_ANDROID,
      `expected ${EXPECTED_MODEL} with Android ${EXPECTED_ANDROID}; found ${modelText.trim()} with Android ${androidText.trim()}`,
    ),
    finding(
      "lockscreen",
      lockscreenText.trim() === "0",
      "lock-screen notification display must be off",
    ),
    ...inspectNotificationPolicy(notificationsText, zenText, currentUser),
    finding(
      "ringer",
      ringerMode(audioText) === "VIBRATE",
      `ringer mode must be VIBRATE; found ${ringerMode(audioText) ?? "unknown"}`,
    ),
  ]);
}

async function assertTarget(
  serial: string,
): Promise<Result<void, AdbCommandFailed | DeviceRefused>> {
  const [model, android] = await Promise.all([
    adb(["shell", "getprop", "ro.product.model"], serial),
    adb(["shell", "getprop", "ro.build.version.release"], serial),
  ]);
  if (model.isErr()) return Result.err(model.error);
  if (android.isErr()) return Result.err(android.error);
  if (
    model.value.trim() !== EXPECTED_MODEL ||
    android.value.trim() !== EXPECTED_ANDROID
  ) {
    return Result.err(
      new DeviceRefused({
        message: `refusing to change ${model.value.trim()} with Android ${android.value.trim()}; expected ${EXPECTED_MODEL} with Android ${EXPECTED_ANDROID}`,
      }),
    );
  }
  return Result.ok(undefined);
}

function report(findings: PolicyFinding[]): number {
  for (const item of findings) {
    process.stdout.write(
      `${item.ok ? "PASS" : "FAIL"} ${item.name}: ${item.detail}\n`,
    );
  }
  return findings.every((item) => item.ok) ? 0 : 1;
}

async function applyPolicy(serial: string): Promise<Result<void, ApplyError>> {
  const target = await assertTarget(serial);
  if (target.isErr()) return Result.err(target.error);
  const hidden = await adb(
    [
      "shell",
      "settings",
      "put",
      "secure",
      "lock_screen_show_notifications",
      "0",
    ],
    serial,
  );
  if (hidden.isErr()) return Result.err(hidden.error);
  const beforeResult = await inspect(serial);
  if (beforeResult.isErr()) return Result.err(beforeResult.error);
  const before = beforeResult.value;
  const guardFailed =
    report(before.filter((item) => item.name !== "ringer")) !== 0;
  const ringer = before.find((item) => item.name === "ringer");
  if (guardFailed && ringer?.ok === true) {
    const restored = await adb(
      ["shell", "cmd", "audio", "set-ringer-mode", "SILENT"],
      serial,
    );
    if (restored.isErr()) return Result.err(restored.error);
    process.stdout.write(
      "SAFE: restored SILENT ringer mode after failed guards.\n",
    );
  }
  if (guardFailed) {
    process.stdout.write(
      "NEXT: configure and activate the dedicated Mode as documented in config/android/README.md; VIBRATE was not enabled.\n",
    );
    process.exitCode = 1;
    return Result.ok(undefined);
  }
  const vibrated = await adb(
    ["shell", "cmd", "audio", "set-ringer-mode", "VIBRATE"],
    serial,
  );
  if (vibrated.isErr()) return Result.err(vibrated.error);
  const afterResult = await inspect(serial);
  if (afterResult.isErr()) return Result.err(afterResult.error);
  if (report(afterResult.value) !== 0) {
    const restored = await adb(
      ["shell", "cmd", "audio", "set-ringer-mode", "SILENT"],
      serial,
    );
    if (restored.isErr()) return Result.err(restored.error);
    process.stdout.write(
      "SAFE: restored SILENT ringer mode after failed verification.\n",
    );
    process.exitCode = 1;
    return Result.ok(undefined);
  }
  process.exitCode = 0;
  return Result.ok(undefined);
}

async function main(): Promise<
  Result<void, AuditNotStarted | DeviceNotSelected | ApplyError>
> {
  const parsed = cli({
    name: "line-notifications.ts",
    strictFlags: true,

    parameters: [],
    help: {
      description:
        "Audit or safely apply the Pixel 9a LINE-only vibration policy.",
    },
    flags: {
      apply: { type: Boolean, default: false },
      serial: { type: String },
    },
  });
  if (parsed._.length > 0)
    return Result.err(
      new AuditNotStarted({ message: "unexpected positional argument" }),
    );
  if (Bun.which("adb") === null)
    return Result.err(
      new AuditNotStarted({
        message: "adb is missing; install Android Platform Tools",
      }),
    );
  const connected = await connectedDevice(parsed.flags.serial);
  if (connected.isErr()) return Result.err(connected.error);
  const serial = connected.value;
  if (parsed.flags.apply) return applyPolicy(serial);
  const inspected = await inspect(serial);
  if (inspected.isErr()) return Result.err(inspected.error);
  process.exitCode = report(inspected.value);
  return Result.ok(undefined);
}

if (import.meta.main) {
  const result = await Result.tryPromise({
    try: main,
    catch: (cause: unknown) => new AuditStopped({ message: String(cause) }),
  });
  if (result.isErr()) {
    process.stderr.write(`FATAL: ${result.error.message}\n`);
    process.exitCode = 2;
  } else if (result.value.isErr()) {
    process.stderr.write(`FATAL: Error: ${result.value.error.message}\n`);
    process.exitCode = 2;
  }
}
