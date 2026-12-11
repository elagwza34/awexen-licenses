import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { link, mkdir, open, readdir, rmdir, stat, unlink } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const maximumParts = 4096;
const maximumPartBytes = 8 * 1024 * 1024;

export interface BackupStorage {
  writePart(upload: string, part: number, body: Readable, bytes: number, signal?: AbortSignal): Promise<void>;
  listParts(upload: string): Promise<number[]>;
  publish(upload: string, key: string, parts: number, bytes: number, digest: string, signal?: AbortSignal, prefix?: Buffer): Promise<void>;
  open(key: string): Promise<Readable>;
  remove(key: string): Promise<void>;
  clearParts(upload: string): Promise<void>;
}

export class BackupStorageIntegrityError extends Error {}

export class PrivateBackupStorage implements BackupStorage {
  constructor(private readonly root: string) {
    if (!isAbsolute(root)) throw new Error('Backup storage must use a dedicated absolute directory.');
  }

  async writePart(upload: string, part: number, body: Readable, bytes: number, signal?: AbortSignal) {
    this.validatePart(part);
    if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > maximumPartBytes)
      throw new RangeError('Invalid backup part size.');
    const folder = this.uploadDirectory(upload);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    await this.writeImmutable(join(folder, String(part)), body, bytes, undefined, signal);
  }

  async listParts(upload: string) {
    try {
      const entries = await readdir(this.uploadDirectory(upload), { withFileTypes: true });
      return entries.filter((entry) => entry.isFile() && /^(0|[1-9][0-9]{0,3})$/.test(entry.name))
        .map((entry) => Number(entry.name))
        .filter((part) => part < maximumParts)
        .sort((left, right) => left - right);
    } catch (error) {
      if (hasCode(error, 'ENOENT')) return [];
      throw error;
    }
  }

  async publish(upload: string, key: string, parts: number, bytes: number, digest: string, signal?: AbortSignal, prefix?: Buffer) {
    this.validatePart(parts - 1);
    if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > parts * maximumPartBytes || !/^[0-9a-f]{64}$/.test(digest))
      throw new RangeError('Invalid backup archive metadata.');

    const folder = this.uploadDirectory(upload);
    const target = this.archivePath(key);
    if (await this.existingMatches(target, bytes, digest, signal)) return;
    await mkdir(join(this.root, 'archives'), { recursive: true, mode: 0o700 });

    async function* streamParts() {
      for (let part = 0; part < parts; part++) {
        signal?.throwIfAborted();
        yield* createReadStream(join(folder, String(part)), { signal });
      }
    }

    await this.writeImmutable(target, Readable.from(streamParts()), bytes, digest, signal, prefix);
  }

  async open(key: string) {
    const file = await open(this.archivePath(key), 'r');
    try {
      return file.createReadStream();
    } catch (error) {
      await file.close();
      throw error;
    }
  }

  async remove(key: string) {
    await this.unlinkIfPresent(this.archivePath(key));
  }

  async clearParts(upload: string) {
    const folder = this.uploadDirectory(upload);
    try {
      const entries = await readdir(folder, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile()) throw new Error('Unexpected entry in the private backup upload directory.');
        await this.unlinkIfPresent(join(folder, entry.name));
      }
      await rmdir(folder);
    } catch (error) {
      if (!hasCode(error, 'ENOENT')) throw error;
    }
  }

  private async writeImmutable(target: string, body: Readable, bytes: number, digest?: string, signal?: AbortSignal, prefix?: Buffer) {
    const temporary = target + '.' + randomUUID() + '.partial';
    const hash = createHash('sha256');
    let written = 0;
    const leadingBytes = Buffer.alloc(prefix?.length ?? 0);
    try {
      await pipeline(body, async function* (source) {
        for await (const chunk of source) {
          if (!Buffer.isBuffer(chunk)) throw new BackupStorageIntegrityError('Expected binary backup data.');
          if (written < leadingBytes.length) chunk.copy(leadingBytes, written, 0, leadingBytes.length - written);
          written += chunk.length;
          if (written > bytes) throw new BackupStorageIntegrityError('Backup is larger than declared.');
          hash.update(chunk);
          yield chunk;
        }
      }, createWriteStream(temporary, { flags: 'wx', mode: 0o600, flush: true }), { signal });
      const actual = hash.digest('hex');
      if (written !== bytes || (digest && actual !== digest))
        throw new BackupStorageIntegrityError('Backup size or checksum mismatch.');

      if (prefix && !leadingBytes.equals(prefix)) throw new BackupStorageIntegrityError('Unknown cloud archive format.');

      try {
        // Hard-link publication is atomic and cannot replace a competing writer.
        await link(temporary, target);
      } catch (error) {
        if (!hasCode(error, 'EEXIST') || !await this.existingMatches(target, bytes, actual, signal)) throw error;
      }
    } finally {
      await this.unlinkIfPresent(temporary);
    }
  }

  private async existingMatches(path: string, bytes: number, digest: string, signal?: AbortSignal, prefix?: Buffer) {
    try {
      const properties = await stat(path);
      if (properties.size === bytes) {
        const hash = createHash('sha256');
        for await (const chunk of createReadStream(path, { signal })) hash.update(chunk);
        if (hash.digest('hex') === digest) return true;
      }
      throw new BackupStorageIntegrityError('Stored backup content differs from this request.');
    } catch (error) {
      if (hasCode(error, 'ENOENT')) return false;
      throw error;
    }
  }

  private async unlinkIfPresent(path: string) {
    try { await unlink(path); }
    catch (error) { if (!hasCode(error, 'ENOENT')) throw error; }
  }

  private validatePart(part: number) {
    if (!Number.isInteger(part) || part < 0 || part >= maximumParts) throw new RangeError('Invalid backup part number.');
  }

  private uploadDirectory(upload: string) {
    if (!uuid.test(upload)) throw new RangeError('Invalid backup upload identifier.');
    return join(this.root, 'uploads', upload);
  }

  private archivePath(key: string) {
    if (!uuid.test(key)) throw new RangeError('Invalid backup storage key.');
    return join(this.root, 'archives', key);
  }
}

function hasCode(error: unknown, code: string) {
  return error instanceof Error && 'code' in error && error.code === code;
}
