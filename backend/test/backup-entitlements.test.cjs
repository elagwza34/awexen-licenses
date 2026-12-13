require('ts-node/register/transpile-only');
require('reflect-metadata');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Reflector } = require('@nestjs/core');
const { PermissionsGuard } = require('../src/common/guards/permissions.guard');
const { AdminBackupController } = require('../src/backups/admin-backup.controller');
const { parsePolicy, resolvePolicy } = require('../src/backups/license-backup-policy');

test('plan defaults, license overrides and inheritance are isolated', () => {
  const plan = { enabled: false, retentionDays: 30, automatic: false };
  const custom = resolvePolicy(plan, { enabled: true, intervalHours: 96 });
  assert.equal(custom.effective.enabled, true);
  assert.equal(custom.effective.intervalHours, 96);
  assert.equal(custom.effective.automatic, false);
  assert.equal(resolvePolicy(plan, null).effective.enabled, false);
  assert.equal(resolvePolicy(plan, {}).effective.intervalHours, 72);
  for (const invalid of [{enabled: 1}, {manual: 'false'}, {quotaBytes: -1}, {intervalHours: 169},
    {retentionDays: 3651}, {maxCount: 1.5}, {unknown: true}, {quotaBytes: null}, []])
    assert.throws(() => parsePolicy(invalid), {status: 400});
});

test('policy endpoints require administrator rights independent of frontend', () => {
  const guard = new PermissionsGuard(new Reflector());
  function check(method, permissions) {
    return guard.canActivate({
      getHandler: () => AdminBackupController.prototype[method], getClass: () => AdminBackupController,
      switchToHttp: () => ({getRequest: () => ({ admin: { permissions, roleKeys: [] } })}),
    });
  }
  for (const method of ['saveLicensePolicy', 'savePlanPolicy', 'updatePolicy'])
    assert.throws(() => check(method, ['backups.view']), {status: 403});
  const rights = ['backups.view', 'backups.manage'];
  assert.equal(check('saveLicensePolicy', rights), true);
  assert.throws(() => check('savePlanPolicy', rights), { status: 403 });
  assert.equal(check('savePlanPolicy', [...rights, 'plans.update']), true);
});
