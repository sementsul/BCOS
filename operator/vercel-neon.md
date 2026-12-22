# Vercel + Neon

Free tier: 100,000 invocations per month on Hobby, with Neon Postgres or
Upstash Redis available at a free level. Deploys happen straight from GitHub.

## Adapter

Vercel Edge Functions run Web Standard handlers. The RPC logic should be
extracted into a framework-free module so it can run on any of the platforms
in this guide.

```ts
// operator/vercel-neon/api/rpc.ts
import { handleJsonRpcPayload } from "../../../node/dist/local-rpc.js";

export const config = { runtime: "edge" };

export default async function handler(request: Request): Promise<Response> {
  if (request.method !== "POST") {
    return new Response(null, { status: 405, headers: { Allow: "POST" } });
  }
  const body = await request.text();
  const result = await handleJsonRpcPayload(JSON.parse(body), {
    chainId: 32902n,
    engineJwtSecret: process.env.BCOS_ENGINE_JWT_SECRET,
    state: await loadGenesisFromNeon(),
  });
  return Response.json(result);
}
```

## Neon (state)

Neon Postgres gives real rows instead of the D1 read budget:

```sql
CREATE TABLE accounts (
  address text PRIMARY KEY,
  balance numeric NOT NULL,
  nonce numeric NOT NULL,
  code text NOT NULL
);
CREATE TABLE contract_storage (
  address text NOT NULL,
  slot text NOT NULL,
  value text NOT NULL,
  PRIMARY KEY (address, slot)
);
```

The Worker already uses the same schema shape, so the derived-state writer
can be reused with a thin SQL adapter.

## Deploy

```bash
vercel --prod
vercel env add BCOS_ENGINE_JWT_SECRET
```

## Limits to respect

- 100,000 invocations/month: cache reads, never simulate `.COM` code on
  every request.
- Hobby plans run on Edge Functions with a 30 s CPU ceiling per invocation,
  which is far above the node's own instruction limit.

## Note

The `.COM` execution engine is a CommonJS/ESM Node module with no native
dependencies beyond `@noble/hashes`, so it bundles cleanly for the Edge
runtime. The state manager is in-memory today; Neon persistence is the work
item that makes this template more than a prototype.
