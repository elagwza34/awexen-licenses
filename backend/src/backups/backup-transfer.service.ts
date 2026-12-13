import { resolvePolicy } from './license-backup-policy';
import { AuditEntity } from '@prisma/client';
import { companyBackupPolicy, maximumBackupBytes, type CompanyBackupOverrides } from './company-backup-policy';
import {
  BadRequestException, ConflictException, ForbiddenException, GoneException, Inject, Injectable,
  NotFoundException, PayloadTooLargeException, ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import type { Readable } from 'node:stream';
import { PrismaService } from '../common/prisma/prisma.service';
import { PmsInstallationsService } from '../licenses/pms-installations.service';
import { BackupStorageIntegrityError, type BackupStorage } from './private-backup-storage';

export const BACKUP_STORAGE = Symbol('BACKUP_STORAGE');
const partBytes = 8 * 1024 * 1024;
const day = 24 * 60 * 60 * 1000;
const sessionLifetime = 2 * day;

export interface InstallationCredentials {
  licenseKey: string;
  fingerprint: string;
}

type Scope = CompanyBackupOverrides & { licenseId: number; rights: ReturnType<typeof resolvePolicy>['effective'] };

export interface BackupInitialization {
  backupType?: string;
  backupId: string;
  companyId: string;
  recoveryKeyId?: string;
  sizeBytes: number;
  sha256: string;
  applicationVersion: string;
  schemaVersion: string;
}

@Injectable()
export class BackupTransferService {
  constructor(
    private readonly database: PrismaService,
    private readonly installations: PmsInstallationsService,
    private readonly config: ConfigService,
    @Inject(BACKUP_STORAGE) private readonly storage: BackupStorage | null,
  ) {}

  async policy(credentials: InstallationCredentials) {
    return this.withInstallation(credentials, async (tx, installationId, companyId, scope) => {
      const company = companyBackupPolicy(this.config, scope);
      const usage = await tx.pmsCloudBackup.aggregate({
        where: { companyId, purgedAt: null }, _sum: { sizeBytes: true },
      });
      const license = await tx.pmsCloudBackup.aggregate({
        where: { sourceLicenseId: scope.licenseId, purgedAt: null }, _sum: { sizeBytes: true }, _count: true,
      });
      const reservedBytes = Number(usage._sum.sizeBytes ?? 0n);
      const availableBytes = Math.max(0, Math.min(Number(company.quotaBytes) - reservedBytes,
        scope.rights.quotaBytes - Number(license._sum.sizeBytes ?? 0n)));
      return { installationId, companyId, reservedBytes, availableBytes, intervalHours: scope.rights.intervalHours,
        enabled: company.cloudUploadsEnabled && scope.rights.enabled, manual: scope.rights.manual,
        automatic: scope.rights.automatic, countRemaining: Math.max(0, scope.rights.maxCount - license._count) };
    });
  }

  async initialize(credentials: InstallationCredentials, input: BackupInitialization) {
    this.requireStorage();
    if (input.sizeBytes < 92) throw new BadRequestException('Cloud backup archive is truncated.');
    if (input.sizeBytes > maximumBackupBytes) throw new PayloadTooLargeException('Backup exceeds maximum size.');
    return this.withInstallation(credentials, async (tx, installationId, companyId, company) => {
      if (input.companyId !== companyId) throw new NotFoundException('Backup company not found.');
      const existing = await tx.pmsCloudBackup.findUnique({ where: { id: input.backupId }, include: { upload: true } });
      if (existing) {
        if ((existing.sourceLicenseId !== null && existing.sourceLicenseId !== company.licenseId) || existing.sourceInstallationId !== installationId || existing.companyId !== companyId ||
            existing.recoveryKeyId !== (input.recoveryKeyId ?? null) || existing.sha256 !== input.sha256 || existing.sizeBytes !== BigInt(input.sizeBytes))
          throw new ConflictException('Backup identifier is unavailable.');
        if (existing.purgedAt && !existing.deletedAt && !existing.verifiedAt && existing.upload) {
          // A cleaned session must reserve capacity again. Never revive a verified deletion.
          if (existing.backupType !== (input.backupType ?? null)) throw new ConflictException('Backup type changed.');
          await tx.pmsBackupUpload.delete({ where: { id: existing.upload.id } });
          await tx.pmsCloudBackup.delete({ where: { id: existing.id } });
        } else {
          if (existing.purgedAt || existing.deletedAt || !existing.upload) throw new GoneException('Backup is no longer available.');
          if (existing.verifiedAt) return { uploadId: existing.upload.id, partBytes, verified: true, expiresAt: existing.expiresAt };
          this.ensureTransferAllowed(company, input.sizeBytes, existing.backupType);
          if (existing.upload.expiresAt <= new Date()) {
            await tx.pmsBackupUpload.update({
              where: { id: existing.upload.id },
              data: { expiresAt: new Date(Date.now() + sessionLifetime), partsPurgedAt: null },
            });
          }
          return { uploadId: existing.upload.id, partBytes, verified: false, expiresAt: existing.expiresAt };
        }
      }

      const policy = this.ensureTransferAllowed(company, input.sizeBytes, input.backupType);
      if (input.recoveryKeyId && !await tx.pmsBackupCompanyKey.findFirst({
        where: { id: input.recoveryKeyId, companyId }, select: { id: true },
      })) throw new NotFoundException('Recovery key not found for this company.');

      if (input.backupType === 'automatic' && !company.rights.manual) {
        const recent = await tx.pmsCloudBackup.findFirst({ where: {
          sourceLicenseId: company.licenseId, backupType: 'automatic', purgedAt: null,
          createdAt: { gt: new Date(Date.now() - company.rights.intervalHours * 3600000) },
        }, select: { id: true } });
        if (recent) throw new ForbiddenException('Automatic backup interval has not elapsed.');
      }
      const licenseUsage = await tx.pmsCloudBackup.aggregate({
        where: { sourceLicenseId: company.licenseId, purgedAt: null },
        _sum: { sizeBytes: true }, _count: true,
      });
      if (licenseUsage._count >= company.rights.maxCount ||
          (licenseUsage._sum.sizeBytes ?? 0n) + BigInt(input.sizeBytes) > BigInt(company.rights.quotaBytes))
        throw new PayloadTooLargeException('License backup allowance exceeded.');
      const usage = await tx.pmsCloudBackup.aggregate({
        where: { companyId, purgedAt: null },
        _sum: { sizeBytes: true },
      });
      if ((usage._sum.sizeBytes ?? 0n) + BigInt(input.sizeBytes) > policy.quotaBytes)
        throw new PayloadTooLargeException('Company backup quota exceeded.');
      const totalQuota = Number(this.config.get('BACKUP_TOTAL_QUOTA_BYTES', 50 * 1024 ** 3));
      if (!Number.isSafeInteger(totalQuota) || totalQuota <= 0)
        throw new ServiceUnavailableException('Global backup quota is unavailable.');
      // Serialize global reservations while keeping binary transfers company-scoped.
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(883194037)::text`;
      const globalUsage = await tx.pmsCloudBackup.aggregate({
        where: { purgedAt: null },
        _sum: { sizeBytes: true },
      });
      if ((globalUsage._sum.sizeBytes ?? 0n) + BigInt(input.sizeBytes) > BigInt(totalQuota))
        throw new PayloadTooLargeException('Global backup quota exceeded.');

      const now = Date.now();
      const expiresAt = new Date(now + policy.retentionDays * day);
      const upload = await tx.pmsBackupUpload.create({
        data: {
          expiresAt: new Date(now + sessionLifetime),
          backup: { create: {
            id: input.backupId, companyId, sourceInstallationId: installationId,
            sourceLicenseId: company.licenseId, backupType: input.backupType,
            sizeBytes: BigInt(input.sizeBytes), sha256: input.sha256, applicationVersion: input.applicationVersion,
            schemaVersion: input.schemaVersion, recoveryKeyId: input.recoveryKeyId, expiresAt,
          } },
        },
      });
      await tx.auditLog.create({ data: { action: 'pms.backup.started', entity: AuditEntity.LICENSE,
        entityId: String(company.licenseId), metadata: { companyId, installationId, backupId: input.backupId } } });
      return { uploadId: upload.id, partBytes, verified: false, expiresAt };
    });
  }

  async status(credentials: InstallationCredentials, uploadId: string) {
    const storage = this.requireStorage();
    return this.withInstallation(credentials, async (tx, installationId, companyId, company) => {
      const upload = await this.getUpload(tx, uploadId, installationId, companyId);
      return {
        backupId: upload.backup.id, sha256: upload.backup.sha256, sizeBytes: Number(upload.backup.sizeBytes),
        verified: Boolean(upload.backup.verifiedAt),
        verifiedAt: upload.backup.verifiedAt,
        completedParts: upload.backup.verifiedAt ? [] : await storage.listParts(uploadId),
        partBytes,
      };
    });
  }

  async putPart(credentials: InstallationCredentials, uploadId: string, part: number, body: Readable, signal: AbortSignal) {
    const storage = this.requireStorage();
    return this.withInstallation(credentials, async (tx, installationId, companyId, company) => {
      const { backup } = await this.getUpload(tx, uploadId, installationId, companyId);
      if (backup.verifiedAt) throw new ConflictException('Backup was already verified.');
      const size = Number(backup.sizeBytes);
      this.ensureTransferAllowed(company, size, backup.backupType);
      const remaining = size - part * partBytes;
      if (!Number.isSafeInteger(part) || part < 0 || remaining <= 0) throw new BadRequestException('Invalid part number.');
      try {
        await storage.writePart(uploadId, part, body, Math.min(partBytes, remaining), signal);
      } catch (error) {
        if (error instanceof BackupStorageIntegrityError) throw new ConflictException(error.message);
        throw error;
      }
    });
  }

  async complete(credentials: InstallationCredentials, uploadId: string) {
    const storage = this.requireStorage();
    return this.withInstallation(credentials, async (tx, installationId, companyId, company) => {
      const { backup } = await this.getUpload(tx, uploadId, installationId, companyId);
      let verifiedAt = backup.verifiedAt;
      if (!verifiedAt) {
        const size = Number(backup.sizeBytes);
        this.ensureTransferAllowed(company, size, backup.backupType);
        const count = Math.ceil(size / partBytes);
        const parts = await storage.listParts(uploadId);
        if (parts.length !== count) throw new ConflictException('Upload is incomplete.');
        try {
          await storage.publish(uploadId, backup.storageKey, count, size, backup.sha256, AbortSignal.timeout(45_000), Buffer.from('PMSCLOUDBKP1'));
        } catch (error) {
          if (error instanceof BackupStorageIntegrityError) throw new ConflictException(error.message);
          throw error;
        }
        verifiedAt = new Date();
        await tx.pmsCloudBackup.update({ where: { id: backup.id }, data: { verifiedAt } });
        await tx.auditLog.create({ data: { action: 'pms.backup.verified', entity: AuditEntity.LICENSE,
          entityId: String(company.licenseId), metadata: { companyId, installationId, backupId: backup.id } } });
      }
      return { backupId: backup.id, sizeBytes: Number(backup.sizeBytes), sha256: backup.sha256, verified: true, verifiedAt };
    });
  }

  async cancel(credentials: InstallationCredentials, uploadId: string) {
    this.requireStorage();
    await this.withInstallation(credentials, async (tx, installationId, companyId) => {
      const { backup } = await this.getUpload(tx, uploadId, installationId, companyId);
      if (backup.verifiedAt) throw new ConflictException('Verified archives use customer deletion.');
      await tx.pmsCloudBackup.update({ where: { id: backup.id }, data: { deletedAt: new Date() } });
    });
  }

  private async getUpload(tx: Prisma.TransactionClient, id: string, installationId: string, companyId: string) {
    const upload = await tx.pmsBackupUpload.findFirst({
      where: { id, backup: { companyId, sourceInstallationId: installationId } },
      include: { backup: true },
    });
    if (!upload) throw new NotFoundException('Backup upload not found.');
    if (upload.backup.purgedAt || upload.backup.deletedAt || (!upload.backup.verifiedAt && upload.expiresAt <= new Date()))
      throw new GoneException('Upload is no longer available.');
    return upload;
  }

  private ensureTransferAllowed(company: Scope, size: number, kind?: string | null) {
    const policy = companyBackupPolicy(this.config, company);
    const rights = company.rights;
    if (!rights.enabled || !(kind === 'manual' ? rights.manual : kind === 'automatic' ? rights.automatic : rights.manual && rights.automatic))
      throw new ForbiddenException('Backup type disabled.');
    policy.maxArchiveBytes = Math.min(policy.maxArchiveBytes, rights.maxArchiveBytes);
    if (rights.retentionDays) policy.retentionDays = rights.retentionDays;
    if (!policy.cloudUploadsEnabled) throw new ForbiddenException('Company cloud upload is disabled.');
    if (size > policy.maxArchiveBytes) throw new PayloadTooLargeException('Backup exceeds company maximum size.');
    return policy;
  }

  private requireStorage() {
    if (!this.storage) throw new ServiceUnavailableException('Backup storage is unavailable.');
    return this.storage;
  }

  private withInstallation<T>(
    credentials: InstallationCredentials,
    action: (tx: Prisma.TransactionClient, installationId: string, companyId: string, company: Scope) => Promise<T>,
  ) {
    return this.database.$transaction(async (tx) => {
      const binding = await this.installations.authorizeBackupInstallation(tx, credentials.licenseKey, credentials.fingerprint);
      // Serialize quota reservations and part publication across service processes.
      await tx.$queryRaw`SELECT id FROM pms_backup_companies WHERE id=${binding.companyId}::uuid FOR UPDATE`;
      const company = await tx.pmsBackupCompany.findUniqueOrThrow({ where: { id: binding.companyId } });
      return action(tx, binding.installationId, binding.companyId, { ...company, licenseId: binding.licenseId, rights: resolvePolicy(binding.planPolicy, binding.licensePolicy).effective });
    }, { maxWait: 5_000, timeout: 60_000 });
  }
}
