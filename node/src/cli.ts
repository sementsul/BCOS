#!/usr/bin/env node

import { createLocalRpcServer } from "./local-rpc.js";

const host = process.env.BCOS_RPC_HOST ?? "127.0.0.1";
const portText = process.env.BCOS_RPC_PORT ?? "8545";
const port = Number(portText);

if (
  host !== "127.0.0.1" &&
  host !== "::1" &&
  process.env.BCOS_RPC_ALLOW_NON_LOOPBACK !== "true"
) {
  throw new Error("The prototype RPC can only bind to the loopback interface.");
}
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  throw new Error("BCOS_RPC_PORT must be an integer from 1 to 65535.");
}

const server = createLocalRpcServer();
server.on("error", (error: Error) => {
  console.error("Failed to start local RPC server.", error);
  process.exitCode = 1;
});
server.listen(port, host, () => {
  console.log(`Experimental BCOS emulator RPC listening on http://${host}:${port}/`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    server.close((error?: Error) => {
      if (error !== undefined) {
        console.error("Failed to close local RPC server cleanly.", error);
        process.exitCode = 1;
      }
    });
  });
}
