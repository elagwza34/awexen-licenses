require("ts-node/register/transpile-only");
require("reflect-metadata");
const assert = require("node:assert/strict");
const { createHash, randomUUID, randomBytes } = require("node:crypto");
const { mkdtemp, readFile, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { spawn } = require("node:child_process");
const { setTimeout: delay } = require("node:timers/promises");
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
const { AdminBackupController } = require("../../src/backups/admin-backup.controller");
const { BackupLifecycle } = require("../../src/backups/backup-lifecycle");
const { PrivateBackupStorage } = require("../../src/backups/private-backup-storage");

async function runPmsFixture(repository, script, args, env, input) {
  const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File",
    join(repository, "scripts", script), ...args], {
    cwd: repository, windowsHide: true, env: { ...process.env, ...env },
  });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  child.stdin.end(input);
  const timer = setTimeout(() => child.kill(), 900_000);
  try {
    const code = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    assert.equal(code, 0, output);
  } finally {
    clearTimeout(timer);
  }
}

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
      BackupTransferService, CustomerBackupDownload, PmsInstallationsService, BackupLifecycle, BackupRecoveryKeys, AdminBackupController,
      { provide: PrismaService, useValue: database },
      { provide: ConfigService, useValue: cfg },
      { provide: LicenseCryptoService, useValue: {} },
      { provide: SecurityService, useValue: security },
      { provide: JwtService, useValue: jwt },
      { provide: BACKUP_STORAGE, useValue: new PrivateBackupStorage(directory) },
    ],
  }).compile();
  const app = module.createNestApplication();
  app.setGlobalPrefix('api/v1');
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }));
  await app.listen(0, "127.0.0.1");
  t.after(() => app.close());
  const origin = await app.getUrl();
  const base = origin + "/api/v1";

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
  const confirmation = JSON.parse(completeText);
  assert.equal(confirmation.backupId, backupId);
  assert.equal(confirmation.verified, true);
  assert.ok(Number.isFinite(Date.parse(confirmation.verifiedAt)));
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

  let secondId = randomUUID();
  const policySample = Buffer.concat([Buffer.from("PMSCLOUDBKP1"), Buffer.alloc(512, 0x53)]);
  let secondBytes = policySample;
  const managedRepository = process.env.PMS_BACKUP_WORKER_REPOSITORY;
  const managedPostgres = process.env.PMS_BACKUP_MANAGED_POSTGRES_BIN;
  let managedDirectory;
  const admin = await database.admin.create({ data: { email: "backup-admin@example.invalid", name: "Backup admin", passwordHash } });
  const rotated = await app.get(BackupRecoveryKeys).rotate(admin, company.id);
  const currentKeyResponse = await fetch(base + "/backups/keys/current", { method: "POST", headers });
  assert.equal(currentKeyResponse.status, 201);
  const firstKey = await currentKeyResponse.json();
  assert.equal(firstKey.keyId, rotated.keyId);
  assert.equal(firstKey.recoveryPassword.length, 43);
  if (managedRepository && managedPostgres) {
    managedDirectory = await mkdtemp(join(tmpdir(), "pms-managed-link-"));
    t.after(() => rm(managedDirectory, { force: true, recursive: true }));
    await writeFile(join(managedDirectory, ".pms-managed-link"), "");
    await runPmsFixture(managedRepository, "Run-IsolatedPostgresTests.ps1", [
      "-PostgresBin", managedPostgres, "-TestFilter", "FullyQualifiedName~Encrypted_backup_wrong_password_isolation_and_restoration_reconcile",
    ], {
      PMS_CLOUD_TEST_MANAGED_EXPORT: managedDirectory,
      PMS_CLOUD_TEST_MANAGED_COMPANY: company.id,
      PMS_CLOUD_TEST_MANAGED_KEY_ID: firstKey.keyId,
      PMS_CLOUD_TEST_MANAGED_KEY: firstKey.recoveryPassword,
    });
    const archived = JSON.parse(await readFile(join(managedDirectory, "managed.upload.json"), "utf8"));
    assert.equal(archived.recoveryKeyId, firstKey.keyId);
    assert.equal(archived.companyId, company.id);
    secondBytes = await readFile(join(managedDirectory, "managed.pmscloud"));
    assert.equal(createHash("sha256").update(secondBytes).digest("hex"), archived.sha256);
    secondId = archived.backupId;
  }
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
  const recoveryStarted = performance.now();
  const recovery = await recover(password);
  assert.equal(recovery.status, 201);
  const recovered = await recovery.json();
  assert.equal(recovered.keyId, firstKey.keyId);
  assert.equal(recovered.recoveryPassword, firstKey.recoveryPassword);
  if (managedDirectory) {
    t.diagnostic("Managed key retrieval ms: " + (performance.now() - recoveryStarted).toFixed(1));
    const route = base + "/portal/backup-companies/" + company.id + "/backups/" + secondId;
    const authorization = { authorization: bearer(first.id) };
    const metadata = await fetch(route, { headers: authorization });
    assert.equal(metadata.status, 200);
    const managedMetadata = await metadata.json();
    const downloaded = await fetch(route + "/download", { headers: authorization });
    assert.equal(downloaded.status, 200);
    const bytes = Buffer.from(await downloaded.arrayBuffer());
    assert.deepEqual(bytes, secondBytes);
    await writeFile(join(managedDirectory, "downloaded.pmscloud"), bytes, { flag: "wx" });
    await writeFile(join(managedDirectory, "downloaded.json"), JSON.stringify({ companyId: company.id, ...managedMetadata }), { flag: "wx" });
    // Only this replacement process receives the recovered key. The first
    // PostgreSQL fixture and source service have already shut down.
    await runPmsFixture(managedRepository, "Test-ManagedCloudRestore.ps1",
      ["-FixtureDirectory", managedDirectory, "-PostgresBin", managedPostgres], {}, recovered.recoveryPassword + "\n");
    const result = JSON.parse(await readFile(join(managedDirectory, "managed-result.json"), "utf8"));
    if (process.env.PMS_BACKUP_EVIDENCE)
      await writeFile(join(process.env.PMS_BACKUP_EVIDENCE, "reconciliation.json"), JSON.stringify(result));
    assert.equal(result.StockLedgerMismatches, 0);
    assert.equal(result.FinancialLedgerMismatches, 0);
    t.diagnostic("Managed restore and reconciliation seconds: " + result.RestoreSeconds.toFixed(2) + "; bytes: " + bytes.length);
  }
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

  const historyUrl = base + "/portal/backup-companies/" + company.id + "/restore-history";
  assert.equal((await fetch(historyUrl, { headers: { authorization: bearer(second.id) } })).status, 404);
  const history = await (await fetch(historyUrl, { headers: { authorization: bearer(first.id) } })).json();
  assert.equal(history[0].id, recovered.restoreId);
  assert.equal(history[0].succeeded, true);

  const administrator = app.get(AdminBackupController);
  const policyDefault = { quotaBytesOverride: null, retentionDaysOverride: null, maxArchiveBytesOverride: null, cloudUploadsEnabled: true };
  headers["x-pms-server-fingerprint"] = replacementFingerprint;
  const setPolicy = overrides => administrator.saveLicensePolicy(admin, license.id, { overrides });
  assert.equal(historical.sourceLicenseId, license.id);
  await database.plan.update({ where: { id: plan.id }, data: { backupPolicy: { enabled: false } } });
  assert.equal((await init(randomUUID(), policySample)).status, 403);
  const configured = await setPolicy({ enabled: true, maxCount: 2 });
  assert.equal(configured.base.enabled, false);
  assert.equal(configured.effective.enabled, true);
  assert.equal(configured.effective.intervalHours, 72);
  await assert.rejects(setPolicy({ maxCount: -1 }), { status: 400 });
  const policyResponse = await fetch(base + uploadRoute + "/policy", { headers });
  assert.equal(policyResponse.status, 200);
  const current = await policyResponse.json();
  assert.equal(current.countRemaining, 1);
  assert.equal(current.installationId, replacementId);
  const races = await Promise.all([init(randomUUID(), policySample), init(randomUUID(), policySample)]);
  assert.deepEqual(races.map(r => r.status).sort(), [201, 413]);
  const winner = await races.find(r => r.status === 201).json();
  await database.pmsBackupUpload.update({ where: { id: winner.uploadId }, data: { expiresAt: new Date(0) } });
  assert.equal((await fetch(base + uploadRoute + "/" + winner.uploadId + "/status", { headers })).status, 410);
  await database.pmsCloudBackup.update({ where: { id: secondId }, data: { expiresAt: new Date() } });
  await app.get(BackupLifecycle).collect();
  assert.equal((await administrator.licensePolicy(license.id)).count, 1);
  assert.equal((await fetch(base + "/portal/backup-companies/" + company.id + "/backups/" + secondId + "/download",
    { headers: { authorization: bearer(first.id) } })).status, 200);
  await database.plan.update({ where: { id: plan.id }, data: { backupPolicy: {} } });
  await setPolicy({});
  const pendingId = randomUUID();
  const pending = await init(pendingId, policySample);
  assert.equal(pending.status, 201);
  const pendingUrl = base + uploadRoute + "/" + (await pending.json()).uploadId;
  await administrator.updatePolicy(admin, company.id, { ...policyDefault, cloudUploadsEnabled: false });
  assert.equal((await init(randomUUID(), policySample)).status, 403);
  assert.equal((await write(0, pendingUrl, policySample)).status, 403);

  const fixtureQuota = secondBytes.length + 2048;
  const changed = await administrator.updatePolicy(admin, company.id, {
    ...policyDefault, quotaBytesOverride: fixtureQuota, retentionDaysOverride: 12, maxArchiveBytesOverride: 600,
  });
  assert.equal(changed.quotaBytes, String(fixtureQuota));
  const effective = await (await fetch(storage, { headers: { authorization: bearer(first.id) } })).json();
  assert.equal(effective.retentionDays, 12);
  assert.equal(effective.maxArchiveBytes, 600);
  assert.equal(effective.quotaBytes, String(fixtureQuota));
  assert.equal((await init(randomUUID(), Buffer.alloc(601))).status, 413);
  const retained = await init(randomUUID(), policySample);
  assert.equal(retained.status, 201);
  const remaining = Date.parse((await retained.json()).expiresAt) - Date.now();
  assert.ok(remaining > 11 * 86400000 && remaining <= 12 * 86400000);
  assert.equal(await database.auditLog.count({ where: { action: "pms.backup.policy.update" } }), 2);
  await administrator.updatePolicy(admin, company.id, policyDefault);

  if (process.env.PMS_BACKUP_EVIDENCE) {
    const { CustomerPortalService } = require("../../src/customer-portal/customer-portal.service");
    const portal = new CustomerPortalService(database);
    const companies = await portal.listBackupCompanies(first.id);
    const history = await portal.listCloudBackups(first.id, company.id);
    assert.ok(history.some(item => item.id === secondId));
    await assert.rejects(portal.listCloudBackups(second.id, company.id), { status: 404 });
    await assert.rejects(portal.listCloudBackups(first.id, company.id, 0, "invalid"), { status: 400 });
    const archives = await administrator.archives({license:String(license.id)});
    assert.ok(archives.some(b => b.id === secondId && b.status === "verified"));
    assert.deepEqual(await administrator.archives({customer:"not-present"}), []);
    assert.ok(archives.every(b => !("storageKey" in b)));
    const views = { companies, history, archives, overview: await administrator.overview(),
      policy: await administrator.licensePolicy(license.id), storage: await app.get(CustomerBackupDownload).usage(first.id, company.id),
      restores: await app.get(CustomerBackupDownload).restoreHistory(first.id, company.id) };
    await writeFile(join(process.env.PMS_BACKUP_EVIDENCE, "views.json"), JSON.stringify(views));
  }

  const workerRepository = process.env.PMS_BACKUP_WORKER_REPOSITORY;
  if (workerRepository) {
    const spool = await mkdtemp(join(tmpdir(), "pms-hosted-worker-"));
    t.after(() => rm(spool, { recursive: true, force: true }));
    const hostedId = randomUUID();
    const multipart = Buffer.concat([Buffer.from("PMSCLOUDBKP1"), Buffer.alloc(8 * 1024 * 1024, 0x65)]);
    const hostedHash = createHash("sha256").update(multipart).digest("hex");
    const input = {
      backupId: hostedId, companyId: company.id, sizeBytes: multipart.length, sha256: hostedHash,
      applicationVersion: "1.4.13", schemaVersion: "fixture", createdAt: new Date().toISOString(),
    };
    await writeFile(join(spool, hostedId + ".pmscloud"), multipart);
    await writeFile(join(spool, hostedId + ".upload.json"), JSON.stringify(input));
    await writeFile(join(spool, "fixture.json"), JSON.stringify({ centralUrl: origin + "/", backupId: hostedId, licenseKey, installationId: replacementId }));

    const child = spawn("dotnet", ["test", "tests/ERPSystem.IntegrationTests", "-c", "Release", "--no-build",
      "--filter", "FullyQualifiedName~CloudBackupHostedTransferTests"], {
      cwd: workerRepository, windowsHide: true,
      env: {
        ...process.env, PMS_BACKUP_WORKER_FIXTURE: spool, ASPNETCORE_ENVIRONMENT: "Testing",
        Jwt__SecretKey: "isolated-hosted-transfer-testing-signing-key",
        ConnectionStrings__DefaultConnection: "Host=127.0.0.1;Port=1;Database=unused_worker_fixture;Username=fixture",
        LocalInstallation: "false", Lan__Enabled: "false", LocalOwner__Enabled: "false",
        Database__ApplyMigrationsOnStartup: "false",
      },
    });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    const exited = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code) => resolve(code));
    });
    const timer = setTimeout(() => child.kill(), 260_000);
    try {
      let workerFingerprint;
      for (let attempt = 0; !workerFingerprint && attempt < 300; attempt++) {
        try {
          workerFingerprint = await readFile(join(spool, "enrollment.txt"), "utf8");
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
          if (child.exitCode !== null) break;
          await delay(100);
        }
      }
      assert.match(workerFingerprint ?? "", /^[A-Za-z0-9+/]{32}$/, output);
      await database.pmsInstallation.update({
        where: { licenseId: license.id }, data: { serverFingerprint: security.hashFingerprint([workerFingerprint]) },
      });
      await writeFile(join(spool, "bound"), "");
      assert.equal(await exited, 0, output);
      const persisted = JSON.parse(await readFile(join(spool, hostedId + ".upload.json"), "utf8"));
      assert.equal(persisted.verified, true);
      assert.equal(persisted.attempts, 1);
      const verified = await database.pmsCloudBackup.findUniqueOrThrow({ where: { id: hostedId }, include: { upload: true } });
      assert.ok(verified.verifiedAt);
      assert.equal(verified.sha256, hostedHash);
      assert.equal(verified.upload.id, persisted.uploadId);
      const downloadable = await fetch(base + "/portal/backup-companies/" + company.id + "/backups/" + hostedId + "/download", {
        headers: { authorization: bearer(first.id) },
      });
      assert.equal(downloadable.status, 200);
      assert.equal(createHash("sha256").update(Buffer.from(await downloadable.arrayBuffer())).digest("hex"), hostedHash);
      t.diagnostic("Actual ASP.NET Core worker completed after outage and mid-transfer host restart (" + multipart.length + " bytes).");
    } finally {
      clearTimeout(timer);
      if (child.exitCode === null) child.kill();
    }
  }
});
