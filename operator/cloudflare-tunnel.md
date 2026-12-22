# VPS + Cloudflare Tunnel

The highest-limit option: no per-request platform quota, and the D1 read
budget is not involved at all because the node keeps state in memory.

## 1. Run the node

```bash
docker run -d --name bcos-rpc --restart unless-stopped \
  -p 127.0.0.1:8545:8545 \
  -e BCOS_RPC_HOST=0.0.0.0 \
  -e BCOS_RPC_PORT=8545 \
  -e BCOS_RPC_ALLOW_NON_LOOPBACK=true \
  -e BCOS_ENGINE_JWT_SECRET="$(cat /etc/bcos/engine-secret)" \
  bcos-rpc-node:latest
```

Keep the engine secret in a root-only file:

```bash
sudo install -d -m 700 /etc/bcos
sudo sh -c 'openssl rand -hex 32 > /etc/bcos/engine-secret'
sudo chmod 600 /etc/bcos/engine-secret
```

## 2. Expose it through a tunnel

```bash
cloudflared tunnel --no-autoupdate create bcos
cloudflared tunnel route dns bcos rpc.bcos.example
```

Point the tunnel at the local node:

```yaml
# /etc/cloudflared/config.yml
tunnel: bcos
credentials-file: /etc/cloudflared/<TUNNEL-ID>.json
ingress:
  - hostname: rpc.bcos.example
    service: http://127.0.0.1:8545
  - service: http_status:404
```

Run it as a service:

```bash
sudo cloudflared service install
sudo systemctl enable --now cloudflared
```

## 3. Verify

```bash
curl -s -X POST https://rpc.bcos.example/ \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}'
```

The answer must be `0x8086`.

## 4. Hardening before opening it

- Terminate TLS at the tunnel (Cloudflare does this by default).
- Add Cloudflare WAF rules: rate-limit the RPC path per IP, block the
  `/` path with a non-POST method, and cap request bodies at 1 MB.
- Keep the Engine API behind a separate hostname with Cloudflare Access, or
  bind it to loopback only and reach it over an SSH tunnel.
- Log the container stdout to a place you actually read; the node logs every
  failed request.

## 5. Known limits

- The node is an in-memory prototype: restarting it resets the local chain.
- It is not a validator and offers no finality of its own. The canonical
  order is derived from finalized BSC `DosInbox` events.
- Public operators must not present the endpoint as audited.
