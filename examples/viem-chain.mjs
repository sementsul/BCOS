// The BCOS chain definition for viem and wagmi.
//
//   npm install viem
//   import { createPublicClient, http } from "viem";
//   import { bcos } from "./viem-chain.mjs";
//
//   const client = createPublicClient({ chain: bcos, transport: http() });
//   const reserves = await client.readContract({
//     address: POOL,
//     abi: POOL_ABI,
//     functionName: "getReserves",
//   });
//
// The object is plain data, so the file does not need viem to be installed:
// viem accepts a chain object of this shape directly, and
// `defineChain` from "viem" returns it unchanged. The same data (without the
// JavaScript wrapper) is the chain-list entry of `ethereum-lists/chains`:
// spec/eip155-32902.json. A chain that is not in that list still works in
// viem when the object is passed explicitly, so a bot does not have to wait
// for the list to be merged.
export const BCOS_RPC_URL = "https://8086.sementsulms.workers.dev";
export const BCOS_WS_URL = "wss://8086.sementsulms.workers.dev/ws";
export const BCOS_CHAIN_ID = 32902;

export const bcos = {
  id: BCOS_CHAIN_ID,
  name: "BCOS",
  nativeCurrency: {
    name: "BNB",
    symbol: "BNB",
    decimals: 18,
  },
  rpcUrls: {
    default: {
      http: [BCOS_RPC_URL],
      webSocket: [BCOS_WS_URL],
    },
  },
  blockExplorers: {
    default: {
      name: "BCOS",
      url: "https://sementsul.github.io/BCOS/rpc.html",
    },
  },
  contracts: {
    multicall3: {
      address: "0x6ec161aC42cb219dA0870E949CaE9a2302CbDE50",
      // The BCOS MULTICALL.COM contract, not the canonical Multicall3
      // address 0xcA11bde05977b3631167028862bE2a173976CA11.
    },
  },
  testnet: false,
};

export default bcos;
