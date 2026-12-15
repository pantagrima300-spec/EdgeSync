//go:build !windows

package main

import "time"

var clockBase = time.Now()

// clockNS returns a monotonic reading in nanoseconds (Go's monotonic clock is fine-grained off Windows).
func clockNS() int64 { return int64(time.Since(clockBase)) }
