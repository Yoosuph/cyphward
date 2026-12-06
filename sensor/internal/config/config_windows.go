//go:build windows

package config

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"golang.org/x/sys/windows"
)

// restrictedSDDL grants Full Access strictly to SYSTEM (SY), Builtin Administrators (BA),
// and the file Owner (OW), with inheritance protected (P) so BUILTIN\Users cannot read or tamper.
const restrictedSDDL = "D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;OW)"

func applyWindowsOwnerOnlyACL(path string) error {
	sd, err := windows.SecurityDescriptorFromString(restrictedSDDL)
	if err != nil {
		return fmt.Errorf("parse security descriptor: %w", err)
	}
	dacl, _, err := sd.DACL()
	if err != nil {
		return fmt.Errorf("extract DACL: %w", err)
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

// WriteFileRestricted writes data atomically on Windows with an explicit protected NTFS DACL
// applied to the file BEFORE secret bytes are written, replacing any existing file via MoveFileEx.
// Only newly created parent directories receive the owner-only ACL; pre-existing directories
// (such as '.', Desktop, or C:\ProgramData) are never modified.
func WriteFileRestricted(path string, data []byte) error {
	dir := filepath.Dir(path)
	_, statErr := os.Stat(dir)
	dirCreated := errors.Is(statErr, os.ErrNotExist)
	if dirCreated {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return fmt.Errorf("create dir %s: %w", dir, err)
		}
		if err := applyWindowsOwnerOnlyACL(dir); err != nil {
			return fmt.Errorf("protect newly created directory ACL %s: %w", dir, err)
		}
	} else if statErr != nil {
		return fmt.Errorf("stat dir %s: %w", dir, statErr)
	}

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

	// Lock down NTFS ACL on the file BEFORE writing any credential bytes to disk.
	if err := applyWindowsOwnerOnlyACL(tmpName); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("protect temp file ACL: %w", err)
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

	fromPtr, err := windows.UTF16PtrFromString(tmpName)
	if err != nil {
		return err
	}
	toPtr, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return err
	}
	if err := windows.MoveFileEx(fromPtr, toPtr, windows.MOVEFILE_REPLACE_EXISTING|windows.MOVEFILE_WRITE_THROUGH); err != nil {
		return fmt.Errorf("atomic MoveFileEx %s -> %s: %w", tmpName, path, err)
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
	return nil
}
