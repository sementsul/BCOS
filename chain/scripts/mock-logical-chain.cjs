const http = require("node:http");
const { ethers } = require("ethers");

/**
 * A stand in for the logical chain, used to exercise the deposit relayer.
 *
 * The worker is the real thing in production. This server answers the three
 * calls that the relayer makes, with one block that carries one receipt
 * that carries the event of a deposit.
 *
 * Usage:
 *   node chain/scripts/mock-logical-chain.cjs --port 8799 --recipient 0x... --amount 1000
 */
function parseArgs(argv) {
  const options = { port: 8799, chainId: 31337, recipient: null, amount: 0n };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--port") options.port = Number(argv[++index]);
    else if (arg === "--chain-id") options.chainId = Number(argv[++index]);
    else if (arg === "--recipient") options.recipient = argv[++index];
    else if (arg === "--amount") options.amount = BigInt(argv[++index]);
    else throw new Error(`Unknown option: ${arg}`);
  }
  if (options.recipient === null) throw new Error("Set --recipient.");
  return options;
}

const TOPIC = "0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c";

function main() {
  const options = parseArgs(process.argv.slice(2));
  const blockHash = ethers.keccak256(ethers.toUtf8Bytes("logical block"));
  const transactionHash = ethers.keccak256(ethers.toUtf8Bytes("logical transaction"));
  const recipient = ethers.getAddress(options.recipient);
  const amount = options.amount;
  const data = ethers.concat([
    ethers.getBytes(recipient),
    ethers.toBeHex(amount, 32),
  ]);

  const block = {
    number: "0x1",
    hash: blockHash,
    parentHash: ethers.keccak256(ethers.toUtf8Bytes("parent")),
    timestamp: "0x0",
    transactions: [transactionHash],
  };
  const receipt = {
    transactionHash,
    blockHash,
    blockNumber: "0x1",
    status: "0x1",
    logs: [{
      address: "0x1111111111111111111111111111111111111111",
      topics: [TOPIC],
      data,
      blockNumber: "0x1",
      blockHash,
      transactionHash,
      logIndex: "0x0",
      removed: false,
    }],
  };

  const server = http.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      const payload = JSON.parse(body || "{}");
      const answer = (request) => {
        let result = null;
        switch (request.method) {
          case "eth_chainId":
            result = `0x${options.chainId.toString(16)}`;
            break;
          case "eth_blockNumber":
            result = "0x1";
            break;
          case "eth_getBlockByNumber":
            result = request.params?.[1] === true ? block : { ...block, transactions: [] };
            break;
          case "eth_getTransactionReceipt":
            result = receipt;
            break;
          case "eth_getTransactionByHash":
            result = { hash: transactionHash, blockHash, blockNumber: "0x1" };
            break;
          default:
            result = null;
        }
        return { jsonrpc: "2.0", id: request.id ?? 1, result };
      };
      const answerBody = Array.isArray(payload)
        ? JSON.stringify(payload.map(answer))
        : JSON.stringify(answer(payload));
      response.writeHead(200, { "content-type": "application/json" });
      response.end(answerBody);
    });
  });
  server.listen(options.port, "127.0.0.1", () => {
    console.log(`The stand in for the logical chain listens on 127.0.0.1:${options.port}`);
  });
}

main();
