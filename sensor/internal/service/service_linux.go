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
	"strconv"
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

// CanInstallSystemService reports whether this Linux host is running systemd as root.
func CanInstallSystemService() bool {
	if os.Geteuid() != 0 {
		return false
	}
	if _, err := exec.LookPath("systemctl"); err != nil {
		return false
	}
	if st, err := os.Stat("/run/systemd/system"); err != nil || !st.IsDir() {
		return false
	}
	return true
}

// DefaultSystemConfigPath returns the standard root-managed Linux sensor config path.
func DefaultSystemConfigPath() string {
	return "/etc/cyphward-sensor/sensor-config.yaml"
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

func findNoLoginShell() string {
	for _, candidate := range []string{"/usr/sbin/nologin", "/sbin/nologin", "/usr/bin/nologin", "/bin/false"} {
		if st, err := os.Stat(candidate); err == nil && !st.IsDir() {
			return candidate
		}
	}
	return "/bin/false"
}

func isSafeDedicatedConfigDir(dir string) bool {
	info, err := os.Lstat(dir)
	if err != nil || info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return false
	}
	clean := filepath.Clean(dir)
	if clean == "/etc/cyphward-sensor" {
		return true
	}
	if strings.HasPrefix(clean, "/home/") || strings.HasPrefix(clean, "/root/") {
		return false
	}
	base := filepath.Base(clean)
	return base == "cyphward-sensor" || base == ".cyphward-sensor"
}

func rejectSymlinkRegularFile(label, raw string) error {
	abs, err := filepath.Abs(raw)
	if err != nil {
		return fmt.Errorf("resolve %s: %w", label, err)
	}
	info, err := os.Lstat(abs)
	if err != nil {
		return fmt.Errorf("stat %s (%s): %w", label, abs, err)
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return fmt.Errorf("refusing symlink or non-regular %s file %s", label, abs)
	}
	return nil
}

// PreflightInstall validates Linux systemd service prerequisites before consuming a one-time enrollment token.
func PreflightInstall(binaryPath, svcUser string, _ bool) error {
	if strings.TrimSpace(svcUser) == "" {
		svcUser = defaultServiceUser
	}
	if !validUserRe.MatchString(svcUser) {
		return fmt.Errorf("invalid service user %q", svcUser)
	}
	if svcUser == "root" {
		return errors.New("refusing to install cyphward-sensor service as root; use an unprivileged system user")
	}
	resBin, _, err := validateAndEscapeSystemdPath("binary", binaryPath)
	if err != nil {
		return err
	}
	return ensureRootOwnedNonWritableBinary(resBin)
}

func ensureServiceUserAndGroup(svcUser string) (string, string, int, int, error) {
	if !validUserRe.MatchString(svcUser) {
		return "", "", 0, 0, fmt.Errorf("invalid service user %q", svcUser)
	}
	if svcUser == "root" {
		return "", "", 0, 0, errors.New("refusing to install cyphward-sensor service as root; use an unprivileged system user")
	}
	u, err := user.Lookup(svcUser)
	if err != nil {
		nologin := findNoLoginShell()
		if out, addErr := exec.Command("useradd", "--system", "--user-group", "--no-create-home", "--shell", nologin, svcUser).CombinedOutput(); addErr != nil {
			return "", "", 0, 0, fmt.Errorf("create system user %s: %w (%s)", svcUser, addErr, strings.TrimSpace(string(out)))
		}
		u, err = user.Lookup(svcUser)
		if err != nil {
			return "", "", 0, 0, fmt.Errorf("lookup newly created user %s: %w", svcUser, err)
		}
	}
	uid, err := strconv.Atoi(u.Uid)
	if err != nil {
		return "", "", 0, 0, fmt.Errorf("parse uid for %s: %w", svcUser, err)
	}
	gid, err := strconv.Atoi(u.Gid)
	if err != nil {
		return "", "", 0, 0, fmt.Errorf("parse gid for %s: %w", svcUser, err)
	}
	svcGroup := u.Gid
	if g, gErr := user.LookupGroupId(u.Gid); gErr == nil && g.Name != "" {
		svcGroup = g.Name
	}
	return u.Username, svcGroup, uid, gid, nil
}

func secureFileForServiceUser(path string, uid, gid int) error {
	info, err := os.Lstat(path)
	if err != nil {
		return fmt.Errorf("stat %s: %w", path, err)
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return fmt.Errorf("refusing to chown non-regular file %s", path)
	}
	if err := os.Chown(path, uid, gid); err != nil {
		return fmt.Errorf("chown %s: %w", path, err)
	}
	if err := os.Chmod(path, 0o600); err != nil {
		return fmt.Errorf("chmod 0600 %s: %w", path, err)
	}
	return nil
}

// Install writes a hardened, unprivileged systemd unit for cyphward-sensor daemon mode.
func Install(binaryPath, configPath, credsPath, svcUser string) error {
	if strings.TrimSpace(svcUser) == "" {
		svcUser = defaultServiceUser
	}
	resolvedUser, resolvedGroup, uid, gid, err := ensureServiceUserAndGroup(svcUser)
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
	// Reject symlinks/non-regular files BEFORE filepath.EvalSymlinks resolves them.
	if err := rejectSymlinkRegularFile("config", configPath); err != nil {
		return err
	}
	if err := rejectSymlinkRegularFile("credentials", credsPath); err != nil {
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
	cfgDir, escCfgDir, err := validateAndEscapeSystemdPath("config dir", filepath.Dir(resCfg))
	if err != nil {
		return err
	}
	readOnlyPaths := fmt.Sprintf("\"%s\"", escCfgDir)
	credsDir := cfgDir
	if filepath.Dir(resCreds) != filepath.Dir(resCfg) {
		var escCredsDir string
		credsDir, escCredsDir, err = validateAndEscapeSystemdPath("credentials dir", filepath.Dir(resCreds))
		if err != nil {
			return err
		}
		readOnlyPaths = fmt.Sprintf("\"%s\" \"%s\"", escCfgDir, escCredsDir)
	}

	// Ensure the unprivileged service user can traverse the dedicated config dir and read
	// owner-only (0600) sensor-config.yaml and sensor-credentials.json before starting systemd.
	if os.Geteuid() == 0 {
		for _, dir := range []string{cfgDir, credsDir} {
			if isSafeDedicatedConfigDir(dir) {
				if err := os.Chown(dir, 0, gid); err != nil {
					return fmt.Errorf("chown config dir %s: %w", dir, err)
				}
				if err := os.Chmod(dir, 0o750); err != nil {
					return fmt.Errorf("chmod 0750 config dir %s: %w", dir, err)
				}
			}
		}
		if err := secureFileForServiceUser(resCfg, uid, gid); err != nil {
			return err
		}
		if err := secureFileForServiceUser(resCreds, uid, gid); err != nil {
			return err
		}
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
	if out, err := exec.Command("systemctl", "enable", "cyphward-sensor.service").CombinedOutput(); err != nil {
		return fmt.Errorf("systemctl enable: %w (%s)", err, string(out))
	}
	if out, err := exec.Command("systemctl", "restart", "cyphward-sensor.service").CombinedOutput(); err != nil {
		return fmt.Errorf("systemctl restart: %w (%s)", err, string(out))
	}
	fmt.Printf("Installed and started %s (running as %s:%s)\n", systemdUnitPath, resolvedUser, resolvedGroup)
	fmt.Printf("  Config:      %s (0600 %s:%s)\n", resCfg, resolvedUser, resolvedGroup)
	fmt.Printf("  Credentials: %s (0600 %s:%s)\n", resCreds, resolvedUser, resolvedGroup)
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
