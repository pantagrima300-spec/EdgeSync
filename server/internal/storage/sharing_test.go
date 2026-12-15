package storage_test

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"

	"edgesync/server/internal/storage"
)

func TestNormalizeEmail(t *testing.T) {
	good := map[string]string{"  Ann@Example.COM ": "ann@example.com", "a.b+c@x.io": "a.b+c@x.io"}
	for in, want := range good {
		if got, err := storage.NormalizeEmail(in); err != nil || got != want {
			t.Errorf("%q -> %q, %v; want %q", in, got, err, want)
		}
	}
	for _, in := range []string{"", "a", "no-at-sign", "Ann <ann@example.com>", "a@b@c", "two words@x.io", strings.Repeat("a", 250) + "@x.io"} {
		if _, err := storage.NormalizeEmail(in); !errors.Is(err, storage.ErrInvalidEmail) {
			t.Errorf("%q accepted (err %v)", in, err)
		}
	}
}

func roleOf(t *testing.T, st *storage.Store, ws, user string) string {
	t.Helper()
	r, err := st.Role(context.Background(), ws, user)
	if err != nil {
		t.Fatal(err)
	}
	return r
}

func TestAnInviteIsClaimedOnceByTheMatchingEmailAndGrantsExactlyTheInvitedRole(t *testing.T) {
	st := testStore(t)
	ctx := context.Background()
	owner, guest, other := newUser(t), newUser(t), newUser(t)
	ws, _ := st.CreateWorkspace(ctx, owner, "shared")
	email := fmt.Sprintf("guest-%s@example.test", guest[:8])

	inv, err := st.CreateInvite(ctx, ws, strings.ToUpper(email), "viewer", owner)
	if err != nil || inv.Email != email || inv.Role != "viewer" {
		t.Fatalf("invite = %+v, %v", inv, err)
	}
	// Before claiming, nobody has access.
	if r := roleOf(t, st, ws, guest); r != "" {
		t.Fatalf("role before claim = %q", r)
	}
	// A different user's email claims nothing.
	if err := st.ClaimInvites(ctx, other, "someone-else@example.test"); err != nil {
		t.Fatal(err)
	}
	if r := roleOf(t, st, ws, other); r != "" {
		t.Fatalf("a non-matching email got role %q", r)
	}
	// The matching email claims it, whatever the case.
	if err := st.ClaimInvites(ctx, guest, strings.ToUpper(email)); err != nil {
		t.Fatal(err)
	}
	if r := roleOf(t, st, ws, guest); r != "viewer" {
		t.Fatalf("role after claim = %q, want viewer", r)
	}
	if left, _ := st.ListInvites(ctx, ws); len(left) != 0 {
		t.Fatalf("invite not consumed: %+v", left)
	}
	// A second user with the same email gets nothing: the invite is gone.
	if err := st.ClaimInvites(ctx, other, email); err != nil {
		t.Fatal(err)
	}
	if r := roleOf(t, st, ws, other); r != "" {
		t.Fatalf("a consumed invite was claimed twice: %q", r)
	}
	// The member list shows the email that was recorded.
	ms, _ := st.ListMembers(ctx, ws)
	if len(ms) != 2 || ms[0].Role != "owner" || ms[1].Email != email {
		t.Fatalf("members = %+v", ms)
	}
}

func TestClaimingNeverDowngradesOrDuplicatesAnExistingMember(t *testing.T) {
	st := testStore(t)
	ctx := context.Background()
	owner, ed := newUser(t), newUser(t)
	ws, _ := st.CreateWorkspace(ctx, owner, "w")
	addMember(t, ws, ed, "editor")
	email := fmt.Sprintf("ed-%s@example.test", ed[:8])
	// Insert an invite directly, as a stale one could exist from before the user joined.
	if _, err := rawPool(t).Exec(ctx, `insert into workspace_invites (workspace_id, email, role, invited_by) values ($1::uuid,$2,'viewer',$3::uuid)`, ws, email, owner); err != nil {
		t.Fatal(err)
	}
	if err := st.ClaimInvites(ctx, ed, email); err != nil {
		t.Fatal(err)
	}
	if r := roleOf(t, st, ws, ed); r != "editor" {
		t.Fatalf("existing editor became %q", r)
	}
	// An invite cannot grant ownership even if a row says so: the table forbids it.
	if _, err := rawPool(t).Exec(ctx, `insert into workspace_invites (workspace_id, email, role, invited_by) values ($1::uuid,'x@example.test','owner',$2::uuid)`, ws, owner); err == nil {
		t.Fatal("the schema accepted an owner invite")
	}
}

