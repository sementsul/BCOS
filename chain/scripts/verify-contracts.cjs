const fs = require("node:fs");
const path = require("node:path");
const { ethers } = require("hardhat");

/**
 * Submits the contract sources to the block explorer for verification.
 *
 * The contracts carry no imports, so they are flattened into a single source
 * file. The constructor arguments are encoded the way the explorer expects
 * them, as the ABI encoding without the selector.
 *
 * Usage:
 *   BSCSCAN_API_KEY=<key> node chain/scripts/verify-contracts.cjs \
 *     --network bscMainnet --chain-id 56 \
 *     --contract DosInbox:0x... \
 *     --contract NetworkManifest:0x...:0x<publisher> \
 *     --contract BcosBridge:0x...
 */
function parseArgs(argv) {
  const options = { contracts: [], network: "bscMainnet", chainId: "56" };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--contract") options.contracts.push(argv[++index]);
    else if (arg === "--network") options.network = argv[++index];
    else if (arg === "--chain-id") options.chainId = argv[++index];
    else throw new Error(`Unknown option: ${arg}`);
  }
  return options;
}

/** Concatenates the contract sources into one file the compiler accepts. */
function flatten(name) {
  const file = path.join(__dirname, "..", "contracts", `${name}.sol`);
  const source = fs.readFileSync(file, "utf8");
  const withoutSpdx = source.replace(/^\/\/ SPDX-License-Identifier: .*$/m, "");
  return `// SPDX-License-Identifier: MIT\n${withoutSpdx}`;
}

function encodeConstructor(name, extra) {
  const coder = ethers.AbiCoder.defaultAbiCoder();
  if (name === "DosInbox" || name === "MockToken") return "";
  if (name === "NetworkManifest") {
    return coder.encode(["address"], [extra[0]]).slice(2);
  }
  if (name === "BcosBridge") {
    const [validators, threshold, localChainId, remoteChainId, localToken, remoteToken, finality] = extra;
    return coder
      .encode(
        ["address[]", "uint256", "uint64", "uint64", "address", "address", "uint256"],
        [
          validators.split(","),
          threshold,
          localChainId,
          remoteChainId,
          localToken,
          remoteToken,
          finality,
        ],
      )
      .slice(2);
  }
  throw new Error(`Unknown contract: ${name}`);
}

/**
 * Builds the standard JSON input of the compilation.
 *
 * The flat source gives a different metadata hash than the deployed bytecode,
 * so the explorer cannot match it. The standard input keeps the original file
 * names and the settings of the build, which reproduces the same bytecode.
 */
function standardJsonInput(names) {
  const sources = {};
  for (const name of names) {
    sources[`contracts/${name}.sol`] = { content: flatten(name) };
  }
  return JSON.stringify({
    language: "Solidity",
    sources,
    settings: {
      optimizer: { enabled: true, runs: 200 },
      evmVersion: "default",
      outputSelection: {
        "*": {
          "*": ["abi", "evm.bytecode.object", "evm.deployedBytecode.object", "metadata"],
        },
      },
    },
  });
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const apiKey = process.env.BSCSCAN_API_KEY;
  if (!apiKey) throw new Error("Set BSCSCAN_API_KEY.");
  if (options.contracts.length === 0) throw new Error("Pass at least one --contract.");

  const compilerVersion = "v0.8.24+commit.e11b9ed9";
  const results = [];

  for (const entry of options.contracts) {
    const [name, address, ...rest] = entry.split("|");
    const extra = rest.length > 0 ? rest : undefined;
    const payload = {
      apikey: apiKey,
      module: "contract",
      action: "verifysourcecode",
      codeformat: "solc-standard-json",
      sourceCode: standardJsonInput(
        ["BcosBridge", "DosInbox", "MockToken", "NetworkManifest"],
      ),
      contractaddress: address,
      contractname: name,
      compilerversion: compilerVersion,
      optimizationenabled: "1",
      optimizationUsed: "1",
      runs: "200",
      evmversion: "default",
      constructorArguments: encodeConstructor(name, extra),
    };
    const body = new URLSearchParams(payload).toString();
    // The second version of the explorer API takes the chain in the query.
    const response = await fetch(
      `https://api.etherscan.io/v2/api?chainid=${options.chainId}`,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body,
      },
    );
    const text = await response.text();
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    results.push({
      name,
      address,
      status: parsed === null ? `unexpected response: ${text.slice(0, 120)}` : parsed.result ?? parsed.message ?? text.slice(0, 120),
    });
  }

  console.log(JSON.stringify(results, null, 2));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
