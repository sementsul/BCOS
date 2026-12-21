const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { ethers } = require("hardhat");
const { withRetry } = require("./rpc-retry.cjs");

/**
 * Runs the whole bridge rehearsal on two chains:
 *
 *   1. the destination side is funded with the liquidity for the transfer;
 *   2. the user deposits on the source side;
 *   3. the relayer anchors the source block, waits for the finality depth and
 *      releases the funds on the destination side;
 *   4. both sides are read back and the balances are compared.
 *
 * Every address is taken from the environment, so the same script drives a
 * rehearsal between two testnets and a later run between two live networks.
 */
async function main() {
  const sourceRpc = process.env.REHEARSAL_SOURCE_RPC;
  const sourceBridge = process.env.REHEARSAL_SOURCE_BRIDGE;
  const sourceToken = process.env.REHEARSAL_SOURCE_TOKEN;
  const sourceKey = process.env.REHEARSAL_SOURCE_KEY;
  const destinationRpc = process.env.REHEARSAL_DESTINATION_RPC;
  const destinationBridge = process.env.REHEARSAL_DESTINATION_BRIDGE;
  const destinationToken = process.env.REHEARSAL_DESTINATION_TOKEN;
  const recipient = process.env.REHEARSAL_RECIPIENT;
  const amount = process.env.REHEARSAL_AMOUNT ?? "1000";

  const required = {
    REHEARSAL_SOURCE_RPC: sourceRpc,
    REHEARSAL_SOURCE_BRIDGE: sourceBridge,
    REHEARSAL_SOURCE_TOKEN: sourceToken,
    REHEARSAL_SOURCE_KEY: sourceKey,
    REHEARSAL_DESTINATION_RPC: destinationRpc,
    REHEARSAL_DESTINATION_BRIDGE: destinationBridge,
    REHEARSAL_DESTINATION_TOKEN: destinationToken,
    REHEARSAL_RECIPIENT: recipient,
  };
  for (const [name, value] of Object.entries(required)) {
    if (!value) {
      throw new Error(`Set ${name}.`);
    }
  }

  const source = new ethers.JsonRpcProvider(sourceRpc);
  const destination = new ethers.JsonRpcProvider(destinationRpc);
  const sourceSigner = new ethers.Wallet(sourceKey, source);
  // The same key pays for both sides, but each contract has to talk to its
  // own chain.
  const destinationSigner = new ethers.Wallet(sourceKey, destination);
  const sourceUser = await sourceSigner.getAddress();
  const destinationUser = await destinationSigner.getAddress();

  const erc20 = [
    "function balanceOf(address) view returns (uint256)",
    "function approve(address,uint256) returns (bool)",
    "function mint(address,uint256)",
  ];

  // The provider caches the transaction count, so it is read raw and passed
  // with every transaction.
  const send = async (contract, method, args, provider, owner) => {
    const nonce = Number(await provider.send("eth_getTransactionCount", [owner, "latest"]));
    const transaction = await contract[method](...args, { nonce });
    return transaction.wait();
  };

  const readBalance = async (contract, account) => {
    let balance = await contract.balanceOf(account);
    for (let attempt = 0; attempt < 10 && balance === 0n; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      balance = await contract.balanceOf(account);
    }
    return balance;
  };

  // 1. The destination side holds the liquidity for the incoming transfer.
  const destinationTokenContract = new ethers.Contract(destinationToken, erc20, destinationSigner);
  const destinationBalanceBefore = await destinationTokenContract.balanceOf(destinationBridge);
  await withRetry(
    () => send(destinationTokenContract, "mint", [destinationBridge, BigInt(amount)], destination, destinationUser),
    { label: "mint destination liquidity" },
  );
  const destinationBalance = await readBalance(destinationTokenContract, destinationBridge);
  console.log(`Liquidity on the destination side: ${destinationBalance.toString()}`);

  // 2. The user deposits on the source side.
  const sourceTokenContract = new ethers.Contract(sourceToken, erc20, sourceSigner);
  const sourceBridgeContract = new ethers.Contract(
    sourceBridge,
    ["function deposit(address,uint256) returns (uint256)", "function outboundNonce() view returns (uint256)"],
    sourceSigner,
  );
  await withRetry(
    () => send(sourceTokenContract, "approve", [sourceBridge, BigInt(amount)], source, sourceUser),
    { label: "approve" },
  );
  const receipt = await withRetry(
    () => send(sourceBridgeContract, "deposit", [recipient, BigInt(amount)], source, sourceUser),
    { label: "deposit" },
  );
  console.log(`Deposit confirmed: ${receipt.hash}`);

  // 3. The relayer anchors, waits and releases.
  const npx = process.platform === "win32" ? "npx.cmd" : "npx";
  const relayer = spawnSync(
    npx,
    ["hardhat", "run", path.join(__dirname, "bridge-relayer.cjs"), "--network", network()],
    {
      stdio: "inherit",
      env: {
        ...process.env,
        BRIDGE_DESTINATION_RPC: destinationRpc,
        BRIDGE_DESTINATION_ADDRESS: destinationBridge,
        BRIDGE_SOURCE_RPC: sourceRpc,
        BRIDGE_SOURCE_CHAIN_ID: String((await source.getNetwork()).chainId),
        BRIDGE_RECIPIENT: recipient,
        BRIDGE_TOKEN: destinationToken,
        BRIDGE_AMOUNT: amount,
        BRIDGE_DESTINATION_NONCE: process.env.BRIDGE_DESTINATION_NONCE ?? "0",
      },
      shell: process.platform === "win32",
    },
  );
  if (relayer.status !== 0) {
    throw new Error(`The relayer failed with exit code ${relayer.status}.`);
  }

  // 4. Read both sides back.
  const recipientContract = new ethers.Contract(
    destinationToken,
    ["function balanceOf(address) view returns (uint256)"],
    destination,
  );
  const sourceBridgeTokens = new ethers.Contract(
    sourceToken,
    ["function balanceOf(address) view returns (uint256)"],
    source,
  );
  const recipientBalance = await readBalance(recipientContract, recipient);
  const heldBySourceBridge = await sourceBridgeTokens.balanceOf(sourceBridge);

  const report = {
    sourceChainId: (await source.getNetwork()).chainId.toString(),
    destinationChainId: (await destination.getNetwork()).chainId.toString(),
    deposited: amount,
    sourceBridgeHolds: heldBySourceBridge.toString(),
    destinationLiquidityBefore: destinationBalanceBefore.toString(),
    destinationLiquidityAfter: (await destinationTokenContract.balanceOf(destinationBridge)).toString(),
    recipientBalance: recipientBalance.toString(),
  };
  report.problems = [];
  if (recipientBalance !== BigInt(amount)) {
    report.problems.push(`The recipient holds ${recipientBalance}, expected ${amount}.`);
  }
  if (heldBySourceBridge !== BigInt(amount)) {
    report.problems.push(`The source bridge holds ${heldBySourceBridge}, expected ${amount}.`);
  }

  console.log(JSON.stringify(report, null, 2));
  if (report.problems.length > 0) {
    throw new Error(`The rehearsal failed: ${report.problems.join("; ")}`);
  }
  console.log("The bridge rehearsal passed on both chains.");
}

/** The hardhat network the relayer has to run on; it only needs a provider. */
function network() {
  return process.env.REHEARSAL_HARDHAT_NETWORK ?? "hardhat";
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
