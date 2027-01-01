// Starts a test suite in a session of its own, without the terminal: `bun without-terminal.ts <program> [args]`.
// An interactive shell that a test starts takes the foreground of the controlling terminal and gives back what it found there. Two
// of them at once leave the terminal with a group that has ended, and Ctrl-C then reaches nobody. The signals of the terminal are
// passed on to the whole session instead.
const child = Bun.spawn(process.argv.slice(2), {
  stdio: ["ignore", "inherit", "inherit"],
  detached: true,
});
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
  process.on(signal, () => {
    process.kill(-child.pid, signal);
  });
// A child that a signal ended gives 128 plus its number.
process.exitCode = await child.exited;
export {};
