# Cyphward Network Sensor installer for Windows (64-bit).
#
# Usage:
#   irm https://cyphward.com/install-sensor.ps1 | iex
#
# Optional environment overrides:
#   $env:CYPHWARD_SENSOR_VERSION = 'v0.3.2'
#   $env:CYPHWARD_INSTALL_DIR    = 'C:\Program Files\Cyphward\Sensor'

& {
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue'

    if (-not [Environment]::Is64BitOperatingSystem) {
        throw 'Cyphward Network Sensor requires 64-bit Windows (amd64).'
    }

    # Strictly enforce TLS 1.2+ inside the try/finally block (never preserve legacy SSLv3/TLS 1.0 via -bor).
    $OrigProtocol = [Net.ServicePointManager]::SecurityProtocol
    $StrictTls = [Net.SecurityProtocolType]::Tls12
    try {
        $StrictTls = $StrictTls -bor [Net.SecurityProtocolType]::Tls13
    } catch {
        # Older .NET runtimes without TLS 1.3 enum value still enforce TLS 1.2 strictly.
    }

    function Invoke-HttpsDownload {
        param(
            [Parameter(Mandatory = $true)][string]$Uri,
            [Parameter(Mandatory = $true)][string]$OutFile
        )
        $current = [Uri]$Uri
        for ($hop = 0; $hop -lt 6; $hop++) {
            if ($current.Scheme -ne 'https') {
                throw "Refusing non-HTTPS download URL: $($current.AbsoluteUri)"
            }
            $req = [System.Net.HttpWebRequest]::Create($current)
            $req.Method = 'GET'
            $req.AllowAutoRedirect = $false
            $req.UserAgent = 'Cyphward-Sensor-Installer/1.0'
            $req.Timeout = 30000
            $req.ReadWriteTimeout = 60000

            $resp = $null
            try {
                try {
                    $resp = [System.Net.HttpWebResponse]$req.GetResponse()
                } catch [System.Net.WebException] {
                    if ($_.Exception.Response -is [System.Net.HttpWebResponse]) {
                        $resp = [System.Net.HttpWebResponse]$_.Exception.Response
                    } else {
                        throw
                    }
                }

                $code = [int]$resp.StatusCode
                if ($code -in @(301, 302, 303, 307, 308)) {
                    $loc = $resp.Headers['Location']
                    if (-not $loc) {
                        throw "HTTPS redirect ($code) missing Location header from $($current.AbsoluteUri)."
                    }
                    $current = [Uri]::new($current, $loc)
                    continue
                }
                if ($code -lt 200 -or $code -ge 300) {
                    throw "Download failed (HTTP $code) from $($current.AbsoluteUri)."
                }

                $inStream = $resp.GetResponseStream()
                $fs = [System.IO.File]::Open($OutFile, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
                try {
                    $inStream.CopyTo($fs)
                } finally {
                    $fs.Dispose()
                    if ($inStream) { $inStream.Dispose() }
                }
                return
            } finally {
                if ($resp) { $resp.Dispose() }
            }
        }
        throw "Too many HTTPS redirects while downloading $Uri."
    }

    function Add-ToPersistentPath {
        param(
            [Parameter(Mandatory = $true)][string]$Dir,
            [Parameter(Mandatory = $true)][bool]$MachineScope
        )
        $cleanDir = $Dir.TrimEnd('\')
        $sessionEntries = @($env:Path -split ';' | Where-Object { $_ })
        if (-not ($sessionEntries | Where-Object { $_.TrimEnd('\') -ieq $cleanDir })) {
            $env:Path = "$Dir;$env:Path"
        }

        $regRoot = if ($MachineScope) { [Microsoft.Win32.Registry]::LocalMachine } else { [Microsoft.Win32.Registry]::CurrentUser }
        $subKeyPath = if ($MachineScope) { 'SYSTEM\CurrentControlSet\Control\Session Manager\Environment' } else { 'Environment' }
        $scopeName = if ($MachineScope) { 'Machine' } else { 'User' }

        $key = if ($MachineScope) { $regRoot.OpenSubKey($subKeyPath, $true) } else { $regRoot.CreateSubKey($subKeyPath) }
        if (-not $key) {
            throw "Could not open $scopeName Environment registry key to update PATH."
        }
        $pathChanged = $false
        try {
            $rawPath = [string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
            $entries = @($rawPath -split ';' | Where-Object { $_ -and $_.Trim() })
            if (-not ($entries | Where-Object { $_.TrimEnd('\') -ieq $cleanDir })) {
                $trimmed = $rawPath.TrimEnd(';')
                $updated = if ($trimmed) { "$trimmed;$Dir" } else { $Dir }
                $key.SetValue('Path', $updated, [Microsoft.Win32.RegistryValueKind]::ExpandString)
                $pathChanged = $true
                Write-Host "[cyphward] Added $Dir to your $scopeName PATH."
            }
        } finally {
            $key.Dispose()
        }

        if ($pathChanged) {
            # Broadcast WM_SETTINGCHANGE so newly opened terminals pick up PATH without logoff/reboot.
            try {
                if (-not ('CyphwardInstaller.Win32Env' -as [type])) {
                    Add-Type -Namespace 'CyphwardInstaller' -Name 'Win32Env' -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("user32.dll", SetLastError = true, CharSet = System.Runtime.InteropServices.CharSet.Auto)]
public static extern System.IntPtr SendMessageTimeout(
    System.IntPtr hWnd, uint Msg, System.UIntPtr wParam, string lParam,
    uint fuFlags, uint uTimeout, out System.UIntPtr lpdwResult);
'@ | Out-Null
                }
                $result = [System.UIntPtr]::Zero
                [void][CyphwardInstaller.Win32Env]::SendMessageTimeout(
                    [System.IntPtr]0xffff, 0x001A, [System.UIntPtr]::Zero, 'Environment', 2, 5000, [ref]$result
                )
            } catch {
                # Non-fatal under constrained language or headless sessions.
            }
        }
    }

    $Repo = 'Yoosuph/cyphward'
    $Version = if ($env:CYPHWARD_SENSOR_VERSION) { $env:CYPHWARD_SENSOR_VERSION.Trim() } else { 'v0.3.2' }
    if ($Version -notmatch '^v[0-9]+\.[0-9]+\.[0-9]+(-[A-Za-z0-9.-]+)?$') {
        throw "Invalid CYPHWARD_SENSOR_VERSION '$Version' (expected e.g. v0.2.0)."
    }

    $IsAdmin = ([Security.Principal.WindowsPrincipal] [Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
        [Security.Principal.WindowsBuiltInRole]::Administrator
    )

    $Asset = 'cyphward-sensor-windows-amd64.exe'
    $ReleaseTag = "sensor-$Version"
    $BaseUrl = "https://github.com/$Repo/releases/download/$ReleaseTag"

    $InstallDir = if ($env:CYPHWARD_INSTALL_DIR -and $env:CYPHWARD_INSTALL_DIR.Trim()) {
        $env:CYPHWARD_INSTALL_DIR.Trim()
    } elseif ($IsAdmin -and $env:ProgramFiles) {
        Join-Path $env:ProgramFiles 'Cyphward\Sensor'
    } else {
        if (-not $env:LOCALAPPDATA) {
            throw 'LOCALAPPDATA is not set; specify $env:CYPHWARD_INSTALL_DIR explicitly.'
        }
        Join-Path $env:LOCALAPPDATA 'Cyphward\bin'
    }
    if ($InstallDir -match '[;\x00-\x1f]') {
        throw 'CYPHWARD_INSTALL_DIR contains invalid control characters or semicolons.'
    }
    if ($InstallDir -notmatch '^[A-Za-z]:\\$') {
        $InstallDir = $InstallDir.TrimEnd('\')
    }

    $TmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("cyphward-sensor-" + [Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $TmpDir -Force | Out-Null
    $StageExe = $null

    try {
        [Net.ServicePointManager]::SecurityProtocol = $StrictTls
        $ChecksumsPath = Join-Path $TmpDir 'SHA256SUMS.txt'
        $TmpBin = Join-Path $TmpDir $Asset

        Write-Host "[cyphward] Platform: windows/amd64; install directory: $InstallDir"
        $ExistingExe = Join-Path $InstallDir 'cyphward-sensor.exe'
        $ExistingVersion = $null
        if (Test-Path -LiteralPath $ExistingExe -PathType Leaf) {
            try { $ExistingVersion = ((& $ExistingExe version | Select-Object -First 1) -split ' ')[1] } catch { }
        }
        if ($ExistingVersion) {
            Write-Host "[cyphward] Found cyphward-sensor $ExistingVersion; upgrading to $($Version.TrimStart('v'))"
        } else {
            Write-Host "[cyphward] No existing cyphward-sensor found; installing $($Version.TrimStart('v'))"
        }
        Write-Host "[cyphward] Downloading $Asset ($ReleaseTag) and SHA256SUMS.txt from github.com/$Repo..."
        Invoke-HttpsDownload -Uri "$BaseUrl/SHA256SUMS.txt" -OutFile $ChecksumsPath
        Invoke-HttpsDownload -Uri "$BaseUrl/$Asset" -OutFile $TmpBin

        $ExpectedHash = $null
        foreach ($line in Get-Content -Path $ChecksumsPath) {
            if ($line -match '^\s*([0-9a-fA-F]{64})\s+\*?(.+?)\s*$') {
                if ($Matches[2] -eq $Asset) {
                    $ExpectedHash = $Matches[1].ToLowerInvariant()
                    break
                }
            }
        }
        if (-not $ExpectedHash) {
            throw "Could not find a valid SHA-256 entry for '$Asset' in SHA256SUMS.txt."
        }

        $ActualHash = (Get-FileHash -Path $TmpBin -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($ActualHash -ne $ExpectedHash) {
            throw "SHA-256 checksum mismatch for $Asset (expected $ExpectedHash, got $ActualHash)."
        }
        Write-Host "[cyphward] Verified SHA-256: $ActualHash"

        if (Test-Path -LiteralPath $InstallDir) {
            $dirItem = Get-Item -LiteralPath $InstallDir -Force
            if (-not $dirItem.PSIsContainer) {
                throw "Refusing to install into non-directory path: $InstallDir"
            }
            if ($dirItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
                throw "Refusing to install through symlink/junction directory: $InstallDir"
            }
        } else {
            New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
        }

        $TargetExe = Join-Path $InstallDir 'cyphward-sensor.exe'
        if (Test-Path -LiteralPath $TargetExe) {
            $existingItem = Get-Item -LiteralPath $TargetExe -Force
            if ($existingItem.PSIsContainer) {
                throw "Refusing to overwrite directory at $TargetExe"
            }
            if ($existingItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
                throw "Refusing to overwrite symlink/reparse point at $TargetExe"
            }
        }

        # Stage the new binary first, so nothing is stopped if staging fails (e.g. antivirus).
        $StageExe = Join-Path $InstallDir (".cyphward-sensor-" + [Guid]::NewGuid().ToString('N') + '.tmp')
        Copy-Item -LiteralPath $TmpBin -Destination $StageExe -Force

        # A running sensor service locks the .exe; stop it for the swap and start it again afterwards
        # so the upgrade takes effect with the existing enrollment.
        $RestartService = $false
        $SensorService = Get-Service -Name 'CyphwardNetworkSensor' -ErrorAction SilentlyContinue
        if ($SensorService -and $SensorService.Status -eq 'Running') {
            if (-not $IsAdmin) {
                throw "The CyphwardNetworkSensor service is running. Re-run this installer from an elevated (Administrator) PowerShell to upgrade it."
            }
            Write-Host '[cyphward] Stopping the running CyphwardNetworkSensor service for the upgrade...'
            Stop-Service -Name 'CyphwardNetworkSensor' -ErrorAction Stop
            $RestartService = $true
        }

        try {
            Move-Item -LiteralPath $StageExe -Destination $TargetExe -Force
            $StageExe = $null
        } catch {
            if ($RestartService) { Start-Service -Name 'CyphwardNetworkSensor' -ErrorAction SilentlyContinue }
            throw "Could not replace $TargetExe (if CyphwardNetworkSensor service is running, stop it first with 'Stop-Service CyphwardNetworkSensor' and re-run): $($_.Exception.Message)"
        }
        if ($RestartService) {
            Write-Host '[cyphward] Starting the CyphwardNetworkSensor service on the new version...'
            Start-Service -Name 'CyphwardNetworkSensor' -ErrorAction Stop
            Write-Host '[cyphward] Service running with its existing enrollment.'
        }

        Add-ToPersistentPath -Dir $InstallDir -MachineScope $IsAdmin

        Write-Host "[cyphward] Installed cyphward-sensor to $TargetExe"
        $verLine = (& $TargetExe version | Select-Object -First 1)
        if ($verLine) {
            Write-Host $verLine
        }
        Write-Host '[cyphward] Ready! Paste your setup command from https://app.cyphward.com/network-scanner'
    } finally {
        [Net.ServicePointManager]::SecurityProtocol = $OrigProtocol
        if ($StageExe -and (Test-Path -LiteralPath $StageExe)) {
            Remove-Item -LiteralPath $StageExe -Force -ErrorAction SilentlyContinue
        }
        Remove-Item -LiteralPath $TmpDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}
