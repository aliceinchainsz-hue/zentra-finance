/**
 * Last-in, first-out cleanup for a node:test context.
 *
 * node:test runs t.after() hooks in registration order. A test that registers
 * "remove the temporary directory" before "close the database" therefore tries
 * to delete a still-open SQLite file. Linux allows that; Windows refuses with
 * EBUSY/EPERM. deferCleanup() keeps one LIFO stack per test so the resource
 * opened last is released first, and every step runs even if an earlier one
 * fails (the first error is rethrown afterwards).
 */
const stacks = new WeakMap();

export function deferCleanup(t, cleanup) {
  let stack = stacks.get(t);
  if (!stack) {
    stack = [];
    stacks.set(t, stack);
    t.after(async () => {
      let failure = null;
      while (stack.length) {
        try { await stack.pop()(); } catch (error) { failure ??= error; }
      }
      if (failure) throw failure;
    });
  }
  stack.push(cleanup);
}
