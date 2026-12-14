import { resolvePolicy } from './license-backup-policy';
import {
  Body, ConflictException, Controller, ForbiddenException, Header, Injectable, NotFoundException, Param, ParseUUIDPipe,
  Post, Req, ServiceUnavailableException, UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Throttle } from '@nestjs/throttler';
import { AuditEntity, type Prisma } from '@prisma/client';
import { IsBoolean, IsString, MaxLength, MinLength } from 'class-validator';
import { randomBytes, randomUUID } from 'node:crypto';
import type { Request } from 'express';
import { CurrentAdmin, Public, RequirePermissions, type AuthAdmin } from '../common/decorators';
import { SecurityService } from '../common/crypto/security.service';
import { PrismaService } from '../common/prisma/prisma.service';
import { CustomerJwtGuard, CurrentCustomer } from '../customer-portal/customer-jwt.guard';
import { PmsInstallationsService } from '../licenses/pms-installations.service';
import { wrapBackupPassword, unwrapBackupPassword } from './recovery-key-envelope';

class RestoreResultBody {
  @IsBoolean() succeeded!: boolean;
}

class OwnerEnrollmentBody {
  @IsString() @MinLength(10) @MaxLength(64) licenseKey!: string;
  @IsString() @MinLength(32) @MaxLength(32) serverFingerprint!: string;
  @IsString() @MinLength(1) @MaxLength(256) password!: string;
}

class RecoverKeyBody {
  @IsString() @MinLength(1) @MaxLength(256) password!: string;
}

@Injectable()
export class BackupRecoveryKeys {
  constructor(
    private readonly db: PrismaService,
    private readonly installation: PmsInstallationsService,
    private readonly security: SecurityService,
    private readonly config: ConfigService,
  ) {}