func TestInviteValidationLimitAndDuplicates(t *testing.T) {
	st := testStore(t)
	ctx := context.Background()
	owner, m := newUser(t), newUser(t)
	ws, _ := st.CreateWorkspace(ctx, owner, "w")
	if _, err := st.CreateInvite(ctx, ws, "bad", "viewer", owner); !errors.Is(err, storage.ErrInvalidEmail) {
		t.Errorf("bad email: %v", err)
	}
	for _, role := range []string{"owner", "admin", ""} {
		if _, err := st.CreateInvite(ctx, ws, "a@example.test", role, owner); !errors.Is(err, storage.ErrInvalidRole) {
			t.Errorf("role %q: %v", role, err)
		}
	}
	// Re-inviting updates the role instead of adding a second row.
	_, _ = st.CreateInvite(ctx, ws, "a@example.test", "viewer", owner)
	if _, err := st.CreateInvite(ctx, ws, "A@example.test", "editor", owner); err != nil {
		t.Fatal(err)
	}
	if l, _ := st.ListInvites(ctx, ws); len(l) != 1 || l[0].Role != "editor" {
		t.Fatalf("invites = %+v", l)
	}
	// Inviting someone who is already a member is refused.
	addMember(t, ws, m, "viewer")
	if err := st.ClaimInvites(ctx, m, "member@example.test"); err != nil { // records m's email
		t.Fatal(err)
	}
	if _, err := st.CreateInvite(ctx, ws, "member@example.test", "editor", owner); !errors.Is(err, storage.ErrAlreadyMember) {
		t.Errorf("inviting a member: %v", err)
	}
	// The limit counts pending invites exactly; updating an existing one at the limit still works.
	for i := 1; i < storage.MaxInvites; i++ {
		if _, err := st.CreateInvite(ctx, ws, fmt.Sprintf("u%d@example.test", i), "viewer", owner); err != nil {
			t.Fatalf("invite %d: %v", i, err)
		}
	}
	if _, err := st.CreateInvite(ctx, ws, "one-too-many@example.test", "viewer", owner); !errors.Is(err, storage.ErrInviteLimit) {
		t.Errorf("over the limit: %v", err)
	}
	if _, err := st.CreateInvite(ctx, ws, "a@example.test", "viewer", owner); err != nil {
		t.Errorf("updating an invite at the limit failed: %v", err)
	}
	if err := st.DeleteInvite(ctx, ws, "A@EXAMPLE.test"); err != nil {
		t.Errorf("delete: %v", err)
	}
	if err := st.DeleteInvite(ctx, ws, "a@example.test"); !errors.Is(err, storage.ErrNoInvite) {
		t.Errorf("delete twice: %v", err)
	}
}

