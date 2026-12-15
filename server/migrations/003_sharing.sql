-- M6: sharing. Invite by email, claimed when that person signs in with a verified email.

-- The email a member signed in with, when known (filled in when they claim an invite or list their
-- workspaces). Only for showing the owner who has access: authorization still uses user_id.
alter table workspace_members add column email text;

-- Pending invites. email is stored lower-case so the match at claim time is exact. Owners are not
-- invitable: there is exactly one way to become an owner (create the workspace).
create table workspace_invites (
    workspace_id uuid        not null references workspaces(id) on delete cascade,
    email        text        not null check (email = lower(email) and length(email) between 3 and 254),
    role         text        not null check (role in ('editor', 'viewer')),
    invited_by   uuid        not null,
    created_at   timestamptz not null default now(),
    primary key (workspace_id, email)
);

alter table workspace_invites enable row level security;
