# BCOS / Chain ID 32902: target network architecture

## Status and scope

This file records the implementation direction after the owner chose to retain
the DOS/8086 execution layer. It is a design baseline, not a claim that BCOS is
already a live chain, an EVM implementation, or a secure bridge.

The current repository is a prototype: the Node package has an in-memory local
chain and an EVM-shaped subset of JSON-RPC that executes DOS `.COM` programs;
the Worker indexes confirmed `DosInbox` events and can replay only a limited
transaction subset. Neither component currently implements distributed
consensus, peer-to-peer propagation, durable canonical state, full EVM
execution, or a token bridge. The DOS inbox on BSC is a data-publication
contract, not a bridge.

## Product model

Use BNB Smart Chain as the settlement/data-availability network and BCOS as a
separate logical execution network, with logical chain ID `32902`. The owner
clarified that the DOS/8086 runtime is the only contract runtime and contracts
are DOS `.COM` programs; do not add EVM bytecode execution unless this product
decision changes. The requested MetaMask support therefore means, at most, a
wallet-compatible signing/broadcast/read API for BCOS-native transactions.
It cannot provide ordinary Solidity contract or EVM dapp compatibility. DOS
`.COM` code is not EVM bytecode, and accepting `eth_*` JSON-RPC method names
does not change that.

The owner also requested the MS-DOS 4.01 core. The checked-in emulator is not
that core: it is a limited 8086 subset plus a `.COM`/PSP loader and read-only
FAT12 parser. It boots a supplied image to a DOS prompt, but the image itself
is not committed here, and the licence basis for publishing it is recorded in
`docs/base-image-license.md`: Microsoft released the MS-DOS source under the
MIT license, which permits commercial use and redistribution provided the
copyright and permission notice travel with every copy. `NetworkManifest`
therefore stores that notice on chain next to the artifact commitments, and
the publish script refuses to publish without it. Upstream ships compiled
binaries only for v1.25/v2.0 and source only for v4.0, so publishing the
4.01 binary requires either building from the MIT-licensed v4.0 source or
tying the binary's provenance to an MIT-covered artifact.

## Ordering, mempool, and settlement

BCOS has its own logical mempool and transaction ordering. It cannot literally
share BSC's mempool: the networks have different transaction formats, signers,
nonces, fees, validators and consensus. A BCOS batch/carrier submitted to BSC
will enter BSC's mempool as a BSC transaction; that does not make the underlying
BCOS transactions BSC transactions.

The canonical BCOS order must be derived from finalized BSC settlement data (or
from a specified sequencer whose batches are committed there). Every node must
verify the same ordered signed envelopes, logical nonces, execution results,
receipts, state commitments and protocol version. Duplicate envelopes,
conflicting nonces, invalid transactions and reorged/unfinalized carrier logs
must not mutate canonical state. A node's local RPC/mempool state is provisional
until its carrier data is finalized under the configured BSC confirmation and
reorg policy.

No batching/sequencer economics or fee conversion has yet been selected. Until
those are specified, the project must not promise lower end-user fees than BSC;
assembly code size alone does not determine execution, settlement, RPC, or data
availability cost.

## Bridge safety model

Bridge transfers are a separate protocol and must not be built by trusting an
RPC response, a relayer's claim, an unfinalized BSC event, or a user-supplied
transaction hash.

1. **Deposit BSC → BCOS:** lock an explicitly supported asset in a BSC bridge
   contract; wait for BSC finality; verify the BSC header and receipt/log proof
   on BCOS; check the bridge address, event signature, token, amount, recipient,
   source chain, and unique deposit ID; then mint/credit once.
2. **Withdrawal BCOS → BSC:** debit/burn or escrow the logical asset and record
   a domain-separated withdrawal ID; wait for BCOS finality; on BSC verify a
   validity proof or a finalized BCOS header plus receipt/state proof against a
   consensus-verified light client; then release once.
