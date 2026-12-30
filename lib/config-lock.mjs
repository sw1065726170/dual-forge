import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, renameSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';

// A waiter can race a release or another waiter reclaiming a dead writer.
// Only delete the observed owner's unique marker and an EMPTY lock directory.
function reclaim(lock) {
  try {
    const [owner] = readdirSync(lock);
    if (owner) {
      const pid = Number(owner.split('.')[0]);
      if (!Number.isSafeInteger(pid) || pid <= 0) return;
      try { process.kill(pid, 0); return; }
      catch (error) { if (error.code !== 'ESRCH') return; }
      rmdirSync(join(lock, owner));
    }
    rmdirSync(lock);
  } catch (error) {
    // Windows may report EPERM while another handle is closing on a deleted directory.
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST', 'EPERM'].includes(error.code)) throw error;
  }
}

export function withConfigWriter(dir, write) {
  mkdirSync(dir, { recursive: true });
  const lock = join(dir, '.config.lock');
  const owner = process.pid + '.' + randomUUID();
  const staging = lock + '.' + owner;
  const wait = new Int32Array(new SharedArrayBuffer(4));
  const start = performance.now();
  // Publish a non-empty directory atomically. A crash cannot leave a lock
  // with a half-written PID, and rename cannot replace a non-empty directory.
  mkdirSync(join(staging, owner), { recursive: true, mode: 0o700 });
  let acquired = false;
  try {
    while (!acquired) {
      if (performance.now() - start > 10000) throw new Error('等待配置写入锁超时');
      try {
        renameSync(staging, lock);
        acquired = true;
      } catch (error) {
        // Windows reports EPERM for an existing target directory.
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM'].includes(error.code)) throw error;
        reclaim(lock);
        Atomics.wait(wait, 0, 0, 10);
      }
    }
    return write();
  } finally {
    // Unpublish the lock before removing the marker. No waiter can observe
    // an empty directory during normal release.
    if (acquired) renameSync(lock, staging);
    rmdirSync(join(staging, owner));
    rmdirSync(staging);
  }
}