func TestChangingAndRemovingMembersNeverTouchesTheOwner(t *testing.T) {
	st := testStore(t)
	ctx := context.Background()
	owner, ed := newUser(t), newUser(t)
	ws, _ := st.CreateWorkspace(ctx, owner, "w")
	other, _ := st.CreateWorkspace(ctx, newUser(t), "other")
	addMember(t, ws, ed, "editor")

	if err := st.SetMemberRole(ctx, ws, ed, "viewer"); err != nil || roleOf(t, st, ws, ed) != "viewer" {
		t.Fatalf("demote: %v / %q", err, roleOf(t, st, ws, ed))
	}
	if err := st.SetMemberRole(ctx, ws, ed, "owner"); !errors.Is(err, storage.ErrInvalidRole) {
		t.Errorf("promote to owner: %v", err)
	}
	if err := st.SetMemberRole(ctx, ws, owner, "viewer"); !errors.Is(err, storage.ErrOwnerFixed) {
		t.Errorf("demote the owner: %v", err)
	}
	if err := st.RemoveMember(ctx, ws, owner); !errors.Is(err, storage.ErrOwnerFixed) {
		t.Errorf("remove the owner: %v", err)
	}
	if roleOf(t, st, ws, owner) != "owner" {
		t.Fatal("the owner lost the role")
	}
	// Members of ANOTHER workspace are not reachable through this one.
	if err := st.RemoveMember(ctx, other, ed); !errors.Is(err, storage.ErrNoMember) {
		t.Errorf("remove across workspaces: %v", err)
	}
	for _, bad := range []string{"nope", newUser(t)} {
		if err := st.RemoveMember(ctx, ws, bad); !errors.Is(err, storage.ErrNoMember) {
			t.Errorf("remove %q: %v", bad, err)
		}
	}
	if err := st.RemoveMember(ctx, ws, ed); err != nil || roleOf(t, st, ws, ed) != "" {
		t.Fatalf("remove: %v / %q", err, roleOf(t, st, ws, ed))
	}
}

func TestDeletingAWorkspaceDeletesItsInvites(t *testing.T) {
	st := testStore(t)
	ctx := context.Background()
	owner := newUser(t)
	ws, _ := st.CreateWorkspace(ctx, owner, "gone")
	_, _ = st.CreateInvite(ctx, ws, "z@example.test", "viewer", owner)
	if _, err := rawPool(t).Exec(ctx, `delete from workspaces where id = $1::uuid`, ws); err != nil {
		t.Fatal(err)
	}
	var n int
	_ = rawPool(t).QueryRow(ctx, `select count(*) from workspace_invites where workspace_id = $1::uuid`, ws).Scan(&n)
	if n != 0 {
		t.Fatalf("%d orphan invites", n)
	}
}

func TestRolesAnswersForManyUsersInOneCallWithTheSameRulesAsRole(t *testing.T) {
	st := testStore(t)
	ctx := context.Background()
	owner, ed, vw, stranger, hand := newUser(t), newUser(t), newUser(t), newUser(t), newUser(t)
	ws, _ := st.CreateWorkspace(ctx, owner, "roles")
	addMember(t, ws, ed, "editor")
	addMember(t, ws, vw, "viewer")
	// A workspace seeded by hand: its owner has no membership row but is still the owner.
	var seeded string
	if err := rawPool(t).QueryRow(ctx, `insert into workspaces (owner_id, title) values ($1::uuid, 'seeded') returning id::text`, hand).Scan(&seeded); err != nil {
		t.Fatal(err)
	}

	got, err := st.Roles(ctx, ws, []string{owner, ed, vw, stranger, strings.ToUpper(ed)})
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]string{owner: "owner", ed: "editor", vw: "viewer", stranger: "", strings.ToUpper(ed): "editor"}
	for u, r := range want {
		if got[u] != r {
			t.Errorf("role of %s = %q, want %q", u, got[u], r)
		}
	}
	if h, _ := st.Roles(ctx, seeded, []string{hand}); h[hand] != "owner" {
		t.Errorf("owner without a membership row: %q, want owner", h[hand])
	}
	// Deleted workspace: everyone maps to "" (their connections must close), and an empty list is fine.
	if _, err := rawPool(t).Exec(ctx, `delete from workspaces where id = $1::uuid`, ws); err != nil {
		t.Fatal(err)
	}
	if g, err := st.Roles(ctx, ws, []string{owner, ed}); err != nil || g[owner] != "" || g[ed] != "" {
		t.Errorf("deleted workspace: %v, %v", g, err)
	}
	if g, err := st.Roles(ctx, seeded, nil); err != nil || len(g) != 0 {
		t.Errorf("empty list: %v, %v", g, err)
	}
	// A non-UUID is an error (the caller filters), never a silent "no access".
	if _, err := st.Roles(ctx, seeded, []string{"nope"}); err == nil {
		t.Error("a non-UUID user id was accepted")
	}
}