3. Enforce replay protection, exact token allowlists, checked amount conversion,
   immutable chain/contract domains, per-asset limits, pause/emergency controls
   that cannot authorize arbitrary withdrawals, and monitored upgrade delays.
   Tests must include forged proofs, wrong chain/contract, duplicate IDs,
   reorgs, malformed encodings, rounding, paused state, and concurrent claims.

The BCOS consensus/finality mechanism and proof format are not implemented yet,
so a production-safe BCOS → BSC release verifier cannot be implemented yet.
Choosing a multisig/committee instead of a light client or validity proof is a
material trust assumption that must be explicitly approved and disclosed.

## RPC and node-operator model

Separate the peer/consensus service, execution client, durable state/indexer,
and public JSON-RPC gateway. A third party should be able to run a node from a
versioned genesis/protocol configuration, independently sync BSC settlement
data, verify it, rebuild state, and serve the same canonical chain without
trusting the project's hosted RPC.

Public RPC is a gateway, not a validator. Ship conservative defaults:
loopback-only administration/Engine endpoints; public read endpoints behind
TLS and configurable quotas; separately authenticated operator/Engine APIs;
bounded request bodies, batches, response sizes, concurrency, execution gas and
timeouts; strict JSON-RPC validation; per-IP/API-key rate limits; CORS allowlists
and metrics. Do not expose signing keys or accept a remote RPC caller's claim
that a transaction is valid. Validate chain ID, signature, nonce, intrinsic
gas, fee limits, balance, bytecode size, and VM rules before enqueueing.

MetaMask native-transaction support requires a well-defined signed BCOS
transaction envelope, `eth_chainId`, nonce/balance queries, raw transaction
submission, pending/latest semantics, receipts/logs, and canonical reorg
behavior. It is only wallet/RPC interoperability, not EVM compatibility:
`eth_call` for `.COM` programs needs a documented BCOS-specific call convention,
and ordinary EVM bytecode/dapps must be rejected rather than misexecuted.
Validate the custom-network flow with MetaMask and external signing fixtures
before advertising it.

## Incremental implementation gates

1. **Protocol decisions and tests:** freeze chain ID, settlement order,
   finality, canonical DOS transaction envelope, `.COM` loading/termination
   rules, MS-DOS 4.01 image provenance, gas/fee accounting, and storage
   commitments; publish golden vectors.
2. **Deterministic DOS execution:** boot a verified DOS 4.01 image in a bounded
   deterministic x86/BIOS environment, preserve transaction-level rollback,
   and test DOS process lifecycle, supported instructions, device/INT boundaries,
   memory isolation, and gas/instruction/CPU limits.
3. **Canonical chain/state:** replace the ephemeral single-transaction local
   chain with an ordered, durable, reorg-aware logical chain and replayable
   state commitments; independently verify every carrier envelope.
4. **Node/RPC:** add a transaction pool, deterministic ordering, sync/replay,
   peer protocol and safe configurable RPC; test node-to-node state agreement,
   restart recovery, spam controls, and MetaMask native-transaction behavior.
5. **Bridge testnet:** only after chain finality and proof verification exist,
   deploy audited testnet contracts and verify end-to-end deposits/withdrawals
   under adversarial/reorg tests. Never wire real-value release to an
   unverified RPC or unaudited committee.
6. **Production gate:** external security audit, independent implementation
   review, fuzzing, invariant testing, testnet soak, incident/recovery drills,
   and documented key/upgrade governance. No software can honestly promise
   "no vulnerabilities"; these measures reduce risk but do not eliminate it.

## Current test observation

