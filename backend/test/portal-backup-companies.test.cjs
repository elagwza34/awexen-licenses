require("ts-node/register/transpile-only");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { CustomerPortalController } = require("../src/customer-portal/customer-portal.controller");
const { CustomerPortalService } = require("../src/customer-portal/customer-portal.service");

test("backup company listing uses authenticated account scope", async () => {
  const companies = [
    { id: "company-a", customerId: 17, name: "Company A" },
    { id: "company-b", customerId: 18, name: "Company B" },
  ];
  const prisma = {
    pmsBackupCompany: {
      async findMany(query) {
        assert.deepEqual(query.select, { id: true, name: true });
        return companies
          .filter((company) => company.customerId === query.where.customerId)
          .map(({ id, name }) => ({ id, name }));
      },
    },
  };
  const portal = new CustomerPortalService(prisma, {}, {}, {});
  const controller = new CustomerPortalController(portal, {}, {}, {});
  assert.deepEqual(await controller.backupCompanies({ id: 17 }), [{ id: "company-a", name: "Company A" }]);
  assert.deepEqual(await controller.backupCompanies({ id: 18 }), [{ id: "company-b", name: "Company B" }]);
  assert.deepEqual(await controller.backupCompanies({ id: 19 }), []);
});

test("backup metadata is scoped to the owning account and excludes storage keys", async () => {
  const companyId = "1bfce3b4-ff82-4159-b15e-cfb86f19e2cc";
  const prisma = {
    pmsBackupCompany: {
      async findFirst(query) {
        assert.equal(query.where.id, companyId);
        assert.equal(query.select.backups.where.deletedAt, null);
        assert.deepEqual(query.select.backups.where.verifiedAt, { not: null });
        assert.equal(query.select.backups.select.storageKey, undefined);
        return query.where.customerId === 17
          ? { backups: [{ id: "backup-1", sizeBytes: 9007199254740993n }] }
          : null;
      },
    },
  };
  const portal = new CustomerPortalService(prisma, {}, {}, {});
  assert.deepEqual(await portal.listCloudBackups(17, companyId), [{ id: "backup-1", sizeBytes: "9007199254740993" }]);
  await assert.rejects(portal.listCloudBackups(18, companyId), { status: 404 });
});
