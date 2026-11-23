import { rmSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";

/**
 * Consistent read-only copy of a live WAL database via SQLite's online
 * backup API. The agent keeps writing while the scorecard reads, and reading
 * a WAL database across hosts (NFS) gives false "malformed" errors, so the
 * scorecard always scores a snapshot taken on the writer's host.
 */
export async function snapshotDatabase(source: string, dir: string, now: () => number = Date.now): Promise<{ path: string; remove(): void }> {
  const path = join(dir, `blockhead-scorecard-${now()}-${process.pid}.db`);
  const live = new Database(source, { readonly: true, fileMustExist: true });
  try {
    await live.backup(path);
  } finally {
    live.close();
  }
  return {
    path,
    remove: () => { for (const suffix of ["", "-wal", "-shm", "-journal"]) rmSync(`${path}${suffix}`, { force: true }); },
  };
}
