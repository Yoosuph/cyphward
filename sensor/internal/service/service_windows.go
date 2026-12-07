//go:build windows

package service

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"
)

const (
	windowsServiceName    = "CyphwardNetworkSensor"
	windowsServiceAccount = `NT AUTHORITY\LocalService`
	// Protected file DACL for sensor config & credentials: SYSTEM + Administrators Full, LocalService Read.
	windowsServiceFileSDDL = "D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FR;;;LS)"
)

type winHandler struct {
	runFn func(ctx context.Context) error
}

func (h *winHandler) Execute(_ []string, r <-chan svc.ChangeRequest, s chan<- svc.Status) (bool, uint32) {
	s <- svc.Status{State: svc.StartPending}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	done := make(chan error, 1)
	go func() {
		done <- h.runFn(ctx)
	}()

	s <- svc.Status{State: svc.Running, Accepts: svc.AcceptStop | svc.AcceptShutdown}

	for {
		select {
		case err := <-done:
			s <- svc.Status{State: svc.StopPending}
			if err != nil {
				return false, 1
			}
			return false, 0
		case req := <-r:
			switch req.Cmd {
			case svc.Interrogate:
				s <- req.CurrentStatus
			case svc.Stop, svc.Shutdown:
				s <- svc.Status{State: svc.StopPending}
				cancel()
				<-done
				return false, 0
			}
		}
	}
}

// MaybeRunAsService runs under the Windows Service Control Manager when launched as a Windows Service.
func MaybeRunAsService(runFn func(ctx context.Context) error) (bool, error) {
	isSvc, err := svc.IsWindowsService()
	if err != nil || !isSvc {
		return false, err
	}
	return true, svc.Run(windowsServiceName, &winHandler{runFn: runFn})
}

// CanInstallSystemService reports whether the current process has Administrator privileges.
func CanInstallSystemService() bool {
	return windows.GetCurrentProcessToken().IsElevated()
}

// DefaultSystemConfigPath returns the standard Administrator-managed Windows config path accessible to LocalService.
func DefaultSystemConfigPath() string {
	base := strings.TrimSpace(os.Getenv("ProgramData"))
	if base == "" {
		base = `C:\ProgramData`
	}
	return filepath.Join(base, "Cyphward", "Sensor", "sensor-config.yaml")
}

// PreflightInstall validates Windows Service prerequisites before consuming a one-time enrollment token.
func PreflightInstall(binaryPath, _ string, force bool) error {
	if _, err := validateWindowsServicePath("binary", binaryPath); err != nil {
		return err
	}
	m, err := mgr.Connect()
	if err != nil {
		return fmt.Errorf("connect Windows Service Manager (run as Administrator): %w", err)
	}
	defer m.Disconnect()
	if !force {
		if existing, err := m.OpenService(windowsServiceName); err == nil {
			_ = existing.Close()
			return fmt.Errorf("service %s already exists (pass --force to replace or uninstall first)", windowsServiceName)
		}
	}
	return nil
}

func validateWindowsServicePath(label, raw string) (string, error) {
	if strings.ContainsAny(raw, "\r\n\x00\"") {
		return "", fmt.Errorf("%s contains forbidden control/quote characters", label)
	}
	abs, err := filepath.Abs(raw)
	if err != nil {
		return "", fmt.Errorf("resolve %s: %w", label, err)
	}
	resolved, err := filepath.EvalSymlinks(abs)
	if err != nil {
		return "", fmt.Errorf("resolve symlinks for %s: %w", label, err)
	}
	if strings.ContainsAny(resolved, "\r\n\x00\"") {
		return "", fmt.Errorf("resolved %s contains forbidden characters", label)
	}
	return resolved, nil
}

func applyProtectedFileACL(path string) error {
	sd, err := windows.SecurityDescriptorFromString(windowsServiceFileSDDL)
	if err != nil {
		return fmt.Errorf("parse file SDDL: %w", err)
	}
	dacl, _, err := sd.DACL()
	if err != nil {
		return fmt.Errorf("extract file DACL: %w", err)
	}
	return windows.SetNamedSecurityInfo(
		path,
		windows.SE_FILE_OBJECT,
		windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION,
		nil,
		nil,
		dacl,
		nil,
	)
}

