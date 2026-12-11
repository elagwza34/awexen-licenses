import { BadRequestException, Body, ConflictException, Controller, Get, NotFoundException, Param, ParseUUIDPipe, Post, Put } from '@nestjs/common';
import { AuditEntity } from '@prisma/client';
import { IsInt, MaxLength, Min, MinLength } from 'class-validator';
import { CurrentAdmin, RequirePermissions, type AuthAdmin } from '../common/decorators';
import { PrismaService } from '../common/prisma/prisma.service';

class CreateBackupCompanyBody {
  @IsInt() @Min(1) customerId!: number;
  @MinLength(1) @MaxLength(180) name!: string;
}

@Controller('admin/backups')
export class AdminBackupController {
  constructor(private readonly database: PrismaService) {}

  @Get('overview')
  @RequirePermissions('backups.view')
  async overview() {
    const now = new Date();
    const [available, reserved, pending, expired, companies] = await Promise.all([
      this.database.pmsCloudBackup.count({ where: { verifiedAt: { not: null }, deletedAt: null, expiresAt: { gt: now } } }),
      this.database.pmsCloudBackup.aggregate({ where: { purgedAt: null }, _sum: { sizeBytes: true } }),
      this.database.pmsBackupUpload.count({ where: { expiresAt: { gt: now }, backup: { verifiedAt: null, deletedAt: null } } }),
      this.database.pmsCloudBackup.count({ where: { expiresAt: { lte: now }, purgedAt: null } }),
      this.database.pmsBackupCompany.findMany({
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        take: 100,
        select: {
          id: true, name: true, customer: { select: { name: true } },
          backups: { where: { verifiedAt: { not: null }, deletedAt: null, expiresAt: { gt: now } },
            orderBy: { verifiedAt: 'desc' }, take: 1, select: { verifiedAt: true } },
        },
      }),
    ]);
    return {
      available, pending, expired, reservedBytes: (reserved._sum.sizeBytes ?? 0n).toString(),
      companies: companies.map(({ backups, ...company }) => ({ ...company, lastVerifiedAt: backups[0]?.verifiedAt ?? null })),
    };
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
