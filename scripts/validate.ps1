$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot

Push-Location (Join-Path $root "node")
try { npm.cmd test } finally { Pop-Location }

Push-Location (Join-Path $root "worker")
try {
    npm.cmd test
    npx.cmd wrangler deploy --dry-run
} finally { Pop-Location }

Push-Location (Join-Path $root "chain")
try { npm.cmd test } finally { Pop-Location }
