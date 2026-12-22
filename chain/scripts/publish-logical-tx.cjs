const fs = require("node:fs");
const path = require("node:path");
const { ethers, network } = require("hardhat");

/**
 * Publishes a DOS transaction to the inbox of the settlement chain.
 *
 * The logical chain has no transactions of its own yet: it is derived from
 * the transactions that the settlement chain carries in its inbox. This
 * script signs the logical transaction the way a wallet would, with the
 * chain ID 32902, and hands it to the inbox.
 *
 * A logical transaction whose recipient is the zero address deploys a
 * contract: the data is the DOS program.
 *
 * Usage, through the environment because hardhat does not pass arguments to
 * a script:
 *   DEPLOYER_PRIVATE_KEY   the key that pays the gas on the settlement chain
 *   DOS_INBOX_ADDRESS     the inbox of the settlement chain
 *   DOS_PROGRAM_FILE      the DOS program to deploy, for a deployment
 *   DOS_CALL_DATA         the calldata of the call, for a call
 *   DOS_CALL_TO           the recipient of the call, for a call
 *   DOS_CALL_VALUE        the value of the call, for a call
 *   DOS_LOGICAL_NONCE     the nonce of the logical transaction
 *   DOS_LOGICAL_CHAIN_ID  the chain id of the logical chain, 32902
 */
async function main() {
  const privateKey = process.env.DEPLOYER_PRIVATE_KEY;
  const inboxAddress = process.env.DOS_INBOX_ADDRESS;
  if (!privateKey) throw new Error("Set DEPLOYER_PRIVATE_KEY.");
  if (!inboxAddress) throw new Error("Set DOS_INBOX_ADDRESS.");

  const logicalChainId = BigInt(process.env.DOS_LOGICAL_CHAIN_ID ?? "32902");
  const nonce = BigInt(process.env.DOS_LOGICAL_NONCE ?? "0");
  const value = BigInt(process.env.DOS_CALL_VALUE ?? "0");

  const programFile = process.env.DOS_PROGRAM_FILE;
  const callData = process.env.DOS_CALL_DATA;
  if (!programFile && !callData) {
    throw new Error("Set DOS_PROGRAM_FILE for a deployment or DOS_CALL_DATA for a call.");
  }

  const data = programFile
    ? `0x${fs.readFileSync(path.resolve(programFile)).toString("hex")}`
    : callData;
  // A deployment carries an empty recipient: the logical chain reads that
  // as a contract creation and takes the program as the data.
  const to = programFile ? null : process.env.DOS_CALL_TO;
  if (!programFile && !to) throw new Error("Set DOS_CALL_TO for a call.");

  const wallet = new ethers.Wallet(privateKey, ethers.provider);
  const transaction = {
    type: 2,
    chainId: logicalChainId,
    nonce,
    to,
    value,
    gasLimit: 1_000_000n,
    maxFeePerGas: 2_000_000_000n,
    maxPriorityFeePerGas: 1_000_000_000n,
    data,
  };
  const envelope = await wallet.signTransaction(transaction);
  const raw = envelope.startsWith("0x") ? envelope.slice(2) : envelope;
  if (!/^(?:[0-9a-f]{2})+$/.test(raw)) throw new Error("The envelope is not hex.");
  if (raw.length / 2 > 12_000) throw new Error("The envelope is too long for the inbox.");

  console.log(JSON.stringify({
    network: network.name,
    logicalChainId: logicalChainId.toString(),
    logicalNonce: nonce.toString(),
    logicalTransactionHash: ethers.keccak256(envelope),
    to,
    value: value.toString(),
    envelopeBytes: raw.length / 2,
    logicalSender: wallet.address,
  }, null, 2));

  const artifact = await artifacts.readArtifact("DosInbox");
  const inbox = new ethers.Contract(inboxAddress, artifact.abi, wallet);
  const receipt = await (await inbox.submitTransaction(envelope)).wait();
  console.log(JSON.stringify({
    carrierTransaction: receipt.hash,
    blockNumber: receipt.blockNumber,
    gasUsed: receipt.gasUsed.toString(),
  }, null, 2));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
