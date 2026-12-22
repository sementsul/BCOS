# Supabase Edge Functions

Free tier: 500,000 invocations per month, with real Postgres behind it — no
per-row read budget to worry about.

## Adapter

Supabase Edge Functions run Deno and can call Postgres directly:

```ts
// operator/supabase-edge/index.ts
import { createClient } from "jsr:@supabase/supabase-js@2";
import { handleJsonRpcPayload } from "../../../node/dist/local-rpc.js";

const supabase = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
);

Deno.serve(async (request) => {
  if (request.method !== "POST") {
    return new Response(null, { status: 405, headers: { Allow: "POST" } });
  }
  const payload = await request.json();
  const result = await handleJsonRpcPayload(payload, {
    chainId: 32902n,
    engineJwtSecret: Deno.env.get("BCOS_ENGINE_JWT_SECRET"),
    state: await loadState(supabase),
  });
  return Response.json(result);
});
```

## Schema

The Worker migrations already define the tables the derived state uses
(`accounts`, `contract_storage`, `derived_transactions`, `derived_receipts`,
`derived_blocks`). Apply them to Postgres with the same column names so the
state executor can be reused.

## Deploy

```bash
supabase functions deploy rpc
supabase secrets set BCOS_ENGINE_JWT_SECRET=...
```

## Limits to respect

- 500,000 invocations/month.
- Postgres connection pooling: use the pooler URL, not the direct connection,
  because edge functions create short-lived connections.
- The node's own instruction and gas limits are still the binding constraint
  on `.COM` execution.

## Note

This template is the easiest path to a *durable* public node, because the
state lives in Postgres rather than in memory. It is also the natural place
to implement the durable replay and checkpoint rules that the launch plan
lists as missing for the Node client.
