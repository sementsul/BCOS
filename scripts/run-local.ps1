$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$env:BCOS_RPC_HOST = "127.0.0.1"
$env:BCOS_RPC_PORT = "8545"
$env:BCOS_CHAIN_ID = "31337"
$env:BCOS_ENGINE_JWT_SECRET = "local-development-only-secret-change-me-32chars"
Set-Location (Join-Path $root "node")
npm.cmd run rpc