Two user-supplied images have been examined. `Dos4.01.img` has a valid FAT12
BPB for 2,880 sectors and the three DOS filenames. The initial 8086 bugs included
D3 shifts ignoring `CL`, Group-1 memory displacement being consumed after the
immediate, CMP/SUB direction errors for memory destinations, missing
accumulator-immediate ALU forms, missing `TEST AX,imm`, missing far RET with
immediate, and BIOS INT 13h rejecting/wrapping a segment crossing that DOS expects.
The latest bounded diagnostic of `Dos4.01.img` now passes past relocation,
equipment/configuration and device initialisation, prints `Bad or missing \CONFIG.SYS`,
`Error in CONFIG.SYS line 0`, `Current date is Thu 01-01-2026`, the date/time
prompt, `Microsoft(R) MS-DOS(R) Version 4.01` banner, and repeated `A>` prompts.
Thus this supported image cold-boots to a usable DOS prompt with the deterministic
XLAT, BOS drive-parameter/change-line, timer/keyboard and BDA paths added in this
session. It does not prove end-user Bridge finality or production network
deployment.

The BIOS now also fills the drive parameter table at 0040:007E with the real
geometry (type, flags, cylinders, sectors per track, heads, total sectors) and
the DPT pointers at 0000:0070 and 0000:0072, because MS-DOS reads them to
relocate the kernel. INT 13h AH=02h and AH=03h walk the CHS order (sector, then
head, then cylinder) instead of transferring linearly by LBA, which corrupted
every multi-sector transfer that crossed a track boundary.

The owner-supplied `4.IMA` and `dd/40.img` are genuine MS-DOS 4.00
distribution disks (360 K, 5.25" double density, OEM `MSDOS4.0`, media 0xFD,
2 sectors per cluster). The 4.00 and 4.01 boot sectors are byte-identical
(387 of 413 bytes in 0x03..0x1A0), so the loader algorithm is the same: it
computes the first root-directory sector as `reserved + FATs * sectorsPerFat`,
verifies the first 11 bytes of the root directory against an embedded template
(`IO      SYS`) and jumps to `7000:0000`, where the IO.SYS bootstrap computes
the kernel load address.

The remaining defect is located. The IO.SYS bootstrap issues the INT 13h read that
loads MSDOS.SYS into segment `0x0957` (physical `0x9570`, 74 sectors, LBA
78..151), which is correct: the 37,888-byte kernel fits below the 640 K DOS
area. The module that later executes at segment `0x0457` is a different image,
and its patch copy (`REP MOVSW`, 4,161 bytes, `0x0457:0x3690` to
`0x9C12:0x3690`) reads physical `0x7C00`, where the stale boot sector still
sits. The runtime copy of SYSINIT at `0x9C12:0000` is byte-identical to
`IO.SYS` at file offset `0x434F` at offsets `0x0000` and `0x0F64`, but at
`0x3686` it holds a boot-sector image instead of the expected code
(`50 2e a1 6d 0b e8 05 de ...`). The following `call 0x3686` therefore lands
in the embedded BPB table (the `10/84` date string plus the 360 K BPB) instead
of code.

Two facts narrow the cause further. The 4.00 and 4.01 boot sectors are
byte-identical in their code and differ only in the BPB, the OEM name and the
volume label, and no 32-bit opcodes (`0x66`, `0x60`, `0x61`, `0x0F`) execute in
either boot. The loader's segment arithmetic is also correct: the kernel load
segment is `0x0957` for the 4.00 image and `0x0958` for the 4.01 image, and
that single paragraph follows from `IO.SYS` being 16 bytes smaller in the 4.00
image, because `(33321 - 17231) / 16 = 1006` paragraphs against
`(33337 - 17231) / 16 = 1007`. A watchpoint confirms the loader receives the
right BPB in both images: the loader data block holds sectors per cluster
`0x02` against `0x01`, total sectors `0x02D0` against `0x0B40`, sectors per
FAT `0x02` against `0x09`, sectors per track `0x09` against `0x12` and the
media byte `0xFD` against `0xF0`.

