// Hostinger starts Node directly, so reproduce the Docker key initialization.
// Keys arrive through protected environment variables and never ship in source.
const { createPrivateKey } = require('node:crypto');
const { mkdirSync, renameSync, writeFileSync } = require('node:fs');
const { dirname, resolve } = require('node:path');

process.chdir(__dirname);
const { existsSync, readFileSync } = require('node:fs');
const domainSegment = '/domains/api.awexen.com/';
const account = __dirname.indexOf(domainSegment);
if (account > 0) {
  const cloud = resolve(__dirname.slice(0, account), '.awexen-cloud');
  process.env.PRIVATE_BACKUP_DIRECTORY = resolve(cloud, 'archives');
  process.env.BACKUP_ACTIVE_WRAPPING_KEY ||= 'v1';
  process.env.BACKUP_WRAPPING_KEYS ||= readFileSync(resolve(cloud, 'wrapping.json'), 'utf8');
  process.env.DATABASE_POOL_SIZE ||= '5';
  process.env.TOKIO_WORKER_THREADS ||= '2';
  const pool = new URL(process.env.DATABASE_URL);
  if (pool.hostname.endsWith('.pooler.supabase.com')) {
    pool.port = '6543';
    pool.searchParams.set('pgbouncer', 'true');
    pool.searchParams.set('sslmode', 'require');
    process.env.DATABASE_URL = pool.toString();
  }
}
if (existsSync('signed-manifest.json')) {
  process.env.PMS_RELEASE_MANIFEST = JSON.stringify(require('./signed-manifest.json'));
}
const encoded = process.env.LICENSE_PRIVATE_KEY_PEM_B64;
const raw = process.env.LICENSE_PRIVATE_KEY_PEM;
if (!encoded && !raw) {
  throw new Error('The existing production signing key must be configured before startup.');
}
const pem = encoded ? Buffer.from(encoded, 'base64').toString('utf8') : raw;
// Validate before touching the active key file. Never generate a replacement.
createPrivateKey(pem);
const keyPath = resolve(process.env.LICENSE_PRIVATE_KEY_PATH || 'keys/license-private.pem');
mkdirSync(dirname(keyPath), { recursive: true });
const temporaryPath = `${keyPath}.tmp`;
writeFileSync(temporaryPath, pem, { mode: 0o600 });
renameSync(temporaryPath, keyPath);
require('./scripts/restore-release-receipts.cjs').restoreReleaseReceipts(
  resolve('.release-receipts.enc.json'),
  resolve(process.env.RECEIPTS_DIR || 'storage/receipts'),
  pem,
);
require('./dist/main.js');
