// Drains the queue of logical transactions of the public endpoint into the
// settlement chain.
//
// A wallet sends a signed envelope of chain 32902 to the worker with
// `eth_sendRawTransaction`. The worker never holds a key: it checks the
// envelope and stores it. This relayer takes the signed bytes from the queue
// and publishes them through `DosInbox.submitTransaction` on BSC, paying the
// gas. When the carrier transaction is finalized, the indexer of the worker
// derives the logical block and the wallet sees its transaction in the
// history of 32902.
//
//   DEPLOYER_PRIVATE_KEY  the key that pays the gas on BSC mainnet (required)
//   BCOS_RPC_URL          the endpoint of the logical chain
//   DOS_INBOX_ADDRESS     the inbox of the settlement chain
//   BSC_MAINNET_RPC_URL   the endpoint of BSC mainnet
//   BCOS_RELAYER_LIMIT    the most transactions of one run, default 5
//   BCOS_RELAYER_WATCH    "1" to keep running and poll the queue every
//                         BCOS_RELAYER_INTERVAL seconds (default 10)
//   BCOS_RELAYER_INTERVAL the poll interval in seconds, default 10
//
// Usage:
//   node chain/scripts/relay-raw-transactions.mjs --dry-run
//   node chain/scripts/relay-raw-transactions.mjs
//
// The script is a relayer, not a signer of logical transactions: it publishes
// the exact envelope that the wallet signed. A logical transaction stays in
// the queue until the worker derives it; the same envelope published twice
// produces one canonical occurrence and costs the relayer a second BSC fee,
// so the queue is checked before each submit.
import { ethers } from "ethers";

const BCOS_RPC = process.env.BCOS_RPC_URL ?? "https://8086.sementsulms.workers.dev";
const BSC_RPC = process.env.BSC_MAINNET_RPC_URL ?? "https://bsc-dataseed.binance.org";
const INBOX = process.env.DOS_INBOX_ADDRESS ?? "0x7678891dabd35E3ce41814702DA2AcFF49accF8C";
const LIMIT = Number(process.env.BCOS_RELAYER_LIMIT ?? "5");
const WATCH = process.env.BCOS_RELAYER_WATCH === "1";
const INTERVAL_SECONDS = Number(process.env.BCOS_RELAYER_INTERVAL ?? "10");
const dryRun = process.argv.includes("--dry-run");

const privateKey = process.env.DEPLOYER_PRIVATE_KEY;
if (!privateKey) throw new Error("Set DEPLOYER_PRIVATE_KEY: the key that pays the gas on BSC.");
if (!/^0x[0-9a-fA-F]{64}$/.test(privateKey)) throw new Error("DEPLOYER_PRIVATE_KEY must be a 32-byte hex key.");
if (!Number.isSafeInteger(LIMIT) || LIMIT < 1 || LIMIT > 100) {
  throw new Error("BCOS_RELAYER_LIMIT must be an integer from 1 to 100.");
}
if (!Number.isSafeInteger(INTERVAL_SECONDS) || INTERVAL_SECONDS < 1) {
  throw new Error("BCOS_RELAYER_INTERVAL must be a positive integer.");
}

const provider = new ethers.JsonRpcProvider(BSC_RPC, 56, { staticNetwork: true });
const wallet = new ethers.Wallet(privateKey, provider);
const inbox = new ethers.Contract(INBOX, [
  "function submitTransaction(bytes envelope) returns (bytes32)",
  "event DosTransaction(bytes32 indexed logicalTransactionHash, address indexed sender, bytes envelope)",
], wallet);

async function rpc(method, params) {
  const response = await fetch(BCOS_RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const payload = await response.json();
  if (payload.error !== undefined) {
    throw new Error(`${method} of the logical chain failed: ${payload.error.message}`);
  }
  return payload.result;
}

async function drainOnce() {
  const queue = await rpc("bcos_getPendingTransactions", { limit: LIMIT });
  const transactions = queue.transactions ?? [];
  console.log("queued:", transactions.length);
  if (transactions.length === 0) return 0;
  let drained = 0;
  for (const entry of transactions) {
    const stillPending = await rpc("bcos_getPendingTransactions", { limit: 1000 });
    if (!stillPending.transactions.some((item) => item.hash === entry.hash)) {
      console.log("skip", entry.hash, "- the chain derived it already");
      continue;
    }
    const envelope = ethers.getBytes(entry.envelope);
    if (ethers.keccak256(envelope) !== entry.hash) {
      throw new Error(`The envelope of ${entry.hash} does not match its hash.`);
    }
    if (dryRun) {
      console.log("would submit", entry.hash, "from", entry.from, "to", entry.to, "envelope bytes", envelope.length);
      continue;
    }
    const transaction = await inbox.submitTransaction(envelope);
    console.log("submitted", entry.hash, "-> BSC tx", transaction.hash);
    const receipt = await transaction.wait();
    if (receipt === null || receipt.status !== 1) {
      throw new Error(`The carrier of ${entry.hash} failed on BSC.`);
    }
    console.log("carrier confirmed", receipt.hash, "block", receipt.blockNumber);
    drained += 1;
  }
  return drained;
}

async function main() {
  console.log("logical endpoint:", BCOS_RPC);
  console.log("settlement:", BSC_RPC, "| payer:", wallet.address);
  if (!WATCH) {
    await drainOnce();
    return;
  }
  console.log(`watching the queue every ${INTERVAL_SECONDS} seconds; stop with Ctrl+C`);
  for (;;) {
    try {
      await drainOnce();
    } catch (error) {
      console.error("relay run failed:", error instanceof Error ? error.message : error);
    }
    await new Promise((resolve) => setTimeout(resolve, INTERVAL_SECONDS * 1_000));
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
