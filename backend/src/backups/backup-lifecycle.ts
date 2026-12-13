import { ConflictException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { AuditEntity } from '@prisma/client';
import { PrismaService } from '../common/prisma/prisma.service';
import { BACKUP_STORAGE } from './backup-transfer.service';
import type { BackupStorage } from './private-backup-storage';

@Injectable()
export class BackupLifecycle {
  private readonly logger = new Logger(BackupLifecycle.name);

  constructor(
    private readonly database: PrismaService,
    @Inject(BACKUP_STORAGE) private readonly storage: BackupStorage | null,
  ) {}

  async deleteArchive(customerId: number, companyId: string, backupId: string) {
    await this.database.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM pms_backup_companies WHERE id=${companyId}::uuid FOR UPDATE`;
      const backup = await tx.pmsCloudBackup.findFirst({
        where: { id: backupId, companyId, company: { customerId }, verifiedAt: { not: null } },
        select: { deletedAt: true, createdAt: true },
      });
      if (!backup) throw new NotFoundException('Backup not found.');
      if (backup.deletedAt) return;
      if (await tx.pmsBackupRestore.count({ where: { backupId, finishedAt: null, expiresAt: { gt: new Date() } } }))
        throw new ConflictException('Backup is reserved for an active restore.');

      const replacement = await tx.pmsCloudBackup.findFirst({
        where: { companyId, deletedAt: null, verifiedAt: { not: null }, expiresAt: { gt: new Date() },
          OR: [{ createdAt: { gt: backup.createdAt } }, { createdAt: backup.createdAt, id: { gt: backupId } }] },
        select: { id: true },
      });
      if (!replacement) throw new ConflictException('The newest verified recovery copy is protected.');
      await tx.pmsCloudBackup.update({ where: { id: backupId }, data: { deletedAt: new Date() } });
      await tx.auditLog.create({ data: {
        action: 'pms.backup.delete', entity: AuditEntity.CUSTOMER, entityId: String(customerId),
        metadata: { companyId, backupId },
      } });
    });
  }

  @Interval(60_000)
  async collect() {
    const storage = this.storage;
    if (!storage) return;
    const now = new Date();
    const candidates = await this.database.pmsCloudBackup.findMany({
      where: { OR: [
        { purgedAt: null, OR: [{ deletedAt: { not: null } }, { expiresAt: { lte: now } },
          { verifiedAt: null, upload: { expiresAt: { lte: now }, partsPurgedAt: null } }] },
        { verifiedAt: { not: null }, upload: { partsPurgedAt: null } },
      ] },
      take: 50,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true, companyId: true },
    });

    for (const candidate of candidates) {
      try {
        await this.database.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT id FROM pms_backup_companies WHERE id=${candidate.companyId}::uuid FOR UPDATE`;
          const record = await tx.pmsCloudBackup.findUnique({ where: { id: candidate.id }, include: { upload: true } });
          if (!record) return;
          const sessionExpired = !record.verifiedAt && record.upload && record.upload.expiresAt <= now;
          // Keep a recovery window open until a newer verified copy exists.
          if (record.verifiedAt && !record.deletedAt && !record.purgedAt && record.expiresAt <= now) {
            const newer = await tx.pmsCloudBackup.findFirst({
              where: { companyId: record.companyId, sourceLicenseId: record.sourceLicenseId,
                ...(record.recoveryKeyId ? { recoveryKeyId: { not: null } } : {}), deletedAt: null, purgedAt: null, verifiedAt: { not: null },
                OR: [{ createdAt: { gt: record.createdAt } }, { createdAt: record.createdAt, id: { gt: record.id } }] },
              select: { id: true },
            });
            if (!newer) {
              await tx.pmsCloudBackup.update({ where: { id: record.id },
                data: { expiresAt: new Date(now.getTime() + 86400000) } });
              return;
            }
          }
          const purge = !record.purgedAt && (record.deletedAt || record.expiresAt <= now || sessionExpired);
          if (record.upload && !record.upload.partsPurgedAt && (purge || record.verifiedAt || sessionExpired)) {
            await storage.clearParts(record.upload.id);
            await tx.pmsBackupUpload.update({ where: { id: record.upload.id }, data: { partsPurgedAt: now } });
          }
          if (purge && !await tx.pmsBackupRestore.count({
            where: { backupId: record.id, finishedAt: null, expiresAt: { gt: now } },
          })) {
            await storage.remove(record.storageKey);
            await tx.auditLog.create({ data: { action: sessionExpired ? 'pms.backup.session.expired' : 'pms.backup.purged',
              entity: AuditEntity.CUSTOMER, entityId: String((await tx.pmsBackupCompany.findUniqueOrThrow({
                where: { id: record.companyId }, select: { customerId: true } })).customerId),
              metadata: { companyId: record.companyId, backupId: record.id, licenseId: record.sourceLicenseId } } });
            await tx.pmsCloudBackup.update({
              where: { id: record.id }, data: { purgedAt: now, deletedAt: sessionExpired ? record.deletedAt : record.deletedAt ?? now },
            });
          }
        });
      } catch (error) {
        this.logger.warn(`Backup cleanup will retry for ${candidate.id} (${error instanceof Error ? error.name : 'error'}).`);
      }
    }
  }
}