  async enrollOwner(customerId: number, input: OwnerEnrollmentBody) {
    const account = await this.db.customer.findUnique({ where: { id: customerId }, select: { passwordHash: true } });
    if (!account?.passwordHash || !await this.security.verifyPassword(input.password, account.passwordHash))
      throw new ForbiddenException('Owner confirmation required.');
    return this.db.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM licenses WHERE license_key=${input.licenseKey} FOR UPDATE`;
      const license = await tx.license.findUnique({ where: { licenseKey: input.licenseKey }, include: { customer: true, plan: true } });
      if (!license || license.customerId !== customerId || license.customer.passwordHash !== account.passwordHash ||
          license.customer.status !== 'ACTIVE' || license.customer.deletedAt || !['ACTIVE','TRIAL'].includes(license.status) ||
          license.startsAt > new Date() || (license.expiresAt && license.expiresAt <= new Date()) ||
          !resolvePolicy(license.plan.backupPolicy, license.backupPolicy).effective.enabled)
        throw new ForbiddenException('Active owned backup license required.');
      const fingerprint = this.security.hashFingerprint([input.serverFingerprint]);
      const existing = await tx.pmsInstallation.findUnique({ where: { licenseId: license.id } });
      if (existing && existing.serverFingerprint !== fingerprint)
        throw new ConflictException('Replacement requires approval by the license administrator.');
      const installationId = existing?.installationId ?? randomUUID();
      if (!existing) await tx.pmsInstallation.create({ data: { licenseId: license.id, installationId, serverFingerprint: fingerprint } });
      const binding = await tx.pmsBackupCompanyInstallation.findUnique({ where: { installationId }, include: { company: true } });
      if (binding) {
        if (binding.company.customerId !== customerId) throw new ForbiddenException();
        return { companyId: binding.companyId, installationId };
      }
      // Preserve existing archives after an admin-approved replacement. Ambiguous history needs admin review.
      const prior = await tx.pmsCloudBackup.findMany({ where: { sourceLicenseId: license.id }, distinct: ['companyId'], select: { companyId: true }, take: 2 });
      if (prior.length > 1) throw new ConflictException('Administrator must choose the company.');
      let companyId = prior[0]?.companyId;
      if (companyId) {
        if (!await tx.pmsBackupCompany.findFirst({ where: { id: companyId, customerId } })) throw new ForbiddenException();
      } else {
        const company = await tx.pmsBackupCompany.create({ data: { customerId, name: license.customer.name.slice(0,150) + ' - PMS #' + license.id } });
        companyId = company.id;
        const wrapVersion = this.config.get<string>('BACKUP_ACTIVE_WRAPPING_KEY');
        const master = this.master(wrapVersion);
        const key = randomBytes(32);
        const id = randomUUID();
        try {
          const wrappedKey = wrapBackupPassword(master, this.context(companyId, id, wrapVersion!), key);
          await tx.pmsBackupCompanyKey.create({ data: { companyId, id, wrapVersion: wrapVersion!, wrappedKey } });
        } finally { key.fill(0); master.fill(0); }
      }
      await tx.pmsBackupCompanyInstallation.create({ data: { companyId, installationId } });
      await tx.auditLog.create({ data: { action: 'pms.backup.owner.enroll', entity: AuditEntity.LICENSE,
        entityId: String(license.id), metadata: { customerId, installationId, companyId } } });
      return { companyId, installationId };
    });
  }

  async current(request: Request) {
    return this.db.$transaction(async (tx) => {
      const binding = await this.authorize(tx, request);
      await this.lockCompany(tx, binding.companyId);
      const key = await tx.pmsBackupCompanyKey.findFirst({ where: { companyId: binding.companyId, retiredAt: null } });
      if (!key) throw new NotFoundException('No active recovery key is configured.');
      const password = this.open(key);
      await this.audit(tx, binding.company.customerId, binding.companyId, key.id, 'pms.backup.key.provision');
      return { keyId: key.id, companyId: binding.companyId, recoveryPassword: password };
    });
  }

  async recover(customerId: number, companyId: string, backupId: string, password: string, request: Request) {
    const account = await this.db.customer.findUnique({
      where: { id: customerId }, select: { passwordHash: true, authVersion: true },
    });
    if (!account?.passwordHash || !await this.security.verifyPassword(password, account.passwordHash))
      throw new ForbiddenException('Current account password is required.');

    return this.db.$transaction(async (tx) => {
      const binding = await this.authorize(tx, request);
      if (binding.companyId !== companyId || binding.company.customerId !== customerId)
        throw new NotFoundException('Backup not found.');
      if (!resolvePolicy(binding.planPolicy, binding.licensePolicy).effective.restore)
        throw new ForbiddenException('Restore is not permitted.');
      const activeAccount = await tx.customer.findFirst({
        where: { id: customerId, authVersion: account.authVersion, status: 'ACTIVE', deletedAt: null },
        select: { id: true },
      });
      if (!activeAccount) throw new ForbiddenException('Account session changed.');
      await this.lockCompany(tx, companyId);
      const backup = await tx.pmsCloudBackup.findFirst({
        where: { id: backupId, companyId, deletedAt: null, expiresAt: { gt: new Date() }, verifiedAt: { not: null } },
        select: { recoveryKeyId: true, sourceLicenseId: true },
      });
      if (backup?.sourceLicenseId && backup.sourceLicenseId !== binding.licenseId)
        throw new NotFoundException('Backup not found.');
      const key = backup?.recoveryKeyId && await tx.pmsBackupCompanyKey.findFirst({
        where: { id: backup.recoveryKeyId, companyId },
      });
      if (!key) throw new NotFoundException('Recovery key is unavailable for this backup.');
      const recoveryPassword = this.open(key);
      await this.audit(tx, customerId, companyId, key.id, 'pms.backup.key.recover', backupId);
      const restore = await tx.pmsBackupRestore.create({
        data: { backupId, installationId: binding.installationId, expiresAt: new Date(Date.now() + 2 * 60 * 60 * 1000) },
      });
      return { keyId: key.id, recoveryPassword, restoreId: restore.id };
    });
  }

  async recordOutcome(request: Request, restoreId: string, succeeded: boolean) {
    await this.db.$transaction(async (tx) => {
      const binding = await this.authorize(tx, request);
      await this.lockCompany(tx, binding.companyId);
      const restore = await tx.pmsBackupRestore.findFirst({
        where: { id: restoreId, installationId: binding.installationId, backup: { companyId: binding.companyId } },
      });
      if (!restore) throw new NotFoundException('Restore request not found.');
      if (restore.finishedAt) {
        if (restore.succeeded !== succeeded) throw new ConflictException('Restore result was already recorded.');
        return;
      }
      await tx.pmsBackupRestore.update({ where: { id: restoreId }, data: { finishedAt: new Date(), succeeded } });
      await tx.auditLog.create({ data: {
        action: succeeded ? 'pms.backup.restore.succeeded' : 'pms.backup.restore.failed',
        entity: AuditEntity.CUSTOMER, entityId: String(binding.company.customerId),
        metadata: { restoreId, companyId: binding.companyId, backupId: restore.backupId },
      } });
    });
    return { recorded: true };
  }

  async rotate(admin: AuthAdmin, companyId: string) {
    const wrapVersion = this.config.get<string>('BACKUP_ACTIVE_WRAPPING_KEY');
    const master = this.master(wrapVersion);
    const password = randomBytes(32);
    const keyId = randomUUID();
    try {
      const wrappedKey = wrapBackupPassword(master, this.context(companyId, keyId, wrapVersion!), password);
      return await this.db.$transaction(async (tx) => {
        await this.lockCompany(tx, companyId);
        const company = await tx.pmsBackupCompany.findUnique({ where: { id: companyId } });
        if (!company) throw new NotFoundException('Backup company not found.');
        await tx.pmsBackupCompanyKey.updateMany({ where: { companyId, retiredAt: null }, data: { retiredAt: new Date() } });
        await tx.pmsBackupCompanyKey.create({ data: { id: keyId, companyId, wrapVersion: wrapVersion!, wrappedKey } });
        await tx.auditLog.create({ data: {
          adminId: admin.id, adminEmail: admin.email, action: 'pms.backup.key.rotate',
          entity: AuditEntity.CUSTOMER, entityId: String(company.customerId), metadata: { companyId, keyId },
        } });
        return { keyId };
      });
    } finally {
      master.fill(0);
      password.fill(0);
    }
  }

  private authorize(tx: Prisma.TransactionClient, request: Request) {
    const license = request.header('x-pms-license-key');
    const fingerprint = request.header('x-pms-server-fingerprint');
    if (!license || !fingerprint || license.length > 64 || fingerprint.length > 128)
      throw new ForbiddenException('Company installation credentials are required.');
    return this.installation.authorizeBackupInstallation(tx, license, fingerprint);
  }

  private async lockCompany(tx: Prisma.TransactionClient, companyId: string) {
    await tx.$queryRaw`SELECT id FROM pms_backup_companies WHERE id=${companyId}::uuid FOR UPDATE`;
  }

  private async audit(tx: Prisma.TransactionClient, customerId: number, companyId: string, keyId: string, action: string, backupId?: string) {
    await tx.auditLog.create({ data: {
      action, entity: AuditEntity.CUSTOMER, entityId: String(customerId),
      metadata: { companyId, keyId, ...(backupId ? { backupId } : {}) },
    } });
  }

  private master(version?: string) {
    if (!version || !/^[a-zA-Z0-9_-]{1,40}$/.test(version))
      throw new ServiceUnavailableException('Backup key configuration is unavailable.');
    try {
      const keys: unknown = JSON.parse(this.config.get<string>('BACKUP_WRAPPING_KEYS', '{}'));
      const raw = keys && typeof keys === 'object' && Object.hasOwn(keys, version)
        ? (keys as Record<string, unknown>)[version] : null;
      if (typeof raw === 'string' && /^[0-9a-fA-F]{64}$/.test(raw)) return Buffer.from(raw, 'hex');
    } catch {
      // Invalid server configuration must never become an unprotected key.
    }
    throw new ServiceUnavailableException('Backup key configuration is unavailable.');
  }

  private context(companyId: string, keyId: string, version: string) {
    return `pms-cloud-key-v1:${companyId}:${keyId}:${version}`;
  }

  private open(key: { companyId: string; id: string; wrapVersion: string; wrappedKey: Uint8Array }) {
    const master = this.master(key.wrapVersion);
    try {
      const password = unwrapBackupPassword(master, this.context(key.companyId, key.id, key.wrapVersion), key.wrappedKey);
      try { return password.toString('base64url'); }
      finally { password.fill(0); }
    } catch {
      throw new ServiceUnavailableException('Recovery key could not be unwrapped.');
    } finally { master.fill(0); }
  }
}

@Controller()
export class BackupRecoveryKeysController {
  constructor(private readonly keys: BackupRecoveryKeys) {}

  @Post('portal/backup-enrollment')
  @Public()
  @UseGuards(CustomerJwtGuard)
  @Header('Cache-Control', 'private, no-store')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  enroll(@CurrentCustomer() customer: { id: number }, @Body() body: OwnerEnrollmentBody) {
    return this.keys.enrollOwner(customer.id, body);
  }

  @Post('backups/keys/current')
  @Public()
  @Header('Cache-Control', 'private, no-store')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  current(@Req() request: Request) {
    return this.keys.current(request);
  }

  @Post('portal/backup-companies/:companyId/backups/:backupId/recovery-key')
  @Public()
  @UseGuards(CustomerJwtGuard)
  @Header('Cache-Control', 'private, no-store')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  recover(
    @CurrentCustomer() customer: { id: number },
    @Param('companyId', new ParseUUIDPipe({ version: '4' })) companyId: string,
    @Param('backupId', new ParseUUIDPipe({ version: '4' })) backupId: string,
    @Body() body: RecoverKeyBody,
    @Req() request: Request,
  ) {
    return this.keys.recover(customer.id, companyId, backupId, body.password, request);
  }

  @Post('backups/restores/:restoreId/result')
  @Public()
  @Throttle({ default: { limit: 15, ttl: 60_000 } })
  record(
    @Param('restoreId', new ParseUUIDPipe({ version: '4' })) restoreId: string,
    @Body() body: RestoreResultBody,
    @Req() request: Request,
  ) {
    return this.keys.recordOutcome(request, restoreId, body.succeeded);
  }

  @Post('admin/backups/companies/:companyId/keys/rotate')
  @RequirePermissions('backups.keys.rotate')
  rotate(@CurrentAdmin() admin: AuthAdmin, @Param('companyId', new ParseUUIDPipe({ version: '4' })) companyId: string) {
    return this.keys.rotate(admin, companyId);
  }
}
