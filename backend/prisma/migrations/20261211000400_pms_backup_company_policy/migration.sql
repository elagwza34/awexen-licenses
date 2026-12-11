ALTER TABLE pms_backup_companies
  ADD COLUMN quota_bytes_override BIGINT CHECK (quota_bytes_override > 0),
  ADD COLUMN retention_days_override INTEGER CHECK (retention_days_override BETWEEN 1 AND 3650),
  ADD COLUMN max_archive_bytes_override INTEGER CHECK (max_archive_bytes_override BETWEEN 92 AND 536870912),
  ADD COLUMN cloud_uploads_enabled BOOLEAN NOT NULL DEFAULT TRUE;