The remaining difference is where the loader places `IO.SYS`. The SYSINIT
patch copy reads one byte from the relocation area: physical `0x7C06` in the
4.01 image and physical `0x7BF6` in the 4.00 image. In the 4.01 image that
address holds `0x50`, the correct `IO.SYS` byte, because the disk read of
`IO.SYS` reaches `0x7C00` and overwrites the boot sector with real `IO.SYS`
content. In the 4.00 image the same read stops short of `0x7C00`, so the
address still holds `0x91`, a byte of the stale boot sector, and the corrupted
byte is copied into SYSINIT, after which the relative `call 0x3686` lands in
the embedded BPB table instead of code. Padding `IO.SYS` by 512 bytes does not
change this, because the destination is derived from the BPB and not from the
file size.

The conclusion is that this 360 K MS-DOS 4.00 image is not self-consistent
with the layout its own loader computes, while the 1.44 M MS-DOS 4.01 image is.
That is a property of the supplied artifact, not of the emulator, and it is
why the network base image stays `Dos4.01.img` while a licence-clean MS-DOS
4.00 is produced from the MIT sources, where the loader, `IO.SYS` and the BPB
come from one tree.

One emulator deviation remains open and is recorded here because it is a real
specification error with a measured effect. INT 13h AH=15h defines only AH
(00h = no device, 01h = floppy without change line, 02h = floppy with change
line, 03h = fixed disk); some BIOSes also return the floppy type in DL, and
MS-DOS then takes that value for a drive number and reads from a drive that
does not exist, so DL must keep the drive number. The implementation follows
that rule.

With that in place the remaining difference is measured directly. The MS-DOS
4.00 loader reads `IO.SYS` cluster by cluster from LBA 16 upwards, two sectors
at a time, and stops at LBA 71: 57 of the 66 sectors reach memory, and the
file tail that holds the SYSINIT patch block is never loaded, so the pattern
`IO.SYS[0x79C5..0x79E5]` is not present anywhere in low memory. The 4.01
loader reads 65 of 66 sectors and the same pattern is present at physical
`0x7BE6`. The SYSINIT patch copy then reads one byte from that area: at
`0x7C06` in the 4.01 image it is the correct `0x50`, at `0x7BF6` in the 4.00
image it is `0x91`, a byte of the stale boot sector, and the corrupted byte is
copied into SYSINIT, after which the relative `call 0x3686` lands in the
embedded BPB table instead of code. The loader's own data block holds the
correct BPB in both images, so the early stop is internal to the 4.00 loader
and not caused by a wrong value from the emulator. The same early stop
happens in the MS-DOS 4.00 image rebuilt from the MIT sources, byte for byte,
so it is a property of that loader with the 360 K geometry.

That property disappears on the 1.44 M geometry. The MS-DOS 4.00 system files
(`IO.SYS`, `MSDOS.SYS`, `COMMAND.COM`) assembled into a 1.44 M image boot to
the prompt and print `Microsoft(R) MS-DOS(R) Version 4.00`, which makes the
MIT-sourced MS-DOS 4.00 the licence-clean base image of the network. The
published base image is therefore `msdos4-144.img`, built from the MIT
sources by the owner and laid out on a 1.44 M floppy, while `Dos4.01.img`
remains the regression reference. No claim is made about booting the 360 K
MS-DOS 4.00 image, whose loader stops after 56 of the 66 sectors of `IO.SYS`.

