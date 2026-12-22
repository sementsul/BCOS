$ErrorActionPreference = "Stop"
$fasm = $env:FASM
if ([string]::IsNullOrWhiteSpace($fasm)) {
    $fasm = "C:\Tools\fasm\FASM.EXE"
}
if (-not (Test-Path -LiteralPath $fasm)) {
    throw "FASM not found. Set FASM to FASM.EXE or install it under C:\Tools\fasm."
}
Push-Location $PSScriptRoot
try {
    & $fasm USDT.asm USDT.COM
    & $fasm POOL.asm POOL.COM
    & $fasm MULTICALL.asm MULTICALL.COM
    & $fasm ROUTER.asm ROUTER.COM
} finally {
    Pop-Location
}
