require("@nomicfoundation/hardhat-ethers");
require("@nomicfoundation/hardhat-chai-matchers");

const accounts = process.env.DEPLOYER_PRIVATE_KEY
  ? [process.env.DEPLOYER_PRIVATE_KEY]
  : [];

module.exports = {
  solidity: {
    version: "0.8.24",
    settings: {
      optimizer: {
        enabled: true,
        runs: 200,
      },
    },
  },
  networks: {
    // The built-in network carries the logical chain ID of BCOS, because that
    // is the chain the DOS contracts and the bridge run on. Its accounts are
    // the standard development ones; the deployed chain uses an external node.
    hardhat: {
      chainId: 32902,
    },
    localhost: {
      url: "http://127.0.0.1:8545",
      chainId: 31337,
      accounts,
    },
    bscTestnet: {
      url: process.env.BSC_TESTNET_RPC_URL || "https://data-seed-prebsc-1-s1.bnbchain.org:8545",
      chainId: 97,
      accounts,
    },
    bscMainnet: {
      url: process.env.BSC_MAINNET_RPC_URL || "https://bsc-dataseed.binance.org",
      chainId: 56,
      accounts,
    },
    baseSepolia: {
      url: process.env.BASE_SEPOLIA_RPC_URL || "https://base-sepolia-rpc.publicnode.com",
      chainId: 84532,
      accounts,
    },
    // The BCOS side of the bridge rehearsal: a local node that carries the
    // logical chain ID 32902, which is the chain the DOS contracts run on.
    bcosLocal: {
      url: process.env.BCOS_LOCAL_RPC_URL || "http://127.0.0.1:8546",
      chainId: 32902,
      accounts,
    },
  },
};
