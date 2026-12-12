const test = require("node:test");
const assert = require("node:assert/strict");
const { ReleasesService } = require("../dist/releases/releases.service");

test("release response retains legacy checksum and attaches only matching manifest", async () => {
  const checksum = "a".repeat(64);
  const release = { version: "1.4.15", platform: "WINDOWS", channel: "stable",
    downloadUrl: "https://example.invalid/pms.exe", checksum, fileSize: 100n };
  const service = new ReleasesService({ appVersion: { findFirst: async () => release } });
  const saved = process.env.PMS_RELEASE_MANIFEST;
  const envelope = (size) => JSON.stringify({
    manifest: Buffer.from(JSON.stringify({ ...release, format: "PMS-UPDATE-V1", fileSize: size,
      sha256: checksum, expiresAt: new Date(Date.now() + 86400000).toISOString() })).toString("base64"),
    manifestSignature: "opaque-test-signature"
  });
  try {
    process.env.PMS_RELEASE_MANIFEST = envelope(100);
    const { data } = await service.latestFor("WINDOWS");
    assert.equal(data.checksum, checksum);
    assert.equal(data.sha256, checksum);
    assert.equal(data.manifestSignature, "opaque-test-signature");
    process.env.PMS_RELEASE_MANIFEST = envelope(101);
    assert.equal((await service.latestFor("WINDOWS")).data.manifest, undefined);
  } finally {
    if (saved === undefined) delete process.env.PMS_RELEASE_MANIFEST;
    else process.env.PMS_RELEASE_MANIFEST = saved;
  }
});
