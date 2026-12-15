package storage

import (
	"context"
	"errors"
	"fmt"
	"net/mail"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

// Errors a caller can tell apart (the server maps them to HTTP statuses).
var (
	ErrInvalidEmail  = errors.New("storage: not a valid email address")
	ErrInvalidRole   = errors.New("storage: role must be editor or viewer")
	ErrInviteLimit   = errors.New("storage: too many pending invites")
	ErrAlreadyMember = errors.New("storage: that person is already a member")
	ErrNoMember      = errors.New("storage: no such member")
	ErrNoInvite      = errors.New("storage: no such invite")
	ErrOwnerFixed    = errors.New("storage: the owner's role cannot be changed or removed")
)

// MaxInvites bounds pending invites per workspace, so one owner cannot grow the table without limit.
const MaxInvites = 100

// Member is one person with access to a workspace. Email is "" when not yet known.
type Member struct {
	UserID string
	Email  string
	Role   string
}

// Invite is a pending invitation.
type Invite struct {
	Email     string
	Role      string
	CreatedAt time.Time
}

// NormalizeEmail lower-cases and validates an address. Display names ("A <a@b.c>") are refused:
// the stored value must equal what a token's email claim will contain.
func NormalizeEmail(s string) (string, error) {
	s = strings.ToLower(strings.TrimSpace(s))
	if len(s) < 3 || len(s) > 254 {
		return "", ErrInvalidEmail
	}
	a, err := mail.ParseAddress(s)
	if err != nil || a.Address != s || a.Name != "" {
		return "", ErrInvalidEmail
	}
	return s, nil
}

func validInviteRole(r string) bool { return r == RoleEditor || r == RoleViewer }

// ListMembers returns everyone with access, owners first.
func (s *Store) ListMembers(ctx context.Context, workspaceID string) ([]Member, error) {
	rows, err := s.pool.Query(ctx, `
		select user_id::text, coalesce(email, ''), role
		  from workspace_members where workspace_id = $1::uuid
		 order by (role = 'owner') desc, coalesce(email, ''), user_id`, workspaceID)
	if err != nil {
		return nil, fmt.Errorf("storage: list members: %w", err)
	}
	defer rows.Close()
	var out []Member
	for rows.Next() {
		var m Member
		if err := rows.Scan(&m.UserID, &m.Email, &m.Role); err != nil {
			return nil, fmt.Errorf("storage: scan member: %w", err)
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

// ListInvites returns the pending invites, oldest first.
func (s *Store) ListInvites(ctx context.Context, workspaceID string) ([]Invite, error) {
	rows, err := s.pool.Query(ctx, `
		select email, role, created_at from workspace_invites
		 where workspace_id = $1::uuid order by created_at, email`, workspaceID)
	if err != nil {
		return nil, fmt.Errorf("storage: list invites: %w", err)
	}
	defer rows.Close()
	var out []Invite
	for rows.Next() {
		var i Invite
		if err := rows.Scan(&i.Email, &i.Role, &i.CreatedAt); err != nil {
			return nil, fmt.Errorf("storage: scan invite: %w", err)
		}
		out = append(out, i)
	}
	return out, rows.Err()
}

// CreateInvite records (or updates the role of) a pending invite. Inviting someone who is already a
// member is refused, so an invite can never be used to change an existing member's role.
func (s *Store) CreateInvite(ctx context.Context, workspaceID, email, role, invitedBy string) (Invite, error) {
	email, err := NormalizeEmail(email)
	if err != nil {
		return Invite{}, err
	}
	if !validInviteRole(role) {
		return Invite{}, ErrInvalidRole
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Invite{}, fmt.Errorf("storage: begin invite: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	// Serialize concurrent invites for one workspace so the limit below is exact.
	if _, err := tx.Exec(ctx, `select pg_advisory_xact_lock(hashtext($1))`, "invite:"+workspaceID); err != nil {
		return Invite{}, fmt.Errorf("storage: invite lock: %w", err)
	}
	var member bool
	if err := tx.QueryRow(ctx,
		`select exists (select 1 from workspace_members where workspace_id = $1::uuid and email = $2)`,
		workspaceID, email).Scan(&member); err != nil {
		return Invite{}, fmt.Errorf("storage: check member: %w", err)
	}
	if member {
		return Invite{}, ErrAlreadyMember
	}
	var n int
	var existing bool
	if err := tx.QueryRow(ctx, `
		select count(*), coalesce(bool_or(email = $2), false)
		  from workspace_invites where workspace_id = $1::uuid`, workspaceID, email).Scan(&n, &existing); err != nil {
		return Invite{}, fmt.Errorf("storage: count invites: %w", err)
	}
	if !existing && n >= MaxInvites {
		return Invite{}, ErrInviteLimit
	}
	var inv Invite
	if err := tx.QueryRow(ctx, `
		insert into workspace_invites (workspace_id, email, role, invited_by)
		values ($1::uuid, $2, $3, $4::uuid)
		on conflict (workspace_id, email) do update set role = excluded.role, invited_by = excluded.invited_by
		returning email, role, created_at`, workspaceID, email, role, invitedBy).Scan(&inv.Email, &inv.Role, &inv.CreatedAt); err != nil {
		if isCode(err, "23503") { // workspace vanished
			return Invite{}, ErrNoWorkspace
		}
		return Invite{}, fmt.Errorf("storage: create invite: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return Invite{}, fmt.Errorf("storage: commit invite: %w", err)
	}
	return inv, nil
}

// DeleteInvite withdraws a pending invite.
func (s *Store) DeleteInvite(ctx context.Context, workspaceID, email string) error {
	email, err := NormalizeEmail(email)
	if err != nil {
		return ErrNoInvite
	}
	tag, err := s.pool.Exec(ctx,
		`delete from workspace_invites where workspace_id = $1::uuid and email = $2`, workspaceID, email)
	if err != nil {
		return fmt.Errorf("storage: delete invite: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return ErrNoInvite
	}
	return nil
}

// SetMemberRole changes an editor/viewer. The owner's row is never touched.
func (s *Store) SetMemberRole(ctx context.Context, workspaceID, userID, role string) error {
	if !validInviteRole(role) {
		return ErrInvalidRole
	}
	return s.changeMember(ctx, workspaceID, userID,
		`update workspace_members set role = $3 where workspace_id = $1::uuid and user_id = $2::uuid and role <> 'owner'`, role)
}

// RemoveMember removes an editor/viewer. The owner cannot be removed.
func (s *Store) RemoveMember(ctx context.Context, workspaceID, userID string) error {
	return s.changeMember(ctx, workspaceID, userID,
		`delete from workspace_members where workspace_id = $1::uuid and user_id = $2::uuid and role <> 'owner'`)
}

func (s *Store) changeMember(ctx context.Context, workspaceID, userID, stmt string, extra ...any) error {
	tag, err := s.pool.Exec(ctx, stmt, append([]any{workspaceID, userID}, extra...)...)
	if err != nil {
		if isCode(err, "22P02") {
			return ErrNoMember
		}
		return fmt.Errorf("storage: change member: %w", err)
	}
	if tag.RowsAffected() == 1 {
		return nil
	}
	// Nothing changed: either there is no such member, or it is the owner.
	var role string
	err = s.pool.QueryRow(ctx,
		`select role from workspace_members where workspace_id = $1::uuid and user_id = $2::uuid`, workspaceID, userID).Scan(&role)
	switch {
	case errors.Is(err, pgx.ErrNoRows), isCode(err, "22P02"):
		return ErrNoMember
	case err != nil:
		return fmt.Errorf("storage: look up member: %w", err)
	}
	return ErrOwnerFixed
}

// ClaimInvites turns every pending invite for email into a membership for userID, and records the
// email on the user's existing memberships. The CALLER must only pass an email the identity provider
// has verified: whoever holds the address gets the access. It is a no-op for an empty email.
func (s *Store) ClaimInvites(ctx context.Context, userID, email string) error {
	email, err := NormalizeEmail(email)
	if err != nil {
		return nil // an unusable address claims nothing
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("storage: begin claim: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := tx.Exec(ctx, `
		with claimed as (
		    delete from workspace_invites where email = $2 returning workspace_id, role)
		insert into workspace_members (workspace_id, user_id, role, email)
		select workspace_id, $1::uuid, role, $2 from claimed
		on conflict (workspace_id, user_id) do nothing`, userID, email); err != nil {
		if isCode(err, "22P02") {
			return nil // not a UUID user id
		}
		return fmt.Errorf("storage: claim invites: %w", err)
	}
	if _, err := tx.Exec(ctx,
		`update workspace_members set email = $2 where user_id = $1::uuid and email is distinct from $2`, userID, email); err != nil {
		return fmt.Errorf("storage: record member email: %w", err)
	}
	return tx.Commit(ctx)
}
