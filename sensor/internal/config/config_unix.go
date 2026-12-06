//go:build !windows

package config

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

// WriteFileRestricted writes data atomically with 0600 permissions on the file.
// Only newly created parent directories are chmod'd to 0700; pre-existing directories
// (such as '.', '/tmp', or '/etc') are never modified.
func WriteFileRestricted(path string, data []byte) error {
	dir := filepath.Dir(path)
	_, statErr := os.Stat(dir)
	dirCreated := errors.Is(statErr, os.ErrNotExist)
	if dirCreated {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return fmt.Errorf("create dir %s: %w", dir, err)
		}
		if err := os.Chmod(dir, 0o700); err != nil {
			return fmt.Errorf("chmod newly created dir %s: %w", dir, err)
		}
	} else if statErr != nil {
		return fmt.Errorf("stat dir %s: %w", dir, statErr)
	}

	// Refuse writing through a symlink target.
	if info, err := os.Lstat(path); err == nil && info.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("refusing to write through symlink %s", path)
	}

	tmp, err := os.CreateTemp(dir, ".cyphward-tmp-*")
	if err != nil {
		return fmt.Errorf("create temp file: %w", err)
	}
	tmpName := tmp.Name()
	success := false
	defer func() {
		if !success {
			_ = os.Remove(tmpName)
		}
	}()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("chmod temp file: %w", err)
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("write temp file: %w", err)
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("sync temp file: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("close temp file: %w", err)
	}
	if err := os.Rename(tmpName, path); err != nil {
		return fmt.Errorf("rename %s -> %s: %w", tmpName, path, err)
	}
	success = true
	return nil
}

func checkCredentialsFilePermissions(path string) error {
	info, err := os.Lstat(path)
	if err != nil {
		return fmt.Errorf("stat credentials %s: %w", path, err)
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("refusing to read credentials from symlink %s", path)
	}
	if info.Mode().Perm()&0o077 != 0 {
		return fmt.Errorf("credentials file %s has overly permissive mode %04o (must be 0600); run 'chmod 600 %s'", path, info.Mode().Perm(), path)
	}
	return nil
}
