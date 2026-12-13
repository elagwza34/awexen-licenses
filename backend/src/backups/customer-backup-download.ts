import { resolvePolicy } from './license-backup-policy';
import { AuditEntity } from '@prisma/client';
import { companyBackupPolicy } from './company-backup-policy';
import { ConfigService } from '@nestjs/config';
import { BackupLifecycle } from './backup-lifecycle';
import {
  BadRequestException, Body, Controller, Delete, Get, Header, HttpCode, Inject, Injectable, NotFoundException, Param,
  ParseUUIDPipe, ServiceUnavailableException, StreamableFile, UseGuards,
} from '@nestjs/common';
import { PrismaService } from '../common/prisma/prisma.service';
import { Public } from '../common/decorators';
import { CurrentCustomer, CustomerJwtGuard } from '../customer-portal/customer-jwt.guard';
import { BACKUP_STORAGE } from './backup-transfer.service';
import type { BackupStorage } from './private-backup-storage';
import { Equals } from 'class-validator';

class DeleteBackupBody {
  @Equals(true) confirm!: boolean;
}

@Injectable()
export class CustomerBackupDownload {
  constructor(
    private readonly database: PrismaService,
    @Inject(BACKUP_STORAGE) private readonly storage: BackupStorage | null,
    private readonly config: ConfigService,
  ) {}

  async usage(customerId: number, companyId: string) {
    const company = await this.database.pmsBackupCompany.findFirst({
      where: { id: companyId, customerId },
    });
    if (!company) throw new NotFoundException('Backup company not found.');
    const totals = await this.database.pmsCloudBackup.aggregate({
      where: { companyId, purgedAt: null },
      _sum: { sizeBytes: true },
    });
    const policy = companyBackupPolicy(this.config, company);
    return {
      reservedBytes: (totals._sum.sizeBytes ?? 0n).toString(),
      quotaBytes: policy.quotaBytes.toString(),
      retentionDays: policy.retentionDays,
      maxArchiveBytes: policy.maxArchiveBytes,
      cloudUploadsEnabled: policy.cloudUploadsEnabled,
    };
  }

  async restoreHistory(customerId: number, companyId: string) {
    const company = await this.database.pmsBackupCompany.findFirst({
      where: { id: companyId, customerId }, select: { id: true },
    });
    if (!company) throw new NotFoundException('Backup company not found.');
    return this.database.pmsBackupRestore.findMany({
      where: { backup: { companyId } },
      orderBy: [{ startedAt: 'desc' }, { id: 'desc' }], take: 25,
      select: { id: true, backupId: true, startedAt: true, finishedAt: true, expiresAt: true, succeeded: true },
    });
  }

  async metadata(customerId: number, companyId: string, backupId: string) {
    const backup = await this.database.pmsCloudBackup.findFirst({
      where: { id: backupId, companyId, company: { customerId }, deletedAt: null,
        verifiedAt: { not: null }, expiresAt: { gt: new Date() } },
      select: { id: true, sizeBytes: true, sha256: true, schemaVersion: true, applicationVersion: true,
        createdAt: true, expiresAt: true },
    });
    if (!backup) throw new NotFoundException('Backup not found.');
    return { ...backup, sizeBytes: backup.sizeBytes.toString() };
  }

  async open(customerId: number, companyId: string, backupId: string) {
    const found = await this.database.pmsCloudBackup.findFirst({
      where: { id: backupId, companyId, company: { customerId }, deletedAt: null,
        verifiedAt: { not: null }, expiresAt: { gt: new Date() } },
      select: { id: true, sourceLicenseId: true, storageKey: true, sizeBytes: true },
    });
    if (!found) throw new NotFoundException('Backup not found.');
    if (found.sourceLicenseId) {
      const source = await this.database.license.findFirst({
        where: { id: found.sourceLicenseId, customerId },
        select: { backupPolicy: true, plan: { select: { backupPolicy: true } } },
      });
      if (!source || !resolvePolicy(source.plan.backupPolicy, source.backupPolicy).effective.download)
        throw new NotFoundException('Backup not found.');
    }
    await this.database.auditLog.create({ data: { action: 'pms.backup.download.requested',
      entity: AuditEntity.CUSTOMER, entityId: String(customerId), metadata: { companyId, backupId } } });
    if (!this.storage) throw new ServiceUnavailableException('Backup storage is unavailable.');

    try {
      return new StreamableFile(await this.storage.open(found.storageKey), {
        type: 'application/octet-stream',
        disposition: `attachment; filename="pms-${found.id}.pmscloud"`,
        length: Number(found.sizeBytes),
      });
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
        throw new ServiceUnavailableException('Verified archive is unavailable.');
      throw error;
    }
  }
}

@Controller('portal/backup-companies/:companyId')
@Public()
@UseGuards(CustomerJwtGuard)
export class CustomerBackupDownloadController {
  constructor(private readonly download: CustomerBackupDownload, private readonly lifecycle: BackupLifecycle) {}

  @Get('restore-history')
  restoreHistory(
    @CurrentCustomer() customer: { id: number },
    @Param('companyId', new ParseUUIDPipe({ version: '4' })) companyId: string,
  ) {
    return this.download.restoreHistory(customer.id, companyId);
  }

  @Get('storage')
  usage(
    @CurrentCustomer() customer: { id: number },
    @Param('companyId', new ParseUUIDPipe({ version: '4' })) companyId: string,
  ) {
    return this.download.usage(customer.id, companyId);
  }

  @Get('backups/:backupId')
  metadata(
    @CurrentCustomer() customer: { id: number },
    @Param('companyId', new ParseUUIDPipe({ version: '4' })) companyId: string,
    @Param('backupId', new ParseUUIDPipe({ version: '4' })) backupId: string,
  ) {
    return this.download.metadata(customer.id, companyId, backupId);
  }

  @Delete('backups/:backupId')
  @HttpCode(204)
  async delete(
    @CurrentCustomer() customer: { id: number },
    @Param('companyId', new ParseUUIDPipe({ version: '4' })) companyId: string,
    @Param('backupId', new ParseUUIDPipe({ version: '4' })) backupId: string,
    @Body() input: DeleteBackupBody,
  ) {
    if (input?.confirm !== true) throw new BadRequestException('Confirm cloud backup deletion.');
    await this.lifecycle.deleteArchive(customer.id, companyId, backupId);
  }

  @Get('backups/:backupId/download')
  @Header('Cache-Control', 'private, no-store')
  open(
    @CurrentCustomer() customer: { id: number },
    @Param('companyId', new ParseUUIDPipe({ version: '4' })) companyId: string,
    @Param('backupId', new ParseUUIDPipe({ version: '4' })) backupId: string,
  ) {
    return this.download.open(customer.id, companyId, backupId);
  }
}
