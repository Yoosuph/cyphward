package checks

import (
	"errors"
	"fmt"
	"net"
	"os"
	"syscall"
	"testing"
)

func TestIsConnectionRefusedMatchesWindowsErrnoWithoutMessageText(t *testing.T) {
	// A wrapped WSAECONNREFUSED as Windows returns it from dial, with message text that is neither
	// English "connection refused" nor "actively refused" (as on localized Windows).
	errno := syscall.Errno(10061)
	wrapped := &net.OpError{Op: "dial", Net: "tcp", Err: &os.SyscallError{Syscall: "connectex", Err: errno}}
	if !isConnectionRefused(fmt.Errorf("probe: %w", wrapped)) {
		t.Fatalf("errno 10061 must count as refused regardless of message text")
	}
	if !isConnectionRefused(fmt.Errorf("probe: %w", syscall.ECONNREFUSED)) {
		t.Fatalf("ECONNREFUSED must count as refused")
	}
	if isConnectionRefused(fmt.Errorf("probe: %w", syscall.Errno(10060))) { // WSAETIMEDOUT
		t.Fatalf("a timeout errno must not count as refused")
	}
	if isConnectionRefused(errors.New("i/o timeout")) || isConnectionRefused(nil) {
		t.Fatalf("timeouts and nil must not count as refused")
	}
}
