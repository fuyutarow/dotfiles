// Ends a program that may still have work running which nobody waits for: a live view closed in the middle of a frame, a
// lookup that lost its race. Everything written is delivered first; process.exit alone cuts a pipe at 64 KiB (measured on
// Bun 1.5.0). A program that has nothing left running sets process.exitCode instead.
const delivered = (stream: NodeJS.WriteStream): Promise<void> =>
  new Promise((done) => {
    // A reader that has gone away wants no more.
    stream.once("error", () => {
      done();
    });
    stream.end(() => {
      done();
    });
  });

export async function leave(code: number): Promise<never> {
  await Promise.all([delivered(process.stdout), delivered(process.stderr)]);
  return process.exit(code);
}
