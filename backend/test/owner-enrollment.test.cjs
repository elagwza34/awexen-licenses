require('ts-node/register/transpile-only');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { BackupRecoveryKeys } = require('../src/backups/backup-recovery-keys');
const input = { licenseKey:'fixture-key', serverFingerprint:'fixture', password:'fixture' };
function fixture(customerId=42, fingerprint='hash') {
  const tx = {
    $queryRaw:async()=>[],
    license:{findUnique:async()=>({id:3,customerId,customer:{status:'ACTIVE',passwordHash:'fixture'},status:'ACTIVE',startsAt:new Date(0),backupPolicy:null,plan:{backupPolicy:null}})},
    pmsInstallation:{findUnique:async()=>({installationId:'existing',serverFingerprint:fingerprint})},
    pmsBackupCompanyInstallation:{findUnique:async()=>({companyId:'owned',company:{customerId:42}})}
  };
  return new BackupRecoveryKeys({customer:{findUnique:async()=>({passwordHash:'fixture'})},$transaction:async cb=>cb(tx)},null,
    {verifyPassword:async pw=>pw==='fixture',hashFingerprint:()=> 'hash'},null);
}
test('existing owner enrollment is idempotent',async()=>{
  assert.deepEqual(await fixture().enrollOwner(42,input),{installationId:'existing',companyId:'owned'});
});
test('owner cannot enroll a different customer license',async()=>{
  await assert.rejects(fixture(1).enrollOwner(42,input),/owned backup license/);
});
test('owner cannot silently replace an enrolled server',async()=>{
  await assert.rejects(fixture(42,'different').enrollOwner(42,input),/Replacement/);
});
test('enrollment requires fresh owner password',async()=>{
  await assert.rejects(fixture().enrollOwner(42,{...input,password:'wrong'}),/confirmation/);
});
test('first enrollment binds the owned license and provisions a single wrapped key in one transaction',async()=>{
  const inserted = {};
  const tx = {
    $queryRaw:async()=>[],
    license:{findUnique:async()=>({id:7,customerId:42,customer:{name:'Fixture',status:'ACTIVE',passwordHash:'fixture'},
      status:'ACTIVE',startsAt:new Date(0),backupPolicy:null,plan:{backupPolicy:null}})},
    pmsInstallation:{findUnique:async()=>null,create:async({data})=>inserted.install=data},
    pmsBackupCompanyInstallation:{findUnique:async()=>null,create:async({data})=>inserted.binding=data},
    pmsCloudBackup:{findMany:async()=>[]},
    pmsBackupCompany:{create:async({data})=>{inserted.company=data;return {id:'12345678-1234-4555-8888-123456789012'};}},
    pmsBackupCompanyKey:{create:async({data})=>inserted.key=data},
    auditLog:{create:async({data})=>inserted.audit=data}
  };
  const keys = new BackupRecoveryKeys({customer:{findUnique:async()=>({passwordHash:'fixture'})},$transaction:async cb=>cb(tx)},null,
    {verifyPassword:async()=>true,hashFingerprint:()=> 'hash'},
    {get:key=>key==='BACKUP_ACTIVE_WRAPPING_KEY'?'v1':JSON.stringify({v1:'ab'.repeat(32)})});
  const result=await keys.enrollOwner(42,input);
  assert.equal(inserted.install.licenseId,7);
  assert.equal(inserted.company.customerId,42);
  assert.deepEqual(inserted.binding,result);
  assert.equal(inserted.key.companyId,result.companyId);
  assert.ok(inserted.key.wrappedKey.length>32);
  assert.equal(inserted.audit.metadata.customerId,42);
  assert.equal(inserted.audit.metadata.installationId,inserted.install.installationId);
  assert.equal(JSON.stringify(result).includes('password'),false);
});
