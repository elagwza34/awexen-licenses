require("ts-node/register/transpile-only");
const assert = require("node:assert/strict");
const { randomBytes, randomUUID } = require("node:crypto");
const { test } = require("node:test");
const { wrapBackupPassword, unwrapBackupPassword } = require("../src/backups/recovery-key-envelope");

test("wrapped backup key binds company and version and rejects tampering", () => {
  const original = randomBytes(32);
  const master = randomBytes(32);
  const context = "pms-recovery-v1:" + randomUUID() + ":" + randomUUID();
  const envelope = wrapBackupPassword(master, context, original);
  assert.deepEqual(unwrapBackupPassword(master, context, envelope), original);
  assert.throws(() => unwrapBackupPassword(master, context + ":changed", envelope));
  assert.throws(() => unwrapBackupPassword(randomBytes(32), context, envelope));
  envelope[envelope.length - 1] ^= 1;
  assert.throws(() => unwrapBackupPassword(master, context, envelope));
});
