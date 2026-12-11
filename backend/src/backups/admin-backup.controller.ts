import { ConfigService } from '@nestjs/config';
import { companyBackupPolicy, maximumBackupBytes } from './company-backup-policy';
import { BadRequestException, Body, ConflictException, Controller, Get, NotFoundException, Param, ParseUUIDPipe, Post, Put } from '@nestjs/common';
import { AuditEntity } from '@prisma/client';
import { IsBoolean, IsInt, Max, MaxLength, Min, MinLength, ValidateIf } from 'class-validator';
import { CurrentAdmin, RequirePermissions, type AuthAdmin } from '../common/decorators';
import { PrismaService } from '../common/prisma/prisma.service';

class CreateBackupCompanyBody {
  @IsInt() @Min(1) customerId!: number;
  @MinLength(1) @MaxLength(180) name!: string;
}

class BackupPolicyBody {
  @ValidateIf((_, value) => value !== null) @IsInt() @Min(1) @Max(Number.MAX_SAFE_INTEGER)
  quotaBytesOverride!: number | null;

  @ValidateIf((_, value) => value !== null) @IsInt() @Min(1) @Max(3650)
  retentionDaysOverride!: number | null;

  @ValidateIf((_, value) => value !== null) @IsInt() @Min(92) @Max(maximumBackupBytes)
  maxArchiveBytesOverride!: number | null;

  @IsBoolean() cloudUploadsEnabled!: boolean;
}

@Controller('admin/backups')
export class AdminBackupController {
  constructor(private readonly database: PrismaService, private readonly config: ConfigService) {}

  @Get('overview')
  @RequirePermissions('backups.view')
  async overview() {
    const now = new Date();
    const [available, reserved, pending, expired, companies, restores] = await Promise.all([
      this.database.pmsCloudBackup.count({ where: { verifiedAt: { not: null }, deletedAt: null, expiresAt: { gt: now } } }),
      this.database.pmsCloudBackup.aggregate({ where: { purgedAt: null }, _sum: { sizeBytes: true } }),
      this.database.pmsBackupUpload.count({ where: { expiresAt: { gt: now }, backup: { verifiedAt: null, deletedAt: null } } }),
      this.database.pmsCloudBackup.count({ where: { expiresAt: { lte: now }, purgedAt: null } }),
      this.database.pmsBackupCompany.findMany({
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        take: 100,
        select: {
          id: true, name: true, quotaBytesOverride: true, retentionDaysOverride: true, maxArchiveBytesOverride: true,
          cloudUploadsEnabled: true, customer: { select: { name: true } },
          backups: { where: { verifiedAt: { not: null }, deletedAt: null, expiresAt: { gt: now } },
            orderBy: { verifiedAt: 'desc' }, take: 1, select: { verifiedAt: true } },
        },
      }),
      this.database.pmsBackupRestore.findMany({
        orderBy: [{ startedAt: 'desc' }, { id: 'desc' }], take: 25,
        select: { id: true, backupId: true, startedAt: true, finishedAt: true, succeeded: true,
          backup: { select: { company: { select: { name: true } } } } },
      }),
    ]);
    return {
      available, pending, expired, reservedBytes: (reserved._sum.sizeBytes ?? 0n).toString(),
      companies: companies.map(({ backups, ...company }) => ({
        ...company, quotaBytesOverride: company.quotaBytesOverride?.toString() ?? null,
        lastVerifiedAt: backups[0]?.verifiedAt ?? null,
      })),
      restores,
    };
  }

  @Put('companies/:companyId/policy')
  @RequirePermissions('backups.manage')
  async updatePolicy(
    @CurrentAdmin() admin: AuthAdmin,
    @Param('companyId', new ParseUUIDPipe({ version: '4' })) companyId: string,
    @Body() body: BackupPolicyBody,
  ) {
    return this.database.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM pms_backup_companies WHERE id=${companyId}::uuid FOR UPDATE`;
      if (!await tx.pmsBackupCompany.findUnique({ where: { id: companyId }, select: { id: true } }))
        throw new NotFoundException('Backup company not found.');
      const company = await tx.pmsBackupCompany.update({
        where: { id: companyId },
        data: {
          quotaBytesOverride: body.quotaBytesOverride === null ? null : BigInt(body.quotaBytesOverride),
          retentionDaysOverride: body.retentionDaysOverride,
          maxArchiveBytesOverride: body.maxArchiveBytesOverride,
          cloudUploadsEnabled: body.cloudUploadsEnabled,
        },
      });
      const policy = companyBackupPolicy(this.config, company);
      const view = { ...policy, quotaBytes: policy.quotaBytes.toString() };
      await tx.auditLog.create({ data: {
        adminId: admin.id, adminEmail: admin.email, action: 'pms.backup.policy.update',
        entity: AuditEntity.CUSTOMER, entityId: String(company.customerId), metadata: { companyId, policy: view },
      } });
      return view;
    });
  }

  @Post('companies')
  @RequirePermissions('backups.manage')
  async createCompany(@CurrentAdmin() admin: AuthAdmin, @Body() body: CreateBackupCompanyBody) {
    const name = body.name.trim();
    if (!name) throw new BadRequestException('Company name is required.');
    return this.database.$transaction(async (tx) => {
      const account = await tx.customer.findFirst({
        where: { id: body.customerId, status: 'ACTIVE', deletedAt: null }, select: { id: true },
      });
      if (!account) throw new NotFoundException('Customer account not found.');
      const company = await tx.pmsBackupCompany.create({ data: { name, customerId: account.id } });
      await tx.auditLog.create({ data: {
        adminId: admin.id, adminEmail: admin.email, action: 'pms.backup.company.create',
        entity: AuditEntity.CUSTOMER, entityId: String(account.id), metadata: { companyId: company.id },
      } });
      return { id: company.id, name };
    });
  }

  @Put('companies/:companyId/installations/:installationId')
  @RequirePermissions('backups.manage')
  async bind(
    @CurrentAdmin() admin: AuthAdmin,
    @Param('companyId', new ParseUUIDPipe({ version: '4' })) companyId: string,
    @Param('installationId', new ParseUUIDPipe({ version: '4' })) installationId: string,
  ) {
    return this.database.$transaction(async (tx) => {
      const company = await tx.pmsBackupCompany.findUnique({ where: { id: companyId } });
      const installation = await tx.pmsInstallation.findUnique({
        where: { installationId }, select: { license: { select: { customerId: true } } },
      });
      if (!company || !installation || installation.license.customerId !== company.customerId)
        throw new NotFoundException('Company or installation not found.');
      const binding = await tx.pmsBackupCompanyInstallation.upsert({
        where: { installationId }, create: { installationId, companyId }, update: {},
      });
      if (binding.companyId !== companyId) throw new ConflictException('Installation is already bound.');
      await tx.auditLog.create({ data: {
        adminId: admin.id, adminEmail: admin.email, action: 'pms.backup.installation.bind',
        entity: AuditEntity.CUSTOMER, entityId: String(company.customerId), metadata: { companyId, installationId },
      } });
      return { companyId, installationId };
    });
  }
}
