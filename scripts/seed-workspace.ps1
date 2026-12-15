<#
.SYNOPSIS  Creates a workspace row in the throwaway test database and prints its UUID.
           For a relay WITHOUT authentication (local mode). With authentication on, create workspaces through
           POST /api/workspaces: a hand-seeded workspace has a random owner and nobody could join it.
.EXAMPLE   $env:VITE_WORKSPACE_ID = .\scripts\seed-workspace.ps1
#>
$env:MSYS_NO_PATHCONV = '1'
$sql = "insert into workspaces (owner_id, title) values (gen_random_uuid(), 'dev workspace') returning id"
$id = podman exec edgesync-test-pg psql -U postgres -d edgesync_test -tA -c $sql 2>$null | Select-Object -First 1
if (-not $id) { throw 'Could not create a workspace: is the database running and migrated? (start the relay once with -migrate)' }
$id.Trim()
