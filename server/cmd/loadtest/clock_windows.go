package main

import (
	"syscall"
	"unsafe"
)

// Go's monotonic clock on Windows advances in coarse steps (roughly 0.5-1 ms), which made a first calibration
// run report p50 = 0.00 ms for a WebSocket round trip: most samples fell inside one clock tick. Latency here
// is measured in tens of microseconds, so use QueryPerformanceCounter (sub-microsecond) instead.
var (
	kernel32 = syscall.NewLazyDLL("kernel32.dll")
	procQPC  = kernel32.NewProc("QueryPerformanceCounter")
	procQPF  = kernel32.NewProc("QueryPerformanceFrequency")
	qpcFreq  = qpcFrequency()
)

func qpcFrequency() int64 {
	var f int64
	procQPF.Call(uintptr(unsafe.Pointer(&f)))
	if f <= 0 {
		panic("loadtest: QueryPerformanceFrequency failed")
	}
	return f
}

// clockNS returns a monotonic reading in nanoseconds with QPC resolution.
func clockNS() int64 {
	var c int64
	procQPC.Call(uintptr(unsafe.Pointer(&c)))
	return (c/qpcFreq)*1_000_000_000 + (c%qpcFreq)*1_000_000_000/qpcFreq
}
