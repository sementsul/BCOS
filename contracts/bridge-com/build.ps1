$ErrorActionPreference = "Stop"
$fasm = $env:FASM
if ([string]::IsNullOrWhiteSpace($fasm)) {
    $fasm = "C:\Users\PC\Documents\deepseek-harness\default-workspace\_scratch\fasm\FASM.EXE"
}
if (-not (Test-Path -LiteralPath $fasm)) {
    throw "FASM not found. Set FASM to FASM.EXE."
}
Push-Location $PSScriptRoot
try {
    & $fasm DEPOSIT.asm DEPOSIT.COM
    if ($LASTEXITCODE -ne 0) { throw "FASM failed with exit code $LASTEXITCODE." }
    Write-Host "DEPOSIT.COM built."
} finally {
    Pop-Location
}
