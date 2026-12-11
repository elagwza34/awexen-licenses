require("ts-node/register/transpile-only");
const assert = require("node:assert/strict");
const { createHash, randomUUID } = require("node:crypto");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { Readable } = require("node:stream");
const { test } = require("node:test");
const { PrivateBackupStorage } = require("../src/backups/private-backup-storage");

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "pms-backup-storage-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test("stored parts survive restart and publish one complete verified archive", async (t) => {
  const directory = await fixture(t);
  const upload = randomUUID();
  const key = randomUUID();
  const first = new PrivateBackupStorage(directory);
  await first.writePart(upload, 0, Readable.from([Buffer.from("abc")]), 3);
  const second = new PrivateBackupStorage(directory);
  assert.deepEqual(await second.listParts(upload), [0]);
  await second.writePart(upload, 0, Readable.from([Buffer.from("abc")]), 3);
  await second.writePart(upload, 1, Readable.from([Buffer.from("def")]), 3);
  await second.publish(upload, key, 2, 6, digest("abcdef"));
  await second.publish(upload, key, 2, 6, digest("abcdef"));
  const chunks = [];
  for await (const chunk of await second.open(key)) chunks.push(chunk);
  assert.equal(Buffer.concat(chunks).toString(), "abcdef");
  await second.remove(key);
  await assert.rejects(second.open(key), { code: "ENOENT" });
});

test("traversal, oversize, conflicting retries and corrupt publication are rejected", async (t) => {
  const storage = new PrivateBackupStorage(await fixture(t));
  const upload = randomUUID();
  const key = randomUUID();
  await assert.rejects(storage.open("../private"));
  await assert.rejects(storage.writePart(upload, 0, Readable.from([Buffer.from("abcd")]), 3));
  assert.deepEqual(await storage.listParts(upload), []);
  await storage.writePart(upload, 0, Readable.from([Buffer.from("abc")]), 3);
  await assert.rejects(storage.writePart(upload, 0, Readable.from([Buffer.from("def")]), 3));
  await assert.rejects(storage.publish(upload, key, 1, 3, digest("def")));
  await assert.rejects(storage.open(key), { code: "ENOENT" });
});
