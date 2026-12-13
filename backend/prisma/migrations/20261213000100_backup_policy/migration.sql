ALTER TABLE plans ADD COLUMN backup_policy JSONB;
ALTER TABLE licenses ADD COLUMN backup_policy JSONB;
ALTER TABLE pms_cloud_backups ADD COLUMN source_license_id INTEGER, ADD COLUMN backup_type VARCHAR(12);
CREATE INDEX backup_license_usage ON pms_cloud_backups (source_license_id, purged_at);
