/**
 * A task row is locked before its trigger takes the student's planning lock when a statement writes the row directly; a command takes them the other
 * way round. Overlapping, Postgres rolls one of the two back whole (40P01). Nothing was written by that one, so running it once more is safe.
 */
export async function onceMoreOnDeadlock<R extends { error: { code?: string } | null }>(run: () => PromiseLike<R>): Promise<R> {
  const first = await run()
  return first.error?.code === '40P01' ? run() : first
}
