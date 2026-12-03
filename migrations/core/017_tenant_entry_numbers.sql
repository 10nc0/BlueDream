-- Tenant-local entry numbers ("Entry #N"). Each tenant counts its own entries,
-- so visible labels never expose global queue IDs or internal references.
CREATE TABLE IF NOT EXISTS core.tenant_entry_counters (
    tenant_schema TEXT PRIMARY KEY,
    last_number BIGINT NOT NULL CHECK (last_number > 0)
);
