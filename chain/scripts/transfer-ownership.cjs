const { ethers, network } = require("hardhat");

/**
 * Hands the roles over to a multisig.
 *
 * Two contracts hold a role that decides what the network runs:
 *
 *   - `NetworkManifest.publisher` may publish a new manifest version, which
 *     names the base image and the contracts of the network;
 *   - `BcosBridge.owner` may rotate the validator committee and hand the
 *     bridge over.
 *
 * Both handovers take two steps: the current holder offers the role and the
 * new holder accepts it. That way a mistyped address cannot lock the network
 * out of its own manifest, and a wrong address cannot take the bridge away.
 *
 * Usage:
 *   node chain/scripts/transfer-ownership.cjs --network bscMainnet \
 *     --manifest 0x... --bridge 0x... --new-owner 0x<multisig>
 */
function parseArgs(argv) {
  // Hardhat 2 does not forward extra arguments to the script, so the
  // parameters arrive through the environment.
  const options = {
    manifest: process.env.DOS_MANIFEST_ADDRESS,
    bridge: process.env.DOS_BRIDGE_ADDRESS,
    newOwner: process.env.DOS_NEW_OWNER,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--manifest") options.manifest = argv[++index];
    else if (arg === "--bridge") options.bridge = argv[++index];
    else if (arg === "--new-owner") options.newOwner = argv[++index];
    else if (arg === "--network") options.network = argv[++index];
    else throw new Error(`Unknown option: ${arg}`);
  }
  if (!options.newOwner || !ethers.isAddress(options.newOwner)) {
    throw new Error("Set --new-owner to the address of the multisig.");
  }
  if (!options.manifest && !options.bridge) {
    throw new Error("Set --manifest and / or --bridge.");
  }
  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const [signer] = await ethers.getSigners();
  const report = { network: network.name, sender: signer.address, newOwner: options.newOwner };

  if (options.manifest !== undefined) {
    const manifest = await ethers.getContractAt("NetworkManifest", options.manifest);
    const current = await manifest.publisher();
    if (current.toLowerCase() === options.newOwner.toLowerCase()) {
      report.manifest = "already the publisher";
    } else {
      const offer = await manifest.setPublisher(options.newOwner);
      await offer.wait();
      // The manifest that was deployed before the two step handover only
      // changes the publisher in one step, so the pending role may not exist.
      let pending = options.newOwner;
      try {
        pending = await manifest.pendingPublisher();
      } catch {
        pending = options.newOwner;
      }
      report.manifest = {
        previousPublisher: current,
        pendingPublisher: pending,
        publisher: await manifest.publisher(),
        transaction: offer.hash,
        note: pending.toLowerCase() === options.newOwner.toLowerCase()
          ? "The publisher role moved in one step, the older manifest takes it over at once."
          : "The new publisher still has to accept with acceptPublisher().",
      };
    }
  }

  if (options.bridge !== undefined) {
    const bridge = await ethers.getContractAt("BcosBridge", options.bridge);
    const current = await bridge.owner();
    if (current.toLowerCase() === options.newOwner.toLowerCase()) {
      report.bridge = "already the owner";
    } else {
      const offer = await bridge.transferOwnership(options.newOwner);
      await offer.wait();
      report.bridge = {
        previousOwner: current,
        pendingOwner: await bridge.pendingOwner(),
        transaction: offer.hash,
        note: "The new owner still has to accept with acceptOwnership().",
      };
    }
  }

  console.log(JSON.stringify(report, null, 2));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
