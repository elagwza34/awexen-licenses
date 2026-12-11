-- Companies are provisioned explicitly. Existing license or email fields do not
-- reliably identify a company, so this migration does not infer any bindings.
CREATE TABLE pms_backup_companies (
    id UUID PRIMARY KEY,
    customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE RESTRICT ON UPDATE CASCADE,
    name VARCHAR(180) NOT NULL,
    created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX pms_backup_companies_customer_id_idx ON pms_backup_companies(customer_id);

CREATE TABLE pms_backup_company_installations (
    installation_id UUID PRIMARY KEY REFERENCES pms_installations(installation_id) ON DELETE RESTRICT ON UPDATE CASCADE,
    company_id UUID NOT NULL REFERENCES pms_backup_companies(id) ON DELETE RESTRICT ON UPDATE CASCADE,
    created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX pms_backup_company_installations_company_id_idx ON pms_backup_company_installations(company_id);

ALTER TABLE pms_backup_company_installations ADD CONSTRAINT
    pms_backup_company_installations_installation_id_company_id_key UNIQUE (installation_id, company_id);

CREATE TABLE pms_cloud_backups (
    id UUID PRIMARY KEY,
    company_id UUID NOT NULL REFERENCES pms_backup_companies(id) ON DELETE RESTRICT ON UPDATE CASCADE,
    source_installation_id UUID NOT NULL,
    storage_key UUID NOT NULL UNIQUE,
    size_bytes BIGINT NOT NULL CHECK (size_bytes > 0),
    sha256 CHAR(64) NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    application_version VARCHAR(40) NOT NULL,
    schema_version VARCHAR(128) NOT NULL,
    created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    verified_at TIMESTAMP(3),
    expires_at TIMESTAMP(3) NOT NULL CHECK (expires_at > created_at),
    deleted_at TIMESTAMP(3),
    CONSTRAINT pms_cloud_backups_source_scope_fkey
        FOREIGN KEY (source_installation_id, company_id)
        REFERENCES pms_backup_company_installations(installation_id, company_id) ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX pms_cloud_backups_company_id_created_at_id_idx ON pms_cloud_backups(company_id, created_at, id);
CREATE INDEX pms_cloud_backups_expires_at_idx ON pms_cloud_backups(expires_at);
