const fs = require("node:fs");
const path = require("node:path");
const { ethers } = require("hardhat");

/**
 * Generates the testnet key set: one deployer and the validator committee.
 *
 * The secret keys are written outside the repository, because a key file must
 * never become part of the project history. Only the public validator keys are
 * ever needed on chain.
 *
 * Usage:
 *   node chain/scripts/generate-keys.cjs --out <directory> [--validators 3]
 */
async function main() {
  const args = process.argv.slice(2);
  let outDirectory = path.join(process.cwd(), "testnet-keys");
  let validatorCount = 3;
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "--out") outDirectory = path.resolve(args[++index]);
    else if (args[index] === "--validators") validatorCount = Number(args[++index]);
  }
  if (!Number.isInteger(validatorCount) || validatorCount < 1 || validatorCount > 32) {
    throw new Error("--validators must be between 1 and 32.");
  }

  const deployer = ethers.Wallet.createRandom();
  const validators = [];
  for (let index = 0; index < validatorCount; index += 1) {
    validators.push(ethers.Wallet.createRandom());
  }

  fs.mkdirSync(outDirectory, { recursive: true });
  const file = path.join(outDirectory, "testnet-keys.json");
  const payload = {
    createdAt: new Date().toISOString(),
    note: "Secret keys. Keep this file out of version control and back it up offline.",
    deployer: { address: deployer.address, privateKey: deployer.privateKey },
    validators: validators.map((wallet) => ({
      address: wallet.address,
      privateKey: wallet.privateKey,
    })),
  };
  fs.writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });

  console.log(JSON.stringify({
    keyFile: file,
    deployer: deployer.address,
    validators: validators.map((wallet) => wallet.address),
    threshold: Math.min(2, validatorCount),
    bscTestnetFaucet: "https://www.bnbchain.org/en/testnet-faucet",
    next: [
      `Fund ${deployer.address} with testnet BNB from the faucet.`,
      "Then set DEPLOYER_PRIVATE_KEY, BRIDGE_VALIDATORS and BRIDGE_THRESHOLD as shown below.",
    ],
    env: {
      DEPLOYER_PRIVATE_KEY: deployer.privateKey,
      BRIDGE_VALIDATORS: validators.map((wallet) => wallet.address).join(","),
      BRIDGE_THRESHOLD: String(Math.min(2, validatorCount)),
    },
  }, null, 2));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
