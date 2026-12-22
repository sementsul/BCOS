# BCOS launch plan — what is possible now

This is the honest status of the four launch goals. Everything marked **done**
was executed and verified in this repository; everything marked **needs** work
requires code that is not written yet; everything marked **external** cannot be
completed inside this repository at all.

## Current verified baseline

| Suite | Command | Result |
|---|---|---|
| 8086/DOS emulator | `cd emulator8086 && npm test` | 81/81 |
| Node execution client | `cd node && npm test` | 88/88 |
| Worker (D1 indexer + RPC) | `cd worker && npm test` | 15/15 |
| BSC contracts (Hardhat) | `cd chain && npx hardhat test` | 27/27 |
| DOS 4.01 cold boot | `npm run boot:diagnose -- <image>` | reaches the `A>` prompt |
| Dependency audit | `npm audit --audit-level=high` | node 0; chain 4 high, all build-only |

## 1. Bring the network to production quality (publishing network files to BSC)

**Done and verified**

- `DosInbox.publishArtifact` publishes a `.COM` artifact in bounded chunks with
  a content digest (Hardhat test: "publishes bounded artifact chunks with a
  content digest").
- The Worker indexes those chunks, verifies `keccak256` of the reassembled
  artifact, and can execute the verified `.COM` (Worker test: "reassembles and
  executes only verified BSC artifact chunks").
- A signed logical transaction can be published as a carrier event and the
  Worker derives state from it (carrier e2e executed against a local Hardhat
  node; the resulting envelope is a Worker regression fixture).
- The carrier wire format is pinned byte-for-byte against ethers
  (`chain/test/Carrier.test.cjs`).

**Still missing**

- A network **manifest** contract: a versioned list of artifact IDs, hashes and
  the DOS base-image commitment, anchored in one BSC transaction, so a node can
  prove it has the exact intended network state instead of a bag of chunks.
  **Done:** `NetworkManifest.sol` publishes versioned artifact lists with
  content digests, the DOS base-image commitment, the state schema and the VM
  version; superseded versions stay readable; the publisher is rotatable; and
  the MIT licence notice is stored on chain so every published copy carries
  it. Seven Hardhat tests cover it.
- Artifact **garbage collection** and supersession rules.
- DOS base-image **provenance and licensing** record. **Done as far as the
  licence allows:** `docs/base-image-license.md` records the verified upstream
  facts, and the manifest anchors the MIT notice on chain. One item stays
  open: upstream ships compiled binaries only for v1.25/v2.0 and source only
  for v4.0, so the 4.01 binary this project boots is not covered by the
  upstream MIT grant by itself. Either build from the MIT-licensed v4.0
  source, or tie the 4.01 binary's provenance to an MIT-covered artifact.
- Durable node state: the local chain is in-memory, and the Worker's D1 state is
  rebuildable but not yet checkpointed against an anchored snapshot.

**Can be done now:** the manifest contract, its tests, and the relayer that
publishes it. This does not need external parties.

**Done since the first draft of this plan:** `chain/contracts/NetworkManifest.sol`
publishes versioned artifact lists with content digests, the DOS base-image
commitment, the state schema and the VM version; superseded versions stay
readable; the publisher is rotatable. It is covered by seven Hardhat tests,
and `chain/scripts/publish-manifest.cjs` was executed against a local node:
the script recomputes every digest from the local files and refuses to publish
if it disagrees with the manifest.

## 2. Bridges to BNB and Base

**Now implemented and executed (contract + relayer level).**

`chain/contracts/BcosBridge.sol` is deployable unchanged on BSC, Base and BCOS:

- **Source of truth.** Each direction's authority is the opposite chain's
  finalized block: a release must name the source block hash and the log index
  inside it, and the source chain ID must match the configured remote chain.
- **Secret.** One secret seed derives the validator key pair. Only the public
  key is deployed on both chains; the secret never enters a contract or a
  transaction. The relayer signs the message digest and the destination
  contract verifies it with `ecrecover`.
- **Recording in the opposite chain.** The consumed message identity
  `(sourceChainId, sourceBlockHash, sourceLogIndex, destinationNonce)` and the
  inbound nonce are both stored on the destination chain, so a replay or an
  out-of-order message is rejected.

Verified by 10 Hardhat tests (wrong validator, tampered message, wrong source
chain, replay, out-of-order nonce, zero amount, zero recipient, deposit path)
and by `chain/scripts/e2e-bridge.cjs`, which was executed against a local
Hardhat node: deposit → relayer signs → release → recipient receives the
tokens. `chain/scripts/bridge-relayer.cjs` performs the same release against a
remote RPC and refuses to sign if the recovered address does not match the
deployed validator.

**Still missing**

- Real finality checking: the relayer must only submit messages for finalized
  source blocks, and the contract currently trusts the validator's signature
  for that claim. A light-client or validity-proof verifier is the production
  answer; a multisig/committee is the cheaper one and is a trust decision.
- Liquidity model for the release side (who seeds the destination contract).
- Deployment on BSC testnet and Base, and a continuously running relayer.
- Economic parameters (fees, limits, rate limits) and an incident playbook.

**What cannot be done here:** fund and deploy the contracts, keep a relayer
running, or observe production finality.

## 3. Security audit

**An audit cannot be performed by this repository.** A meaningful audit needs
independent reviewers, a scope document, and a signed report.

**What can be done now (pre-audit hardening, not an audit):**

- A written threat model covering the trust boundaries that already exist:
  the wallet-key boundary in the carrier path, the relayer operator key, the
  free-tier Worker limits, and the reorg window.
- Property-based and invariant tests over the state machine, transaction
  decoding, carrier encoding and the Worker replay logic.
- A dependency audit (`npm audit`) plus a pinfile policy. **Done:** node and
  worker report 0 vulnerabilities; the chain package's 4 high advisories are
  confined to build-only devDependencies (`ws` via ethers, `tmp` via solc) and
  are tracked rather than force-fixed.
- Fuzz targets for the transaction decoder and the carrier calldata decoder.
  **Done:** `node/test/fuzz.test.js` runs a deterministic xorshift campaign over
  the carrier encoder/decoder (round-trip for every length 1..200, truncation,
  selector mutation) and asserts the transaction decoder only ever throws
  `TransactionDecodeError`.

**Needed for the real audit:** a frozen commit, a scope document, a bug-bounty
or disclosure process, and a published report. Everything above should be
finished before inviting reviewers, because an audit of moving code is wasted
effort.

## 4. Several free RPC endpoints

**Runnable today:** the Node RPC via Docker (`docker compose up --build`) and
the Cloudflare Worker (`worker/wrangler.toml`). The Worker now caches reads,
rotates BSC RPC endpoints and keeps a small request budget.

**Cannot be done from here:** registering the chain in wallet catalogues, or
running third-party operator nodes. What *can* be done now is to remove every
excuse for an operator to run one:

- One-command image and compose file, with a documented environment contract.
  **Done:** `operator/README.md` documents the environment contract and the
  one-line `docker run`.
- A deploy template for the platforms in the project notes (Deno Deploy,
  Vercel/Neon, Supabase Edge, VPS + Cloudflare Tunnel) — each is a thin adapter
  over the same JSON-RPC handler. **Done:** `operator/deno-deploy.md`,
  `operator/vercel-neon.md`, `operator/supabase-edge.md`,
  `operator/cloudflare-tunnel.md`.
- A public node status page that polls a list of known endpoints and reports
  `eth_chainId` plus latency, so operators can see uptime and users can pick a
  healthy mirror. **Done:** `operator/status-page.html`, which treats an
  endpoint as healthy only when it answers `0x8086` (32902).
- A machine-readable `spec/eip155-32902.json` chain-list entry (already written,
  still needs a real public RPC URL before it can be submitted upstream).

## Recommended order

1. ~~Bridge finality verifier~~ — the *mechanism* now exists: a source
   checkpoint must be anchored on the destination chain and buried under
   `finalityConfirmations` blocks there. What remains is replacing the
   committee that signs the anchor with a light client or a validity proof
   (goal 2).
2. ~~Manifest contract + network snapshot anchoring~~ — **done**
   (`NetworkManifest.sol`, 7 tests, `publish-manifest.cjs` executed).
3. ~~Threat model, fuzzing, invariants, dependency pinning~~ — **done** as
   preparation (`THREAT_MODEL.md`, `node/test/fuzz.test.js`, audit recorded).
   A real external audit is still required and cannot be done here.
4. ~~Operator templates and the status page~~ — **done** (`operator/`).
5. Only now: real BSC/Base deployments, external audit, wallet listing, and
   the USDT funding described in `LAUNCH_RUNBOOK.md`.
