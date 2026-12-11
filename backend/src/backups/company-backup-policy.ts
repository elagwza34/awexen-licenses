import { ServiceUnavailableException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { PmsBackupCompany } from '@prisma/client';

export const maximumBackupBytes = 512 * 1024 * 1024;

export type CompanyBackupOverrides = Pick<PmsBackupCompany,
  'quotaBytesOverride' | 'retentionDaysOverride' | 'maxArchiveBytesOverride' | 'cloudUploadsEnabled'>;

export function companyBackupPolicy(config: ConfigService, company: CompanyBackupOverrides) {
  const defaultQuota = Number(config.get('BACKUP_COMPANY_QUOTA_BYTES', 5 * 1024 ** 3));
  const defaultRetention = Number(config.get('BACKUP_RETENTION_DAYS', 90));
  if (!Number.isSafeInteger(defaultQuota) || defaultQuota <= 0 ||
      !Number.isInteger(defaultRetention) || defaultRetention < 1 || defaultRetention > 3650)
    throw new ServiceUnavailableException('Default backup policy is unavailable.');

  return {
    quotaBytes: company.quotaBytesOverride ?? BigInt(defaultQuota),
    retentionDays: company.retentionDaysOverride ?? defaultRetention,
    maxArchiveBytes: Math.min(company.maxArchiveBytesOverride ?? maximumBackupBytes, maximumBackupBytes),
    cloudUploadsEnabled: company.cloudUploadsEnabled,
  };
}
