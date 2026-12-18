$ErrorActionPreference = "Stop"
$fasm = $env:FASM
if ([string]::IsNullOrWhiteSpace($fasm)) {
    $fasm = "C:\Tools\fasm\FASM.EXE"
}
if (-not (Test-Path -LiteralPath $fasm)) {
    throw "FASM not found. Set FASM to FASM.EXE."
}
Push-Location $PSScriptRoot
try {
    & $fasm BCOS.SYS.asm BCOS.SYS
} finally {
    Pop-Location
}