BIOS INT 13h AH=08h now reports the real drive type in `BL` (0x01 for a 360 K
5.25" disk, 0x04 for 1.44 M) instead of a hard-coded 1.44 M value, together
with the matching cylinders, sectors per track and heads.
`msdos4m.img` has 1,440 physical sectors while its BPB
declares a 720-sector FAT volume. Its 720-sector tail is padding (40,960 zero
bytes followed by 327,680 `0xF6` bytes); an explicit `allowTrailingSectors`
option now models that distinction while keeping FAT bounds at 720 sectors and
BIOS geometry at 1,440. The declared volume has `IO.SYS`/`MSDOS.SYS` but no root
`COMMAND.COM`.

With that image, the rebuilt CPU/BIOS reads root/data sectors and reaches
`CS:IP=0800:7BFC`, physical `0xFBFC`, with bytes `C7 EF 00 F0`. ModRM `EF` is
mod=3, extension `/5`, rm=7. This is an invalid `C7` encoding: `MOV r/m16,imm16`
allows only `/0`. The current decoder supports `/0` in mod=0,1,2,3 modes and
tests direct, BP+disp8, BX+disp16, and register operands plus invalid extensions.
The trace shows execution entering a zero/data region before this invalid byte;
it does not justify implementing `/5` or changing C7 decoding. At the exception,
`CX=0x0800` and `SI=DI=0x7E00` are initial REP transfer values, not proof that a
copy completed; completed `REP MOVSW` would decrement CX to zero and advance
SI/DI. The unresolved issue is the preceding startup/control-flow or
image/runtime mapping, not a missing C7 addressing mode. Neither image has yet
booted DOS to a usable prompt.
Port opcodes currently use an isolated zero-initialized byte bank; PIT/8259/FDC
hardware semantics and scheduled INT 08h/1Ch delivery are not implemented, so
hardware polling can still prevent deterministic DOS startup.

The accidental overwrite of `emulator8086/src/cpu.ts` was restored from the
tracked Git version before the implementation work below. The CPU now fixes relative branches and arithmetic flags, variable-count shifts,
memory operand direction/displacement decoding, group-3/group-4/group-5,
accumulator immediate ALU, TEST accumulator immediate, far RET with immediate,
string and I/O instructions, JCXZ, software INT/IRET via the IVT, and
deterministic BIOS boundaries. BIOS host services are now used only while their IVT
entries still point at installed F000 stubs; a guest hook can chain to the original
BIOS stub, with returned CF/ZF copied into the saved interrupt frame before IRET.
BIOS INT 12h reads BDA conventional memory at 0040:0013; INT 11h reports an
equipment word; INT 13h wraps DMA offsets; INT 14h reports serial-ready status;
INT 15h AH=C0h returns an AT configuration pointer; INT 17h reports printer-ready
status; INT 1Ah provides deterministic clock/date values; INT 08h increments the
BDA system tick count. `Cpu8086#setHardwareInterrupt` schedules quantized vector
delivery by executed-instruction count. INT 13h AH=08h now distinguishes the floppy
boot drive from a hard-disk drive number, AH=15h reports no change-line on the
floppy, INT 25h performs deterministic absolute-sector reads, and multi-sector
INT 13h reads wrap exactly as expected by the boot code. The emulator passes 81
tests; `node` passes 83 tests; Worker passes 15 tests; the Hardhat package passes
6 tests, including a replay regression
that deduplicates the same signed envelope published by multiple BSC carriers.
The `npm run boot:diagnose -- <image> --allow-trailing-sectors --steps N`
runner reproduces image geometry, IVT/port call counts, hot PCs, recent bytes,
and bounded boot failures from the current source build.
The chain/Hardhat tests were previously unverified: installing its dependencies
failed with `spawn EPERM`. That is resolved — `chain/` now installs and its six
tests pass. No bridge or production deployment was performed.

## Agent and integration surface

The repository now carries the machine-readable surface that bots and coding
agents need, without claiming any of it is audited or production-ready:

- `AGENTS.md` — build/test/diagnostic commands, the DOS/8086 execution rules,
  and the network protocol constraints an agent must not violate.
- `llms.txt` — short protocol index (chain ID, runtime, entry points, schemas).
- `COM_ABI.md` — the `.COM` ABI: PSP layout, the 108-byte `AH=05h` context
  record, the `AH=0Ch` chain-ID word, and the full `AH=01h..0Ch` syscall table.
- `spec/abi.json` and `spec/envelope.schema.json` — machine-readable
  `DosInbox` ABI and signed-envelope schema.
- `examples/counter-com/` — assembler source, a compiled `.COM`, and a note on
  the storage-write/read sequence.
- `emulator8086/scripts/run-com.mjs` — JSON-in/JSON-out `.COM` runner that
  returns `status`, `stepsUsed`, `returnDataHex`, `stateDiff` and `error`.
- `emulator8086/scripts/mcp-server.mjs` — local MCP server exposing
  `simulate_com_tx` and `diagnose_dos_image`.
- `examples/arb-bot/arb-bot.mjs` — reference bot that reads pool reserves through
  `eth_getStorageAt`, prices the trade with the same constant-product math, and
  reports profit without touching a private key.

Two interoperability defects were found and fixed while wiring the bot:
`eth_getStorageAt` rejected the padded 32-byte slot that ethers/viem/MetaMask
send (both Node and Worker now accept the quantity and the word form), and the
Worker indexer now rotates to `BSC_RPC_FALLBACK_URLS` when the primary BSC
endpoint fails. Worker read methods are cached in-isolate for 2 s and in the
edge Cache API for 3 s, to stay inside the free-tier D1 read budget.

### Carrier path and the wallet-key boundary

The BSC mempool is not a source of truth for BCOS order, and a wallet secret
must never reach a public `.COM`. The implemented separation is:

1. The user signs the **logical** transaction locally (chain ID 32902). The
   private key never leaves the wallet and is never an argument to any
   contract call.
2. A relayer operator signs a **carrier** transaction on BSC that calls
   `DosInbox.submitTransaction(bytes)` with the signed logical envelope. The
   operator pays the BSC gas; the operator key is separate from the user key.
3. `node/src/carrier.ts` implements the wire format: the logical hash is
   `keccak256(envelope)`, the calldata uses the standard `f(bytes)` ABI
   layout, and a decoder lets an operator confirm what a carrier publishes
   before paying for it.
4. The Worker verifies `keccak256(envelope) === logicalTransactionHash` for
   every `DosTransaction` event before deriving any state, and canonicalizes
   duplicates to the first finalized occurrence.
5. `chain/scripts/submit-carrier.cjs` performs the publication on BSC testnet
   and refuses to run outside it.

A logical transaction becomes canonical only when its carrier block is
finalized under the configured confirmation policy. Until then the node's view
is provisional, and the Worker already rewinds to the last common checkpoint
if a reorg changes a canonical block hash.

The chain/Hardhat package is now installable and its tests run in this
environment (previously blocked by `spawn EPERM`), so the contract side is no
longer unverified. `chain/test/Carrier.test.cjs` pins the Node carrier encoder
against the ethers ABI encoder byte for byte, and against the `DosTransaction`
event hash. `chain/scripts/e2e-carrier.cjs` was executed against a local
Hardhat node and produced a carrier event whose logical hash equals the wallet
signed envelope hash for chain ID 32902; that exact envelope is now a Worker
regression fixture that runs through `decodeInboxEvent` and `deriveInboxState`.
The BSC testnet itself was not contacted from this environment.

## Bridge implementation status

`chain/contracts/BcosBridge.sol` implements the symmetric bridge model in one
deployable contract:

- the source of truth for each direction is the opposite chain's finalized
  block, named by `(sourceChainId, sourceBlockHash, sourceLogIndex)`;
- one secret seed derives a validator key pair, and only the public key is
  deployed on both chains; the secret never enters a contract or a transaction;
- the destination chain records the consumed message identity and the inbound
  nonce, so a replay or an out-of-order message is rejected;
- the digest is chain-bound (both local and remote chain IDs are hashed in), so
  a signature for one deployment cannot be replayed against another.

Verified by ten Hardhat tests and by `chain/scripts/e2e-bridge.cjs`, executed
against a local Hardhat node: deposit, validator signature, release, funds
delivered. `chain/scripts/bridge-relayer.cjs` performs the release against a
remote RPC and refuses to sign when the recovered address does not match the
deployed validator. `spec/bridge-message.schema.json` documents the message
format.

The remaining correctness gap is explicit: the contract trusts the validator
signature for the claim that the source block was finalized. A light-client or
validity-proof verifier is the production answer; a multisig or committee is the
cheaper one and is a trust decision that must be approved and disclosed.

## Additional requirements from the supplied project notes

- **Permissionless deployment is for DOS `.COM` only.** Each deployment still
  needs bounded bytecode size, deterministic PSP/runtime setup, versioned
  syscalls, atomic state rollback, fee/gas charging, and receipts. `StateManager`
  now exposes a deterministic state-root commitment over accounts, balances,
  code and storage, but the live chain still does not publish or verify that root
  as part of a consensus block. An open
  `POOL.COM` example is not sufficient until a real FASM build, deployment,
  and end-to-end test succeeds.
- **DEX integration:** standard Uniswap-V2-compatible event topics and ABI
  encodings (`PairCreated`, `Swap`, `Sync`, `Mint`, `Burn`, plus token
  `Transfer`/`Approval`) make logs parseable, but do not guarantee automatic
  listing in 1inch/OpenOcean/ParaSwap/DexScreener/GeckoTerminal. Those services
  must explicitly support Chain ID 32902 and the non-EVM `.COM` execution model.
- **Bridge options must be separated by trust level.** The baseline is
  proof-verified lock/mint or burn/unlock after finality. An instant-liquidity
  intent bridge is a separate custodial/credit product: a market maker pays
  early from its own reserves and carries solvency, pricing, and counterparty
  risk. An arbitrary-message bridge has the same proof/finality requirement as
  asset messages. Permissionless bridge deployment does not make a bridge
  trustless or safe by itself.
- **RPC sourcing:** external BSC RPCs can return public logs/blocks, but are
  rate-limited and may censor, lag, or disagree during reorgs. Independently
  runnable BCOS nodes must verify the BSC chain ID, configured inbox address,
  finalized canonical block hashes, event topics/encoding, and transaction
  proofs rather than treating one provider's response as consensus.
- **Economics are hypotheses, not launch parameters.** The suggested 5–10 bps
  pool fee, $0.0001–$0.0005 logical gas, and 50–100 transaction batch size
  require measured workload, BSC fee/data costs, sequencer overhead, and demand.
  Do not promise a lower fee or profitability until instrumented benchmarks and
  adversarial spam tests support it.

### Security-note corrections against the current INT 60h code

The supplied security note correctly highlights Checks-Effects-Interactions,
cross-contract reentrancy through `AH=09h`, and replay-domain separation. The
current implementation details differ in two material points:

- `AH=06h` reads the 20-byte recipient from `DS:SI` and the 32-byte big-endian
  amount from memory at `DS:DX`; `DX` is a pointer, not the 16-bit amount. It
  transfers the native BCOS balance only. A wrapped-token bridge still needs a
  token `.COM` contract and an explicitly tested mint/burn ABI. A regression
  test now covers a `10^18`-wei transfer through this pointer convention.
- The current `AH=05h` context record contains sender, origin, value, block,
  timestamp, and contract address, but not chain ID. A bridge signature domain
  must therefore embed the configured chain ID or use a separately versioned
  context ABI; never assume `AH=05h` already supplies it. As an opt-in
  alternative, `AH=0Ch` writes the chain ID `32902` as a 32-byte big-endian word
  without changing the legacy `AH=05h` record.

Bridge contracts must check the carry flag after every fallible syscall, mark
deposit/withdrawal IDs spent before external calls, and test nested-call rollback.
The current INT 60h runtime additionally rejects an AH=09h cross-contract call
whose target already appears in the executing contract chain, so direct and
A→B→A re-entrant calls fail with carry set rather than re-entering the contract.
On BSC, a pause and delayed upgrades are defense-in-depth, not substitutes for a
verified BCOS finality proof. Any relayer-signature fallback must publish its
validator set, threshold, rotation, slashing, key-custody, and loss assumptions.
