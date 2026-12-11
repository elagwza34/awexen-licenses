require("ts-node/register/transpile-only");
require("reflect-metadata");
const assert = require("node:assert/strict");
const { createHash, randomUUID, randomBytes } = require("node:crypto");
const { mkdtemp, readFile, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { ConfigService } = require("@nestjs/config");
const { JwtService } = require("@nestjs/jwt");
const { Test } = require("@nestjs/testing");
const { ValidationPipe } = require("@nestjs/common");
const { PrismaService } = require("../../src/common/prisma/prisma.service");
const { SecurityService } = require("../../src/common/crypto/security.service");
const { LicenseCryptoService } = require("../../src/common/crypto/license-crypto.service");
const { PmsInstallationsService } = require("../../src/licenses/pms-installations.service");
const { BackupTransferController } = require("../../src/backups/backup-transfer.controller");
const { BACKUP_STORAGE, BackupTransferService } = require("../../src/backups/backup-transfer.service");
const { CustomerBackupDownload, CustomerBackupDownloadController } = require("../../src/backups/customer-backup-download");
const { BackupRecoveryKeys, BackupRecoveryKeysController } = require("../../src/backups/backup-recovery-keys");
const { BackupLifecycle } = require("../../src/backups/backup-lifecycle");
const { PrivateBackupStorage } = require("../../src/backups/private-backup-storage");

test("licensed installation resumes binary transfer and only its customer can download", async (t) => {
  const credential = new URL(process.env.PMS_BACKUP_TEST_DATABASE_URL);
  assert.equal(credential.hostname, "127.0.0.1");
  assert.match(credential.pathname, /^\/pms_backup_test_[0-9a-f]{32}$/);
  process.env.DATABASE_URL = credential.toString();
  const database = new PrismaService();
  t.after(() => database.$disconnect());
  const directory = await mkdtemp(join(tmpdir(), "pms-transfer-"));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const cfg = new ConfigService({ BACKUP_COMPANY_QUOTA_BYTES: 32 * 1024 * 1024, BACKUP_ACTIVE_WRAPPING_KEY: "fixture", BACKUP_WRAPPING_KEYS: JSON.stringify({ fixture: randomBytes(32).toString("hex") }) });
  const jwt = new JwtService({ secret: randomUUID() });
  const security = new SecurityService(cfg);
  const module = await Test.createTestingModule({
    controllers: [BackupTransferController, CustomerBackupDownloadController, BackupRecoveryKeysController],
    providers: [
      BackupTransferService, CustomerBackupDownload, PmsInstallationsService, BackupLifecycle, BackupRecoveryKeys,
      { provide: PrismaService, useValue: database },
      { provide: ConfigService, useValue: cfg },
      { provide: LicenseCryptoService, useValue: {} },
      { provide: SecurityService, useValue: security },
      { provide: JwtService, useValue: jwt },
      { provide: BACKUP_STORAGE, useValue: new PrivateBackupStorage(directory) },
    ],
  }).compile();
  const app = module.createNestApplication();
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }));
  await app.listen(0, "127.0.0.1");
  t.after(() => app.close());
  const base = await app.getUrl();

  const password = "IsolatedBackupFixtureOnly!321";
  const passwordHash = await security.hashPassword(password);
  const first = await database.customer.create({ data: { name: "Owner", email: "owner@example.invalid", passwordHash } });
  const second = await database.customer.create({ data: { name: "Other", email: "other@example.invalid" } });
  const plan = await database.plan.findFirstOrThrow();
  const licenseKey = "BACKUP-FIXTURE-LICENSE";
  const license = await database.license.create({ data: { customerId: first.id, planId: plan.id, licenseKey, startsAt: new Date(0) } });
  const installationId = randomUUID();
  const fingerprint = randomUUID();
  await database.pmsInstallation.create({ data: { installationId, licenseId: license.id, serverFingerprint: security.hashFingerprint([fingerprint]) } });
  const fixtureArchive = process.env.PMS_BACKUP_TEST_ARCHIVE;
  const fixtureJob = fixtureArchive
    ? JSON.parse(await readFile(fixtureArchive.replace(/\.pmscloud$/, ".upload.json"), "utf8"))
    : null;
  const company = await database.pmsBackupCompany.create({
    data: { id: fixtureJob?.companyId, customerId: first.id, name: "Fixture company" },
  });
  const backupId = fixtureJob?.backupId ?? randomUUID();
  const archive = fixtureArchive
    ? await readFile(fixtureArchive)
    : Buffer.concat([Buffer.from("PMSCLOUDBKP1"), Buffer.alloc(8 * 1024 * 1024, 0x47)]);
  const headers = { "x-pms-license-key": licenseKey, "x-pms-server-fingerprint": fingerprint };
  const uploadRoute = "/backups/uploads";
  const init = (id = backupId, bytes = archive, companyId = company.id, size = bytes.length, recoveryKeyId) => fetch(base + uploadRoute + "/init", {
    method: "POST", headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ backupId: id, companyId, sizeBytes: size, recoveryKeyId,
      sha256: createHash("sha256").update(bytes).digest("hex"), applicationVersion: "1.4.13", schemaVersion: "fixture" }),
  });
  assert.equal((await init()).status, 403);
  await database.pmsBackupCompanyInstallation.create({ data: { installationId, companyId: company.id } });
  assert.equal((await init(backupId, archive, randomUUID())).status, 404);
  const startedAt = performance.now();
  const start = await init();
  const initText = await start.text();
  assert.equal(start.status, 201, initText);
  const { uploadId, partBytes } = JSON.parse(initText);
  const upload = base + uploadRoute + "/" + uploadId;
  const write = (part, route = upload, bytes = archive) => fetch(route + "/parts/" + part, {
    method: "PUT", headers: { ...headers, "content-type": "application/octet-stream" },
    body: bytes.subarray(part * partBytes, (part + 1) * partBytes),
  });
  assert.equal((await write(0)).status, 204);
  assert.equal((await fetch(upload + "/status", { headers })).status, 200);
  assert.deepEqual((await (await fetch(upload + "/status", { headers })).json()).completedParts, [0]);
  assert.equal((await (await init()).json()).uploadId, uploadId);
  for (let part = 1; part * partBytes < archive.length; part++) assert.equal((await write(part)).status, 204);
  const complete = await fetch(upload + "/complete", { method: "POST", headers });
  const completeText = await complete.text();
  assert.equal(complete.status, 200, completeText);
  assert.deepEqual(JSON.parse(completeText), { backupId, verified: true });
  t.diagnostic("Upload and central verification ms: " + (performance.now() - startedAt).toFixed(1));
  const download = base + "/portal/backup-companies/" + company.id + "/backups/" + backupId + "/download";
  const bearer = (id) => "Bearer " + jwt.sign({ sub: id }, { audience: "customer-portal", issuer: "awexen" });
  assert.equal((await fetch(download)).status, 401);
  assert.equal((await fetch(download, { headers: { authorization: bearer(second.id) } })).status, 404);
  const downloadStarted = performance.now();
  const authorized = await fetch(download, { headers: { authorization: bearer(first.id) } });
  assert.equal(authorized.status, 200);
  const received = Buffer.from(await authorized.arrayBuffer());
  assert.deepEqual(received, archive);
  const captureDirectory = process.env.PMS_BACKUP_TEST_DOWNLOAD_DIR;
  if (captureDirectory) {
    const metadata = await fetch(download.replace(/\/download$/, ""), { headers: { authorization: bearer(first.id) } });
    assert.equal(metadata.status, 200);
    const recoveredMetadata = await metadata.json();
    assert.equal(recoveredMetadata.sha256, createHash("sha256").update(received).digest("hex"));
    await writeFile(join(captureDirectory, "portal-download.pmscloud"), received, { flag: "wx" });
    await writeFile(join(captureDirectory, "portal-download.json"), JSON.stringify({ companyId: company.id, ...recoveredMetadata }), { flag: "wx" });
  }

  t.diagnostic("Download ms: " + (performance.now() - downloadStarted).toFixed(1) + "; bytes: " + archive.length);
  const storage = base + "/portal/backup-companies/" + company.id + "/storage";
  const removal = (customerId) => fetch(download.replace(/\/download$/, ""), {
    method: "DELETE", headers: { authorization: bearer(customerId), "content-type": "application/json" },
    body: JSON.stringify({ confirm: true }),
  });
  assert.equal((await removal(second.id)).status, 404);
  assert.equal((await removal(first.id)).status, 409);
  assert.equal((await init(randomUUID(), archive, company.id, 32 * 1024 * 1024)).status, 413);

  const secondId = randomUUID();
  const secondBytes = Buffer.concat([Buffer.from("PMSCLOUDBKP1"), Buffer.alloc(512, 0x53)]);
  const admin = await database.admin.create({ data: { email: "backup-admin@example.invalid", name: "Backup admin", passwordHash } });
  const rotated = await app.get(BackupRecoveryKeys).rotate(admin, company.id);
  const currentKeyResponse = await fetch(base + "/backups/keys/current", { method: "POST", headers });
  assert.equal(currentKeyResponse.status, 201);
  const firstKey = await currentKeyResponse.json();
  assert.equal(firstKey.keyId, rotated.keyId);
  assert.equal(firstKey.recoveryPassword.length, 43);
  const secondInit = await init(secondId, secondBytes, company.id, secondBytes.length, firstKey.keyId);
  assert.equal(secondInit.status, 201);
  const secondUpload = base + uploadRoute + "/" + (await secondInit.json()).uploadId;
  assert.equal((await write(0, secondUpload, secondBytes)).status, 204);
  assert.equal((await fetch(secondUpload + "/complete", { method: "POST", headers })).status, 200);
  assert.equal((await removal(first.id)).status, 204);
  assert.equal((await fetch(download, { headers: { authorization: bearer(first.id) } })).status, 404);
  assert.equal((await init()).status, 410);
  await app.get(BackupLifecycle).collect();
  const usage = await (await fetch(storage, { headers: { authorization: bearer(first.id) } })).json();
  assert.equal(usage.reservedBytes, String(secondBytes.length));
  assert.ok((await database.pmsCloudBackup.findUniqueOrThrow({ where: { id: backupId } })).purgedAt);
  assert.equal(await database.auditLog.count({ where: { action: "pms.backup.delete" } }), 1);

  const nextKey = await app.get(BackupRecoveryKeys).rotate(admin, company.id);
  assert.notEqual(nextKey.keyId, firstKey.keyId);
  const replacementId = randomUUID();
  const replacementFingerprint = randomUUID();
  await database.pmsInstallation.update({ where: { licenseId: license.id }, data: {
    installationId: replacementId, serverFingerprint: security.hashFingerprint([replacementFingerprint]),
  } });
  await database.pmsBackupCompanyInstallation.create({ data: { installationId: replacementId, companyId: company.id } });
  const recover = (candidate) => fetch(base + "/portal/backup-companies/" + company.id + "/backups/" + secondId + "/recovery-key", {
    method: "POST",
    headers: { ...headers, "x-pms-server-fingerprint": replacementFingerprint,
      authorization: bearer(first.id), "content-type": "application/json" },
    body: JSON.stringify({ password: candidate }),
  });
  assert.equal((await recover("wrong-password")).status, 403);
  const recovery = await recover(password);
  assert.equal(recovery.status, 201);
  const recovered = await recovery.json();
  assert.equal(recovered.keyId, firstKey.keyId);
  assert.equal(recovered.recoveryPassword, firstKey.recoveryPassword);
  const recorded = await fetch(base + "/backups/restores/" + recovered.restoreId + "/result", {
    method: "POST",
    headers: { ...headers, "x-pms-server-fingerprint": replacementFingerprint, "content-type": "application/json" },
    body: JSON.stringify({ succeeded: true }),
  });
  assert.equal(recorded.status, 201);
  assert.ok((await database.pmsBackupRestore.findUniqueOrThrow({ where: { id: recovered.restoreId } })).succeeded);
  assert.equal((await init()).status, 403);
  const historical = await database.pmsCloudBackup.findUniqueOrThrow({ where: { id: backupId } });
  assert.equal(historical.sourceInstallationId, installationId);
});
