$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

foreach ($package in @("node", "emulator8086", "chain", "worker")) {
    Push-Location (Join-Path $root $package)
    try {
        if (Test-Path "package-lock.json") {
            npm.cmd ci
        } else {
            npm.cmd install
        }
    } finally {
        Pop-Location
    }
}

Write-Host "BCOS dependencies installed."
