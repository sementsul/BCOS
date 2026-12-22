// Moves the native asset of chain 32902 to an account, so a bot can trade.
//
// The logical chain has no faucet and no EVM bridge for the native asset: the
// supply lives in the genesis of the replay and moves by signed envelopes.
// This script signs a native transfer from the owner of the genesis to the
// account and submits it the way a wallet does:
//
//   wallet -> eth_sendRawTransaction -> queue -> relayer -> DosInbox -> BSC
//          -> indexer -> logical block
//
// The account of the recipient must already be in BCOS_LOGICAL_SIGNERS of
// the worker, otherwise the envelope is queued but the indexer leaves it out.
//
//   DEPLOYER_PRIVATE_KEY   the key of the sender (required)
//   BCOS_RPC_URL           the endpoint of the logical chain
//   FUND_TO                the recipient address (required)
//   FUND_AMOUNT            the amount in wei (required)
//   FUND_RELAY             "1" to run the relayer after the submission
//
// Usage:
//   node chain/scripts/fund-logical-account.mjs
import { ethers } from "ethers";

const BCOS_RPC = process.env.BCOS_RPC_URL ?? "https://8086.sementsulms.workers.dev";
const LOGICAL_CHAIN_ID = BigInt(process.env.DOS_LOGICAL_CHAIN_ID ?? "32902");
const to = process.env.FUND_TO;
const amount = process.env.FUND_AMOUNT === undefined ? undefined : BigInt(process.env.FUND_AMOUNT);

const privateKey = process.env.DEPLOYER_PRIVATE_KEY;
if (!privateKey) throw new Error("Set DEPLOYER_PRIVATE_KEY: the key of the sender.");
if (!to || !/^0x[0-9a-fA-F]{40}$/.test(to)) throw new Error("Set FUND_TO to the recipient address.");
if (amount === undefined || amount <= 0n) throw new Error("Set FUND_AMOUNT to a positive amount in wei.");

const wallet = new ethers.Wallet(privateKey);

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

const nonce = BigInt(await rpc("eth_getTransactionCount", [wallet.address, "latest"]));
const gasPrice = BigInt(await rpc("eth_gasPrice", []));
const priority = BigInt(await rpc("eth_maxPriorityFeePerGas", []));
const chainId = BigInt(await rpc("eth_chainId", []));
if (chainId !== LOGICAL_CHAIN_ID) {
  throw new Error(`The endpoint serves chain ${chainId}, expected ${LOGICAL_CHAIN_ID}.`);
}
const raw = await wallet.signTransaction({
  type: 2,
  chainId: LOGICAL_CHAIN_ID,
  nonce,
  to,
  value: amount,
  gasLimit: 21_000n,
  maxFeePerGas: gasPrice,
  maxPriorityFeePerGas: priority,
});
const hash = await rpc("eth_sendRawTransaction", [raw]);
console.log("from:", wallet.address, "to:", to, "amount:", amount.toString(), "wei");
console.log("queued:", hash);
console.log("the transaction becomes a logical block after the relayer publishes the envelope to BSC,");
console.log("run: DEPLOYER_PRIVATE_KEY=... node chain/scripts/relay-raw-transactions.mjs");
