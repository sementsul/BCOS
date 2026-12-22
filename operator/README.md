# Operator guide — running your own BCOS RPC

This is the shortest path to a third-party RPC endpoint for Chain ID 32902.
Operators are not expected to read the source; the environment contract below
is the whole interface.

## What a node needs

| Variable | Required | Meaning |
|---|---|---|
| `BCOS_ENGINE_JWT_SECRET` | yes | At least 32 characters. Authenticates the Engine API. |
| `BCOS_RPC_HOST` | no | Defaults to `127.0.0.1`. |
| `BCOS_RPC_PORT` | no | Defaults to `8545`. |
| `BCOS_CHAIN_ID` | no | Defaults to `32902`. |
| `BCOS_RPC_ALLOW_NON_LOOPBACK` | yes for public | Set to `true` to bind beyond loopback. |
| `BCOS_GENESIS_ALLOCATIONS` | no | JSON map of address → wei balance for a dev genesis. |

The node keeps state in memory only. It is a prototype execution client, not a
validator: it does not participate in consensus and does not broadcast to BSC.

## One command with Docker

```bash
docker run --rm -p 8545:8545 \
  -e BCOS_ENGINE_JWT_SECRET="$(openssl rand -hex 32)" \
  -e BCOS_RPC_ALLOW_NON_LOOPBACK=true \
  bcos-rpc-node:latest
```

Build the image locally:

```bash
docker build -f node/Dockerfile -t bcos-rpc-node:latest .
```

## Platform templates

| Platform | Template | Notes |
|---|---|---|
| VPS + Cloudflare Tunnel | `operator/cloudflare-tunnel.md` | No request limits, keeps D1 out of the hot path. |
| Cloudflare Workers | `worker/` | Free tier: 100k requests/day, 10 ms CPU per request. |
| Deno Deploy | `operator/deno-deploy.md` | 1M requests/month, Deno KV. |
| Vercel / Neon | `operator/vercel-neon.md` | 100k invocations/month on Hobby. |
| Supabase Edge | `operator/supabase-edge.md` | 500k invocations/month, real Postgres. |

## Public exposure rules

- Put the RPC behind TLS and a reverse proxy with rate limits. The prototype
  binds to plain HTTP and has no built-in quota.
- Never expose the Engine API publicly; it requires the JWT secret and is
  meant for the node operator.
- Do not point MetaMask at a prototype node and do not treat it as a source of
  truth: it has no finality guarantee of its own.

## Health and status

```bash
curl -s -X POST http://127.0.0.1:8545/ \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}'
```

The response must be `0x8086`. The status page in `operator/status-page.html`
polls a list of known endpoints and reports chain ID, latency and liveness, so
users can pick a healthy mirror.
