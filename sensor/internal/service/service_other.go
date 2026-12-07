//go:build !linux && !windows

package service

import (
	"context"
	"errors"
)

func MaybeRunAsService(_ func(ctx context.Context) error) (bool, error) {
	return false, nil
}

func CanInstallSystemService() bool {
	return false
}

func DefaultSystemConfigPath() string {
	return ""
}

func PreflightInstall(_, _ string, _ bool) error {
	return errors.New("automatic service installation is supported on Linux (systemd) and Windows; run 'cyphward-sensor daemon' directly on this OS")
}

func Install(_, _, _, _ string) error {
	return errors.New("automatic service installation is supported on Linux (systemd) and Windows; run 'cyphward-sensor daemon' directly on this OS")
}

func Uninstall() error {
	return errors.New("automatic service removal is supported on Linux (systemd) and Windows")
}
