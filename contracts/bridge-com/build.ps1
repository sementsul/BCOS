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
    # The assembler writes no output when it fails, so its exit code is the
    # only way to tell a build failure from a failure of the program itself.
    if ($LASTEXITCODE -ne 0) {
        throw "FASM failed with exit code $LASTEXITCODE. No output was written."
    }
    if (-not (Test-Path -LiteralPath "DEPOSIT.COM")) {
        throw "FASM reported success but wrote no DEPOSIT.COM."
    }
    Write-Host "DEPOSIT.COM built."
} finally {
    Pop-Location
}
