import { parsePolicy, resolvePolicy } from './license-backup-policy';
import { IsObject, IsOptional, IsIn, IsDateString, IsNumberString, MaxLength as LimitLength, IsString } from 'class-validator';
import { ParseIntPipe, Query } from '@nestjs/common';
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

class ArchiveFilters {
  @IsOptional() @IsString() @LimitLength(100) customer?: string;
  @IsOptional() @IsString() @LimitLength(100) company?: string;
  @IsOptional() @IsNumberString({ no_symbols: true }) @LimitLength(9) license?: string;
  @IsOptional() @IsIn(['manual', 'automatic']) type?: string;
  @IsOptional() @IsIn(['pending', 'verified', 'expired', 'interrupted']) status?: string;
  @IsOptional() @IsDateString({ strict: true }) @LimitLength(10) from?: string;
  @IsOptional() @IsDateString({ strict: true }) @LimitLength(10) to?: string;
  @IsOptional() @IsNumberString({ no_symbols: true }) @LimitLength(6) page?: string;
}

class PolicyPatch { @IsObject() overrides!: Record<string, unknown>; }

@Controller('admin/backups')
export class AdminBackupController {
  constructor(private readonly database: PrismaService, private readonly config: ConfigService) {}

  @Get('plans/:id/policy')
  @RequirePermissions('backups.view')
  async planPolicy(@Param('id', ParseIntPipe) id: number) {
    const row = await this.database.plan.findUniqueOrThrow({ where: { id }, select: { backupPolicy: true } });
    return resolvePolicy(null, row.backupPolicy);
  }

  @Put('plans/:id/policy')
  @RequirePermissions('plans.update', 'backups.manage', 'backups.view')
  async savePlanPolicy(@CurrentAdmin() admin: AuthAdmin, @Param('id', ParseIntPipe) id: number,
    @Body() body: PolicyPatch) {
    const overrides = parsePolicy(body.overrides);
    await this.database.$transaction(async tx => {
      await tx.plan.update({ where: { id }, data: { backupPolicy: overrides } });
      await tx.auditLog.create({ data: { adminId: admin.id, adminEmail: admin.email,
        action: 'pms.backup.plan.policy', entity: AuditEntity.PLAN, entityId: String(id), metadata: { overrides } } });
    });
    return this.planPolicy(id);
  }

  @Get('licenses/:id/policy')
  @RequirePermissions('backups.view')
  async licensePolicy(@Param('id', ParseIntPipe) id: number) {
    const row = await this.database.license.findUniqueOrThrow({
      where: { id }, select: { backupPolicy: true, plan: { select: { backupPolicy: true } } },
    });
    const usage = await this.database.pmsCloudBackup.aggregate({
      where: { sourceLicenseId: id, purgedAt: null }, _sum: { sizeBytes: true }, _count: true,
    });
    const history = await this.database.pmsCloudBackup.findMany({
      where: { sourceLicenseId: id, purgedAt: null }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 25,
      select: { id: true, company: { select: { name: true } }, backupType: true, createdAt: true,
        sizeBytes: true, verifiedAt: true, expiresAt: true, deletedAt: true },
    });
    return { ...resolvePolicy(row.plan.backupPolicy, row.backupPolicy),
      history: history.map(b => ({ ...b, sizeBytes: String(b.sizeBytes) })),
      reservedBytes: String(usage._sum.sizeBytes ?? 0n), count: usage._count };
  }

  @Put('licenses/:id/policy')
  @RequirePermissions('backups.manage', 'backups.view')
  async saveLicensePolicy(@CurrentAdmin() admin: AuthAdmin, @Param('id', ParseIntPipe) id: number,
    @Body() body: PolicyPatch) {
    const overrides = parsePolicy(body.overrides);
    await this.database.$transaction(async tx => {
      await tx.license.update({ where: { id }, data: { backupPolicy: overrides } });
      await tx.auditLog.create({ data: { adminId: admin.id, adminEmail: admin.email,
        action: 'pms.backup.license.policy', entity: AuditEntity.LICENSE, entityId: String(id), metadata: { overrides } } });
    });
    return this.licensePolicy(id);
  }

  @Get('archives')
  @RequirePermissions('backups.view')
  async archives(@Query() filters: ArchiveFilters) {
    const now = new Date();
    const rows = await this.database.pmsCloudBackup.findMany({
      where: {
        deletedAt: null, purgedAt: null, backupType: filters.type,
        sourceLicenseId: filters.license ? Number(filters.license) : undefined,
        company: {
          name: filters.company ? { contains: filters.company, mode: 'insensitive' } : undefined,
          customer: filters.customer ? { name: { contains: filters.customer, mode: 'insensitive' } } : undefined,
        },
        createdAt: { gte: filters.from ? new Date(filters.from) : undefined,
          lt: filters.to ? new Date(Date.parse(filters.to) + 86400000) : undefined },
        ...(filters.status === 'verified' ? { verifiedAt: { not: null }, expiresAt: { gt: now } } :
          filters.status === 'expired' ? { expiresAt: { lte: now } } :
          filters.status === 'pending' ? { verifiedAt: null, upload: { expiresAt: { gt: now } }, expiresAt: { gt: now } } :
          filters.status === 'interrupted' ? { verifiedAt: null, upload: { expiresAt: { lte: now } }, expiresAt: { gt: now } } : {}),
      },
      select: { id: true, createdAt: true, expiresAt: true, sourceLicenseId: true, backupType: true,
        company: { select: { name: true, customer: { select: { name: true } } } },
        verifiedAt: true, sizeBytes: true, upload: { select: { expiresAt: true } } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: 25 * Number(filters.page ?? 0), take: 25,
    });
    return rows.map(({ upload, sizeBytes, ...b }) => ({ ...b, sizeBytes: String(sizeBytes),
      status: b.expiresAt <= now ? 'expired' : b.verifiedAt ? 'verified' :
        upload && upload.expiresAt <= now ? 'interrupted' : 'pending' }));
  }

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
    const allocations = await this.database.pmsCloudBackup.groupBy({
      by: ['companyId'], where: { purgedAt: null }, _sum: { sizeBytes: true },
    });
    const usage = new Map(allocations.map(a => [a.companyId, a._sum.sizeBytes ?? 0n]));
    const customers = await this.database.pmsBackupCompany.groupBy({
      by: ['customerId'], where: { backups: { some: { purgedAt: null } } },
    });
    return {
      customers: customers.length, available, pending, expired, reservedBytes: (reserved._sum.sizeBytes ?? 0n).toString(),
      companies: companies.map(({ backups, ...company }) => ({
        ...company, reservedBytes: String(usage.get(company.id) ?? 0n), quotaBytesOverride: company.quotaBytesOverride?.toString() ?? null,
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
