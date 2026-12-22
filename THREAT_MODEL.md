# Threat model — BCOS / Chain ID 32902

This document describes who is trusted for what, and how each trust boundary
is enforced in code today. It is preparation for an external security audit,
not an audit itself.

## Assets

| Asset | Where it lives | Impact if compromised |
|---|---|---|
| User funds on BCOS | `StateManager` balances | Direct loss |
| User funds locked on BSC/Base | `BcosBridge` contract balance | Direct loss on the EVM side |
| DOS `.COM` artifacts | BSC `DosInbox` chunks | Arbitrary code execution on the DOS runtime |
| Network manifest | BSC `NetworkManifest` | Running the wrong network state |
| Validator secret | Relayer operator only | Minting on both chains, bridge drain |
| Carrier submitter key | Relayer operator only | Gas spend, carrier spam |
| User wallet key | User only | Loss of the user's own funds |

## Trust boundaries

### 1. Wallet key ↔ public `.COM`

A `.COM` program is public code. It must never be able to learn, request or
influence a private key.

- The logical transaction is signed by the wallet **before** it reaches BCOS.
  The runtime only ever sees the signed envelope.
- The envelope is published as an opaque byte string through
  `DosInbox.submitTransaction(bytes)`; the contract does not parse it.
- The carrier transaction is signed by the **relayer's** key, which is a
  separate secret with a separate budget.
- Implemented by: `node/src/carrier.ts`, `chain/scripts/submit-carrier.cjs`,
  `chain/scripts/e2e-carrier.cjs` (executed against a local node).

### 2. Relayer ↔ canonical order

The BSC mempool is not the source of truth for BCOS order. The canonical order
is derived from finalized `DosInbox` events.

- The Worker indexes only events from blocks that are at least
  `BSC_CONFIRMATIONS` deep, and it verifies the canonical block hash of every
  indexed log.
- If a canonical block hash changes, the Worker rewinds to the last common
  checkpoint and deletes the derived rows.
- Duplicate carriers of the same envelope are canonicalized to the first
  finalized occurrence, so a replay cannot create a second logical block.
- Implemented by: `worker/src/indexer.ts`, `worker/src/state-executor.ts`.

### 3. Validator set ↔ bridge funds

The bridge is committee-secured: M-of-N validator signatures.

- Only public keys are on chain; the secret never enters a contract or a
  transaction.
- A release requires a checkpoint anchor for the source block, and the anchor
  must be at least `finalityConfirmations` blocks deep on the destination
  chain. A source-chain reorganization therefore cannot be cashed out.
- The inbound nonce is strictly ordered and every consumed message identity is
  stored, so replay and reordering are rejected.
- The digest binds both chain IDs, so a signature for one deployment cannot be
  replayed against another.
- **Residual risk (must be disclosed to users):** a threshold of validators is
  trusted to be honest, and the source chain's finality depth is enforced off
  chain. This is not a light client and not a validity proof.
- Implemented by: `chain/contracts/BcosBridge.sol`, 14 Hardhat tests,
  `chain/scripts/e2e-bridge.cjs` (executed against a local node).

### 4. Manifest ↔ executed code

An artifact chunk set is useless without a commitment to which chunks belong
to which network version.

- `NetworkManifest` publishes versioned artifact lists with content digests,
  the DOS base-image commitment, the state schema and the VM version.
- The manifest is append-only; superseded versions stay readable for audit.
- The publisher account is rotatable, and only the publisher may publish.
- **Residual risk:** the manifest publisher is a trusted role. If it is
  compromised, a node can be pointed at attacker-chosen code. The mitigation is
  that the manifest is a public, auditable commitment — a user can compare it
  against an expected hash before running anything.
- Implemented by: `chain/contracts/NetworkManifest.sol`, 7 Hardhat tests.

### 5. Worker ↔ free-tier limits

The Worker runs on a free Cloudflare plan.

- Read-heavy RPC methods are cached in-isolate (2 s) and in the edge Cache
  API (3 s) to protect the D1 read budget.
- The indexer rotates through `BSC_RPC_FALLBACK_URLS` when the primary BSC
  endpoint fails, and refuses to index from a chain whose ID does not match.
- Request bodies and batch sizes are bounded.
- **Residual risk:** a public Worker can be spammed. Rate limiting and quotas
  are a deployment-time responsibility (Cloudflare WAF rules), not a code
  guarantee.

## Out of scope for this document

- Economic attacks on the DEX example and its fee model.
- The DOS image's licensing and provenance.
- Key custody and hardware for the validator set.
- Client-side wallet behaviour.

## Dependency posture

Measured with `npm audit --audit-level=high`:

| Package | Result |
|---|---|
| `node` (execution client) | 0 vulnerabilities |
| `worker` (RPC + indexer) | 0 vulnerabilities in production dependencies |
| `chain` (Hardhat toolchain) | 4 high advisories, all in `devDependencies` |

The `chain` advisories are in `ws` (pulled in by `ethers`) and `tmp` (pulled
in by `solc`). They are compile-and-test-only dependencies: the published
contracts are Solidity source, and the only runtime dependency of the chain
package is the local `bcos-rpc-node` link. The advisory set cannot be cleared
without a breaking upgrade of the Hardhat toolchain, so it is tracked rather
than force-fixed.

## Audit readiness checklist

- [x] Deterministic, documented execution semantics.
- [x] Signed-transaction domain separation (chain ID 32902).
- [x] Replay protection in the inbox indexer and the bridge.
- [x] Re-entrancy guard on cross-contract calls.
- [x] Transaction-level rollback with nested state transactions.
- [x] Carrier and bridge encoders cross-checked against ethers.
- [x] Deterministic fuzz and round-trip campaign over the carrier calldata and
      the transaction decoder (`node/test/fuzz.test.js`).
- [x] Dependency audit recorded, with the residual risk scoped to a
      build-only toolchain.
- [ ] Frozen commit and published scope document.
- [ ] SBOM for the release artifacts.
- [ ] Incident and disclosure process.
