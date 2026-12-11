-- The live installation ID rotates on replacement. Keep backup provenance
-- and historical bindings immutable, and require a live match for uploads.
ALTER TABLE pms_backup_company_installations
    DROP CONSTRAINT pms_backup_company_installations_installation_id_fkey;

CREATE TABLE pms_backup_uploads (
    id UUID PRIMARY KEY,
    backup_id UUID NOT NULL UNIQUE REFERENCES pms_cloud_backups(id) ON DELETE RESTRICT ON UPDATE CASCADE,
    expires_at TIMESTAMP(3) NOT NULL,
    parts_purged_at TIMESTAMP(3)
);
CREATE INDEX pms_backup_uploads_expires_at_idx ON pms_backup_uploads(expires_at);

ALTER TABLE pms_cloud_backups ADD COLUMN purged_at TIMESTAMP(3);

INSERT INTO permissions (key, resource, description) VALUES
    ('backups.view', 'backups', 'View operational backup metadata'),
    ('backups.manage', 'backups', 'Provision backup companies and installation bindings')
ON CONFLICT (key) DO NOTHING;
