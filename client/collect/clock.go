package collect

import (
	"time"

	"golang.org/x/sys/unix"
)

// clock is the machine's monotonic clock in seconds. It is not the process's own, so a time
// one worker leaves means the same to the next.
func clock() float64 {
	var t unix.Timespec
	if unix.ClockGettime(unix.CLOCK_MONOTONIC, &t) != nil {
		return 0
	}
	return float64(t.Sec) + float64(t.Nsec)/1e9
}

// Uptime is the same clock as a duration, for the idle loop.
func Uptime() time.Duration { return time.Duration(clock() * float64(time.Second)) }
