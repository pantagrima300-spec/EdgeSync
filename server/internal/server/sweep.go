package server

import (
	"context"
	"strings"
	"time"
)

func lower(s string) string { return strings.ToLower(s) }

// sweepOnce re-checks everyone who is connected against the database and closes the connections whose
// access is gone or changed. It exists for what the API-driven Revoke cannot see:
//   - a person admitted a moment before a removal committed, who joins the room just after the revoke ran;
//   - changes made outside the API (an operator editing workspace_members, a deleted workspace).
//
// Cost: one query per live room, not per connection. A failed lookup skips that room until the next sweep
// (the lookup failing must never close anybody's connection). It returns how many connections it closed.
func (s *Server) sweepOnce(ctx context.Context) int {
	rl, ok := s.cfg.Directory.(RoleLister)
	if !ok {
		return 0
	}
	closed := 0
	for _, ws := range s.hub.LiveRooms() {
		if ctx.Err() != nil {
			return closed
		}
		users := s.hub.Occupants(ctx, ws)
		if len(users) == 0 {
			continue
		}
		var ids []string // only UUIDs can be members; anything else cannot be asked about
		for _, u := range users {
			if uuidPattern.MatchString(lower(u)) {
				ids = append(ids, u)
			}
		}
		qctx, cancel := context.WithTimeout(ctx, 5*time.Second)
		roles, err := rl.Roles(qctx, ws, ids)
		cancel()
		if err != nil {
			s.log.Warn("access sweep could not read roles; room skipped", "workspace", ws, "err", err.Error())
			continue
		}
		for _, u := range users {
			closed += s.hub.Revoke(ctx, ws, u, roles[u]) // not in ids => "" => removed
		}
	}
	if closed > 0 {
		s.log.Info("access sweep closed connections", "closed", closed)
	}
	return closed
}

// sweepLoop runs sweepOnce every interval until ctx ends.
func (s *Server) sweepLoop(ctx context.Context, every time.Duration) {
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			s.sweepOnce(ctx)
		}
	}
}
