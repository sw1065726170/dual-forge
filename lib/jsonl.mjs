import { closeSync, fstatSync, openSync, readSync } from 'node:fs';

export function readBytes(fd, start, size) {
  const buffer = Buffer.allocUnsafe(size);
  let used = 0;
  while (used < size) {
    const count = readSync(fd, buffer, used, size - used, start + used);
    if (!count) break;
    used += count;
  }
  return buffer.subarray(0, used);
}

export function createJsonlReader(path, consume, clear = () => {}) {
  let cursor = 0, identity, tail = Buffer.alloc(0);

  function reset() {
    clear();
    cursor = 0;
    tail = Buffer.alloc(0);
  }

  // Commit only LF-terminated lines. A writer may finish a split UTF-8 character later.
  function sync(fd, visit) {
    const { size, dev, ino } = fstatSync(fd);
    const key = dev + ':' + ino;
    if (key !== identity || size < cursor ||
        !readBytes(fd, cursor - tail.length, tail.length).equals(tail)) reset();
    identity = key;
    const pending = [];
    for (let pos = cursor; pos < size;) {
      const bytes = readBytes(fd, pos, Math.min(256 * 1024, size - pos));
      if (!bytes.length) break;
      pos += bytes.length;
      let start = 0;
      for (let end; (end = bytes.indexOf(10, start)) !== -1; start = end + 1) {
        const offset = cursor;
        let line = bytes.subarray(start, end);
        if (pending.length) {
          pending.push(line);
          line = Buffer.concat(pending);
          pending.length = 0;
        }
        cursor += line.length + 1;
        let event;
        try { event = JSON.parse(line.toString()); }
        catch { continue; }
        consume(event, offset, line.length);
        visit?.(event, offset);
      }
      if (start < bytes.length) pending.push(bytes.subarray(start));
    }
    const length = Math.min(cursor, 96);
    tail = readBytes(fd, cursor - length, length);
  }

  function read(callback, visit) {
    let fd;
    try {
      try { fd = openSync(path, 'r'); }
      catch (error) {
        if (error.code !== 'ENOENT') throw error;
        reset();
      }
      if (fd !== undefined) sync(fd, visit);
      return callback?.(fd);
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  return { read, sync, reset, get cursor() { return cursor; } };
}