// addLocalServiceDirTraverseACE appends Read+Execute (traverse) for NT AUTHORITY\LocalService
// onto an existing directory DACL WITHOUT removing existing ACEs (safe even for shared directories).
func addLocalServiceDirTraverseACE(dir string) error {
	sd, err := windows.GetNamedSecurityInfo(dir, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		return fmt.Errorf("read existing DACL on %s: %w", dir, err)
	}
	existingDACL, _, err := sd.DACL()
	if err != nil {
		return fmt.Errorf("extract existing DACL on %s: %w", dir, err)
	}
	lsSID, err := windows.CreateWellKnownSid(windows.WinLocalServiceSid)
	if err != nil {
		return fmt.Errorf("create LocalService SID: %w", err)
	}
	entries := []windows.EXPLICIT_ACCESS{{
		AccessPermissions: windows.GENERIC_READ | windows.GENERIC_EXECUTE,
		AccessMode:        windows.GRANT_ACCESS,
		Inheritance:       windows.NO_INHERITANCE,
		Trustee: windows.TRUSTEE{
			TrusteeForm:  windows.TRUSTEE_IS_SID,
			TrusteeType:  windows.TRUSTEE_IS_WELL_KNOWN_GROUP,
			TrusteeValue: windows.TrusteeValueFromSID(lsSID),
		},
	}}
	newDACL, err := windows.ACLFromEntries(entries, existingDACL)
	if err != nil {
		return fmt.Errorf("merge LocalService ACE on %s: %w", dir, err)
	}
	return windows.SetNamedSecurityInfo(
		dir,
		windows.SE_FILE_OBJECT,
		windows.DACL_SECURITY_INFORMATION,
		nil,
		nil,
		newDACL,
		nil,
	)
}

// Install registers and starts CyphwardNetworkSensor under least-privilege NT AUTHORITY\LocalService.
func Install(binaryPath, configPath, credsPath, _ string) error {
	resBin, err := validateWindowsServicePath("binary", binaryPath)
	if err != nil {
		return err
	}
	resCfg, err := validateWindowsServicePath("config", configPath)
	if err != nil {
		return err
	}
	resCreds, err := validateWindowsServicePath("credentials", credsPath)
	if err != nil {
		return err
	}

	if err := addLocalServiceDirTraverseACE(filepath.Dir(resCfg)); err != nil {
		return fmt.Errorf("grant LocalService traverse on config dir: %w", err)
	}
	if filepath.Dir(resCreds) != filepath.Dir(resCfg) {
		if err := addLocalServiceDirTraverseACE(filepath.Dir(resCreds)); err != nil {
			return fmt.Errorf("grant LocalService traverse on credentials dir: %w", err)
		}
	}
	if err := applyProtectedFileACL(resCfg); err != nil {
		return fmt.Errorf("protect config ACL %s: %w", resCfg, err)
	}
	if err := applyProtectedFileACL(resCreds); err != nil {
		return fmt.Errorf("protect credentials ACL %s: %w", resCreds, err)
	}

	m, err := mgr.Connect()
	if err != nil {
		return fmt.Errorf("connect Windows Service Manager (run as Administrator): %w", err)
	}
	defer m.Disconnect()

	if existing, err := m.OpenService(windowsServiceName); err == nil {
		_ = existing.Close()
		return fmt.Errorf("service %s already exists (uninstall first)", windowsServiceName)
	}
	s, err := m.CreateService(
		windowsServiceName,
		resBin,
		mgr.Config{
			DisplayName:      "Cyphward Network Scanner Sensor",
			Description:      "Outbound-only Cyphward internal network and Active Directory exposure sensor.",
			StartType:        mgr.StartAutomatic,
			ServiceStartName: windowsServiceAccount,
		},
		"daemon",
		"--config",
		resCfg,
	)
	if err != nil {
		return fmt.Errorf("create Windows service: %w", err)
	}
	defer s.Close()

	if err := s.Start(); err != nil {
		return fmt.Errorf("start Windows service: %w", err)
	}
	fmt.Printf("Installed and started Windows service %s (account: %s)\n", windowsServiceName, windowsServiceAccount)
	return nil
}

// Uninstall stops (waiting until Stopped) and deletes the CyphwardNetworkSensor Windows service.
func Uninstall() error {
	m, err := mgr.Connect()
	if err != nil {
		return fmt.Errorf("connect Windows Service Manager (run as Administrator): %w", err)
	}
	defer m.Disconnect()

	s, err := m.OpenService(windowsServiceName)
	if err != nil {
		return fmt.Errorf("open service %s: %w", windowsServiceName, err)
	}
	defer s.Close()

	if status, err := s.Control(svc.Stop); err == nil && status.State != svc.Stopped {
		deadline := time.Now().Add(15 * time.Second)
		for time.Now().Before(deadline) {
			st, err := s.Query()
			if err != nil || st.State == svc.Stopped {
				break
			}
			time.Sleep(500 * time.Millisecond)
		}
	}
	if err := s.Delete(); err != nil {
		return fmt.Errorf("delete service %s: %w", windowsServiceName, err)
	}
	fmt.Printf("Removed Windows service %s\n", windowsServiceName)
	return nil
}
