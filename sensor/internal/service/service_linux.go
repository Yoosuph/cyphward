//go:build linux

package service

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
)

const (
	systemdUnitPath    = "/etc/systemd/system/cyphward-sensor.service"
	defaultServiceUser = "cyphward-sensor"
)

var validUserRe = regexp.MustCompile(`^[a-z_][a-z0-9_-]{0,31}$`)

// MaybeRunAsService returns (false, nil) on Linux since systemd runs the process directly.
func MaybeRunAsService(_ func(ctx context.Context) error) (bool, error) {
	return false, nil
}

func validateAndEscapeSystemdPath(label, raw string) (string, string, error) {
	if strings.ContainsAny(raw, "\r\n\x00\"\\") {
		return "", "", fmt.Errorf("%s contains forbidden control/quote/backslash characters", label)
	}
	abs, err := filepath.Abs(raw)
	if err != nil {
		return "", "", fmt.Errorf("resolve %s: %w", label, err)
	}
	resolved, err := filepath.EvalSymlinks(abs)
	if err != nil {
		return "", "", fmt.Errorf("resolve symlinks for %s: %w", label, err)
	}
	if strings.ContainsAny(resolved, "\r\n\x00\"\\") {
		return "", "", fmt.Errorf("resolved %s contains forbidden characters", label)
	}
	escaped := strings.ReplaceAll(resolved, "%", "%%")
	return resolved, escaped, nil
}

func ensureRootOwnedNonWritableBinary(path string) error {
	info, err := os.Stat(path)
	if err != nil {
		return err
	}
	if info.Mode().Perm()&0o022 != 0 {
		return fmt.Errorf("refusing to install group/world-writable binary %s (mode %04o); copy to /usr/local/bin/cyphward-sensor with mode 0755 owned by root", path, info.Mode().Perm())
	}
	if st, ok := info.Sys().(*syscall.Stat_t); ok && os.Geteuid() == 0 && st.Uid != 0 {
		return fmt.Errorf("refusing to install non-root-owned binary %s (uid=%d); copy to /usr/local/bin/cyphward-sensor owned by root:root", path, st.Uid)
	}
	return nil
}

func ensureServiceUserAndGroup(svcUser string) (string, string, error) {
	if !validUserRe.MatchString(svcUser) {
		return "", "", fmt.Errorf("invalid service user %q", svcUser)
	}
	if svcUser == "root" {
		return "", "", errors.New("refusing to install cyphward-sensor service as root; use an unprivileged system user")
	}
	u, err := user.Lookup(svcUser)
	if err != nil {
		if out, addErr := exec.Command("useradd", "--system", "--user-group", "--no-create-home", "--shell", "/usr/sbin/nologin", svcUser).CombinedOutput(); addErr != nil {
			return "", "", fmt.Errorf("create system user %s: %w (%s)", svcUser, addErr, strings.TrimSpace(string(out)))
		}
		u, err = user.Lookup(svcUser)
		if err != nil {
			return "", "", fmt.Errorf("lookup newly created user %s: %w", svcUser, err)
		}
	}
	svcGroup := u.Gid
	if g, gErr := user.LookupGroupId(u.Gid); gErr == nil && g.Name != "" {
		svcGroup = g.Name
	}
	return u.Username, svcGroup, nil
}

// Install writes a hardened, unprivileged systemd unit for cyphward-sensor daemon mode.
func Install(binaryPath, configPath, credsPath, svcUser string) error {
	if strings.TrimSpace(svcUser) == "" {
		svcUser = defaultServiceUser
	}
	resolvedUser, resolvedGroup, err := ensureServiceUserAndGroup(svcUser)
	if err != nil {
		return err
	}
	resBin, escBin, err := validateAndEscapeSystemdPath("binary", binaryPath)
	if err != nil {
		return err
	}
	if err := ensureRootOwnedNonWritableBinary(resBin); err != nil {
		return err
	}
	resCfg, escCfg, err := validateAndEscapeSystemdPath("config", configPath)
	if err != nil {
		return err
	}
	resCreds, _, err := validateAndEscapeSystemdPath("credentials", credsPath)
	if err != nil {
		return err
	}
	_, escCfgDir, err := validateAndEscapeSystemdPath("config dir", filepath.Dir(resCfg))
	if err != nil {
		return err
	}
	readOnlyPaths := fmt.Sprintf("\"%s\"", escCfgDir)
	if filepath.Dir(resCreds) != filepath.Dir(resCfg) {
		_, escCredsDir, err := validateAndEscapeSystemdPath("credentials dir", filepath.Dir(resCreds))
		if err != nil {
			return err
		}
		readOnlyPaths = fmt.Sprintf("\"%s\" \"%s\"", escCfgDir, escCredsDir)
	}

	unit := fmt.Sprintf(`[Unit]
Description=Cyphward Network Scanner Sensor (outbound-only)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=%s
Group=%s
ExecStart="%s" daemon --config "%s"
Restart=always
RestartSec=15
NoNewPrivileges=true
CapabilityBoundingSet=
AmbientCapabilities=
PrivateTmp=true
ProtectSystem=strict
ProtectHome=read-only
ReadOnlyPaths=%s
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX

[Install]
WantedBy=multi-user.target
`, resolvedUser, resolvedGroup, escBin, escCfg, readOnlyPaths)

	if err := os.WriteFile(systemdUnitPath, []byte(unit), 0o644); err != nil {
		return fmt.Errorf("write %s (run with sudo): %w", systemdUnitPath, err)
	}
	if out, err := exec.Command("systemctl", "daemon-reload").CombinedOutput(); err != nil {
		return fmt.Errorf("systemctl daemon-reload: %w (%s)", err, string(out))
	}
	if out, err := exec.Command("systemctl", "enable", "--now", "cyphward-sensor.service").CombinedOutput(); err != nil {
		return fmt.Errorf("systemctl enable --now: %w (%s)", err, string(out))
	}
	fmt.Printf("Installed and started %s (running as %s:%s)\n", systemdUnitPath, resolvedUser, resolvedGroup)
	fmt.Printf("Ensure %s and %s are readable by %s (e.g., chown %s:%s ... && chmod 600 ...)\n", resCfg, resCreds, resolvedUser, resolvedUser, resolvedGroup)
	return nil
}

// Uninstall stops, disables, and removes the systemd service unit.
func Uninstall() error {
	_ = exec.Command("systemctl", "disable", "--now", "cyphward-sensor.service").Run()
	if err := os.Remove(systemdUnitPath); err != nil && !os.IsNotExist(err) {
		return fmt.Errorf("remove %s (run with sudo): %w", systemdUnitPath, err)
	}
	_ = exec.Command("systemctl", "daemon-reload").Run()
	fmt.Printf("Removed %s\n", systemdUnitPath)
	return nil
}
