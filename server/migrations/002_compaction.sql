-- M4a: what compaction needs on top of the initial schema.

-- The snapshot's Yjs state vector, uploaded by the compacting client together with the state.
-- On join the relay will send it in its SyncStep1 so a reconnecting client pushes only the edits
-- made since the snapshot, not its whole document (M4c). '\x00' is the encoded EMPTY state
-- vector, i.e. "I have nothing": the safe default for rows written before this column existed.
alter table doc_snapshots
    add column state_vector bytea       not null default '\x00',
    add column updated_at   timestamptz not null default now(),
    add constraint doc_snapshots_state_not_empty check (octet_length(state_blob) > 0);

-- Soft delete: compaction marks rows instead of deleting them, so a bad snapshot from a buggy
-- or malicious client can be recovered from for a retention window. A purge job (or operator)
-- removes marked rows later. Readers never look at this column: they use the watermark
-- (rows with id > doc_snapshots.last_update_id), which is the invariant in ARCHITECTURE.md.
alter table doc_updates
    add column compacted_at timestamptz,
    add constraint doc_updates_not_empty check (octet_length(delta_blob) > 0);

-- Purge scans only marked rows.
create index doc_updates_compacted_idx on doc_updates (compacted_at) where compacted_at is not null;
