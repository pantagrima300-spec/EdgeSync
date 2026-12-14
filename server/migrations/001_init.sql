-- EdgeSync initial schema (M1 draft, first applied by the M4a migration runner).
-- Deviations from the blueprint are marked [R] (recommended addition).

create table workspaces (
    id          uuid primary key default gen_random_uuid(),
    owner_id    uuid not null,                       -- Supabase auth.users.id
    title       text not null check (char_length(title) between 1 and 200),
    created_at  timestamptz not null default now()
);

-- [R] Membership: the blueprint only has owner_id, but shared workspaces need this.
create table workspace_members (
    workspace_id uuid not null references workspaces(id) on delete cascade,
    user_id      uuid not null,
    role         text not null check (role in ('owner', 'editor', 'viewer')),
    primary key (workspace_id, user_id)
);

-- Append-only log of raw Yjs updates.
create table doc_updates (
    id           bigserial primary key,
    workspace_id uuid not null references workspaces(id) on delete cascade,
    delta_blob   bytea not null check (octet_length(delta_blob) <= 1048576),
    created_at   timestamptz not null default now()   -- [R] for diagnostics/benchmarks
);
create index doc_updates_ws_id_idx on doc_updates (workspace_id, id);

-- Latest compacted state. One row per workspace.
create table doc_snapshots (
    workspace_id    uuid primary key references workspaces(id) on delete cascade,
    state_blob      bytea  not null,
    clock_version   bigint not null default 0,
    -- [R] Watermark: this snapshot already contains every doc_updates row with
    -- id <= last_update_id. Compaction deletes only rows at or below it, in the
    -- same transaction that writes the snapshot.
    last_update_id  bigint not null default 0
);

-- [R] Row-level security is for direct Supabase client access only. The Go relay
-- connects with a server role that bypasses RLS, so it must check membership itself.
alter table workspaces        enable row level security;
alter table workspace_members enable row level security;
alter table doc_updates       enable row level security;
alter table doc_snapshots     enable row level security;
