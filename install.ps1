# Native Windows installer. Run in PowerShell: irm https://raw.githubusercontent.com/Epresin/pi/epi/install.ps1 | iex
# Keep variables and preferences local even when the script is piped into Invoke-Expression.
& {
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue'
    if ($env:OS -ne 'Windows_NT') { throw 'Run this installer in Windows PowerShell or PowerShell 7 on Windows.' }
    $tar = Join-Path $env:SystemRoot 'System32\tar.exe'
    if (-not (Test-Path -LiteralPath $tar -PathType Leaf)) { throw "Windows tar.exe is required: $tar" }

    function Test-Node {
        $node = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue
        if (-not $node) { return $false }
        $version = & $node.Source -p process.versions.node
        return $LASTEXITCODE -eq 0 -and $version -match '^[0-9]+\.[0-9]+\.[0-9]+$' -and [version]$version -ge [version]'22.19.0'
    }

    function Install-Requirement($id, $requirement) {
        $winget = Get-Command winget.exe -CommandType Application -ErrorAction SilentlyContinue
        if (-not $winget) { throw "Install $requirement, reopen PowerShell and run the installer again. WinGet is not available." }
        Write-Host "Installing $requirement with WinGet..."
        & $winget.Source install --id $id --exact --source winget
        if ($LASTEXITCODE -ne 0) { throw "WinGet could not install $id (exit $LASTEXITCODE). Install $requirement and retry." }
        # WinGet changes the inherited PATH for new terminals, not this one.
        $installed = @([Environment]::GetEnvironmentVariable('Path', 'Machine'),
            [Environment]::GetEnvironmentVariable('Path', 'User')) -split ';'
        $newEntries = @($installed | Where-Object { $_ -and $_ -notin ($env:Path -split ';') })
        if ($newEntries) { $env:Path = ($newEntries + $env:Path) -join ';' }
    }

    function Add-EpiPath($bin) {
        # Read the unexpanded value so references such as %USERPROFILE% survive installation.
        $key = Get-Item -LiteralPath 'HKCU:\Environment'
        $path = $key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
        $entries = @($path -split ';' | Where-Object { $_ -and [Environment]::ExpandEnvironmentVariables($_).Trim('"').TrimEnd('\') -ne $bin })
        $newPath = (@($bin) + $entries) -join ';'
        if ($path -cne $newPath) {
            $kind = if ($path) { $key.GetValueKind('Path') } else { 'ExpandString' }
            New-ItemProperty -LiteralPath 'HKCU:\Environment' -Name Path -PropertyType $kind -Value $newPath -Force | Out-Null
            # Tell Explorer to pass the new PATH to processes it starts.
            try {
                if (-not ('Epi.EnvironmentChange' -as [type])) {
                    Add-Type -Namespace Epi -Name EnvironmentChange -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("user32.dll", CharSet=System.Runtime.InteropServices.CharSet.Unicode)]
public static extern System.IntPtr SendMessageTimeout(System.IntPtr hwnd, uint msg, System.IntPtr wparam,
    string lparam, uint flags, uint timeout, out System.IntPtr result);
'@
                }
                $result = [IntPtr]::Zero
                [void][Epi.EnvironmentChange]::SendMessageTimeout([IntPtr]0xffff, 0x1a, [IntPtr]::Zero, 'Environment', 2, 2000, [ref]$result)
            } catch {
                Write-Warning 'User PATH saved. Sign out and back in if new terminals cannot find pi.'
            }
        }
        $env:Path = (@($bin) + @($env:Path -split ';' | Where-Object { $_ -and $_ -ne $bin })) -join ';'
    }

    function Publish-File($source, $target) {
        if ([IO.File]::Exists($target)) {
            [IO.File]::Replace($source, $target, "$source.bak")
        } else {
            [IO.File]::Move($source, $target)
        }
    }

    if (-not (Test-Node)) {
        Install-Requirement 'OpenJS.NodeJS.LTS' 'Node.js 22.19.0 or newer'
        if (-not (Test-Node)) { throw 'An older Node.js is still on PATH. Check "where.exe node", then rerun the installer.' }
    }
    if (-not (Get-Command git.exe -CommandType Application -ErrorAction SilentlyContinue)) {
        Install-Requirement 'Git.Git' 'Git for Windows (including Git Bash)'
        if (-not (Get-Command git.exe -CommandType Application -ErrorAction SilentlyContinue)) {
            throw 'Git is not on PATH. Reopen PowerShell and rerun the installer.'
        }
    }

    $node = (Get-Command node.exe -CommandType Application).Source
    $root = Join-Path $env:USERPROFILE '.pi\agent\epi'
    if ($root.Contains(';')) { throw 'The EPI install path cannot contain a semicolon.' }
    $bin = Join-Path $root 'bin'
    $releases = Join-Path $root 'releases'
    $stage = Join-Path $root ("staging\install-" + [guid]::NewGuid().ToString('N'))
    $lock = Join-Path $root 'update.lock'
    $stageBin = Join-Path $stage 'bin'
    $stageReleases = Join-Path $stage 'releases'
    $oldPackageDir = $env:PI_PACKAGE_DIR
    $oldProtocol = [Net.ServicePointManager]::SecurityProtocol
    [void][IO.Directory]::CreateDirectory($stage)
    try {
        if ($PSVersionTable.PSVersion.Major -eq 5) {
            [Net.ServicePointManager]::SecurityProtocol = $oldProtocol -bor [Net.SecurityProtocolType]::Tls12
        }
        $release = Invoke-RestMethod -UseBasicParsing -Uri 'https://api.github.com/repos/Epresin/pi/releases/latest' -TimeoutSec 30
        $tag = $release.tag_name
        if ($release.draft -or $release.prerelease -or $tag -isnot [string] -or $tag -cnotmatch '\Av[0-9]+\.[0-9]+\.[0-9]+-epr\.[0-9]+\z') {
            throw 'GitHub did not return a stable EPI release.'
        }
        $version = $tag.Substring(1)
        $name = "epi-$tag.tar.gz"
        $asset = $release.assets | Where-Object { $_.name -ceq $name }
        if (-not $asset -or 'SHA256SUMS.txt' -cnotin $release.assets.name) {
            throw "The EPI release $tag is incomplete."
        }
        $archive = Join-Path $stage $name
        $base = "https://github.com/Epresin/pi/releases/download/$tag"
        $sums = Join-Path $stage 'SHA256SUMS.txt'
        Write-Host "Downloading EPI $tag..."
        Invoke-WebRequest -UseBasicParsing -Uri "$base/SHA256SUMS.txt" -OutFile $sums -TimeoutSec 30
        Invoke-WebRequest -UseBasicParsing -Uri "$base/$name" -OutFile $archive -TimeoutSec 120
        $hash = (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash
        $pattern = '^' + $hash + '\s+\*?' + [regex]::Escape($name) + '$'
        $matchesSum = Get-Content -LiteralPath $sums -Encoding ASCII | Where-Object { $_ -match $pattern }
        if (-not $matchesSum -or ($asset.digest -and $asset.digest -ne "sha256:$hash")) {
            throw "SHA-256 verification failed for $name."
        }

        $unpacked = Join-Path $stage "epi-$tag"
        & $tar -xzf $archive -C $stage --no-same-owner "epi-$tag"
        if ($LASTEXITCODE -ne 0) { throw "Could not extract $name." }
        [void][IO.Directory]::CreateDirectory($stageReleases)
        [void][IO.Directory]::CreateDirectory($stageBin)
        $stagedRelease = Join-Path $stageReleases $version
        [IO.Directory]::Move($unpacked, $stagedRelease)

        # The launcher stays put. pi update replaces only current-version after verifying the new release.
        $cmd = @'
@echo off
setlocal DisableDelayedExpansion
for %%N in (node.exe) do set "EPI_NODE=%%~$PATH:N"
if not defined EPI_NODE (
    echo Node.js 22.19.0 or newer is required on PATH. 1>&2
    exit /b 1
)
"%EPI_NODE%" "%~dp0pi.cjs" %*
exit /b %errorlevel%
'@
        $launcher = @'
const fs = require("node:fs");
const path = require("node:path");
const root = path.dirname(__dirname);
const version = fs.readFileSync(path.join(root, "current-version"), "utf8").trim();
if (!/^\d+\.\d+\.\d+-epr\.\d+$/.test(version)) throw new Error("Invalid EPI current-version");
process.argv[1] = path.join(root, "releases", version, "dist", "bundle", "cli.js");
require(process.argv[1]);
'@
        $cmdFile = Join-Path $stageBin 'pi.cmd'
        $jsFile = Join-Path $stageBin 'pi.cjs'
        $marker = Join-Path $stage 'current-version'
        [IO.File]::WriteAllText($cmdFile, ($cmd -replace '\r?\n', "`r`n") + "`r`n", [Text.Encoding]::ASCII)
        [IO.File]::WriteAllText($jsFile, $launcher, [Text.Encoding]::ASCII)
        [IO.File]::WriteAllText($marker, $version + "`n", [Text.Encoding]::ASCII)

        # Test the complete staged layout, not a previously installed pi on PATH.
        $env:PI_PACKAGE_DIR = $null
        $reported = & $node $jsFile --offline --version
        if ($LASTEXITCODE -ne 0 -or $reported -cne $version) { throw "EPI $tag failed its version check." }
        [void][IO.Directory]::CreateDirectory($bin)
        [void][IO.Directory]::CreateDirectory($releases)

        # Same short activation lock as the EPI updater. Never touch another installer's staging directory.
        New-Item -ItemType Directory -Path $lock -ErrorAction Stop | Out-Null
        try {
            $target = Join-Path $releases $version
            if (-not [IO.Directory]::Exists($target)) {
                [IO.Directory]::Move($stagedRelease, $target)
            } else {
                $reported = & $node (Join-Path $target 'dist\bundle\cli.js') --offline --version
                if ($LASTEXITCODE -ne 0 -or $reported -cne $version) { throw "Existing EPI release is damaged: $target" }
            }
            Publish-File $jsFile (Join-Path $bin 'pi.cjs')
            Publish-File $cmdFile (Join-Path $bin 'pi.cmd')
            Publish-File $marker (Join-Path $root 'current-version')
        } finally {
            [IO.Directory]::Delete($lock)
        }

        Add-EpiPath $bin
        Write-Host "Installed EPI $version. Run pi to start, then /login. Update with pi update."
        if ((Get-Command pi -ErrorAction SilentlyContinue).Source -ne (Join-Path $bin 'pi.cmd')) {
            Write-Warning "Another command shadows pi. Run & '$bin\pi.cmd' or check Get-Command pi -All."
        }
    } finally {
        $env:PI_PACKAGE_DIR = $oldPackageDir
        [Net.ServicePointManager]::SecurityProtocol = $oldProtocol
        Remove-Item -LiteralPath $stage -Force -Recurse
    }
}
