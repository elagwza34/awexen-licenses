CREATE TABLE pms_backup_company_keys (
    id UUID PRIMARY KEY,
    company_id UUID NOT NULL REFERENCES pms_backup_companies(id) ON DELETE RESTRICT ON UPDATE CASCADE,
    wrap_version VARCHAR(40) NOT NULL,
    wrapped_key BYTEA NOT NULL,
    created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    retired_at TIMESTAMP(3)
);
CREATE INDEX pms_backup_company_keys_company_id_idx ON pms_backup_company_keys(company_id);
CREATE UNIQUE INDEX pms_backup_company_keys_one_current
    ON pms_backup_company_keys(company_id) WHERE retired_at IS NULL;
ALTER TABLE pms_cloud_backups ADD COLUMN recovery_key_id UUID;
INSERT INTO permissions(key, resource, description)
VALUES ('backups.keys.rotate', 'backups', 'Rotate backup keys without retrieving their contents')
ON CONFLICT (key) DO NOTHING;

CREATE TABLE pms_backup_restores (
    id UUID PRIMARY KEY,
    backup_id UUID NOT NULL REFERENCES pms_cloud_backups(id) ON DELETE RESTRICT ON UPDATE CASCADE,
    installation_id UUID NOT NULL,
    started_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    expires_at TIMESTAMP(3) NOT NULL,
    finished_at TIMESTAMP(3),
    succeeded BOOLEAN
);
CREATE INDEX pms_backup_restores_backup_id_expires_at_idx ON pms_backup_restores(backup_id, expires_at);
