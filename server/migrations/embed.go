// Package migrations embeds the SQL migration files so the relay binary carries its own schema.
package migrations

import "embed"

// FS holds every NNN_name.sql file, applied in filename order by storage.Migrate.
//
//go:embed *.sql
var FS embed.FS
