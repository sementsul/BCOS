# Deno Deploy

Free tier: 1,000,000 requests per month and 100 GB of traffic. Deno KV is the
built-in database, so no separate service is needed.

## Adapter

Deno Deploy runs Web Standard `fetch` handlers. The Node RPC handler is
already an `http.createServer` callback, so it needs a thin adapter:

```ts
// operator/deno-deploy/main.ts
import { createLocalRpcServer } from "../../node/dist/local-rpc.js";

const server = createLocalRpcServer({
  chainId: 32902n,
  engineJwtSecret: Deno.env.get("BCOS_ENGINE_JWT_SECRET"),
});

Deno.serve({
  port: 8000,
  onListen: () => console.log("bcos rpc on :8000"),
}, async (request) => {
  const url = new URL(request.url);
  if (request.method !== "POST" || url.pathname !== "/") {
    return new Response(null, { status: 404 });
  }
  // The Node handler expects a Node request/response pair. The simplest
  // portable adapter is to forward to the local server through fetch.
  const response = await fetch(`http://127.0.0.1:8000${url.pathname}`, {
    method: "POST",
    headers: request.headers,
    body: await request.text(),
  });
  return response;
});
```

For a production adapter, port `processJsonRpcPayload` into a pure function
that takes `(payload, env)` and returns a response body. That refactor is
tracked in the launch plan.

## Deploy

```bash
deno deploy --project bcos-rpc operator/deno-deploy/main.ts
```

## Configuration

| Variable | Required | Meaning |
|---|---|---|
| `BCOS_ENGINE_JWT_SECRET` | yes | At least 32 characters. |

Deno KV can hold the genesis allocations and any durable bookkeeping the
node later needs. The current node keeps state in memory, so a restart resets
it; that limitation must be stated publicly.

## Limits to respect

- 1M requests/month. Cache `eth_chainId`, `eth_blockNumber` and
  `eth_getBalance` at the edge for a few seconds.
- The 10 ms CPU budget of the Workers plan does not apply here, but a `.COM`
  execution is still bounded by the node's instruction and gas limits.
