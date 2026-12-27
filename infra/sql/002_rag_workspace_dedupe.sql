-- Migration for databases created before RAG workspace scoping.
-- New databases can rely on infra/sql/001_init.sql alone.
-- Apply with: psql "$DATABASE_URL" -f infra/sql/002_rag_workspace_dedupe.sql

BEGIN;

ALTER TABLE sop_documents
    DROP CONSTRAINT IF EXISTS sop_documents_checksum_sha256_key;

ALTER TABLE sop_documents
    DROP CONSTRAINT IF EXISTS sop_documents_workspace_checksum_key;

ALTER TABLE sop_documents
    DROP CONSTRAINT IF EXISTS sop_documents_workspace_id_fkey;

UPDATE sop_documents
SET workspace_id = (
    SELECT id FROM workspaces ORDER BY created_at ASC, id ASC LIMIT 1
)
WHERE workspace_id IS NULL;

DELETE FROM sop_documents
WHERE workspace_id IS NULL
  AND NOT EXISTS (SELECT 1 FROM workspaces);

ALTER TABLE sop_documents
    ALTER COLUMN workspace_id SET NOT NULL;

ALTER TABLE sop_documents
    ADD CONSTRAINT sop_documents_workspace_id_fkey
    FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE;

ALTER TABLE sop_documents
    ADD CONSTRAINT sop_documents_workspace_checksum_key
    UNIQUE (workspace_id, checksum_sha256);

COMMIT;
