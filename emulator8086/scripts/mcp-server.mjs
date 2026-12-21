#!/usr/bin/env node
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const tools = [
  {
    name: "simulate_com_tx",
    description: "Run a DOS .COM program through the deterministic BCOS runtime.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["binPath"],
      properties: {
        binPath: { type: "string" },
        inputHex: { type: ["string", "null"] },
        steps: { type: ["integer", "null"] },
        gasLimit: { type: ["integer", "null"] },
        chainId: { type: ["integer", "null"] },
      },
    },
  },
  {
    name: "diagnose_dos_image",
    description: "Run the deterministic DOS boot diagnostic and return its JSON summary.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["imagePath"],
      properties: {
        imagePath: { type: "string" },
        steps: { type: ["integer", "null"] },
        enterCount: { type: ["integer", "null"] },
        timerInterval: { type: ["integer", "null"] },
        keyboardInterval: { type: ["integer", "null"] },
        allowTrailingSectors: { type: "boolean" },
      },
    },
  },
];

function runScript(name, args) {
  const script = fileURLToPath(new URL(`./${name}`, import.meta.url));
  const result = spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
  });
  if (result.status !== 0) {
    throw new Error(result.stderr || "child script failed");
  }
  return JSON.parse(result.stdout);
}

function handle(command) {
  if (command.method === "initialize") {
    return {
      protocolVersion: "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: "bcos-emulator", version: "0.1.0" },
    };
  }
  if (command.method === "tools/list") return { tools };
  if (command.method === "tools/call") {
    const args = command.params?.arguments ?? {};
    if (!args || typeof args !== "object" || Array.isArray(args)) {
      throw new Error("arguments must be an object");
    }
    if (command.params?.name === "simulate_com_tx") {
      if (typeof args.binPath !== "string") throw new Error("binPath is required");
      const cliArgs = ["--bin", args.binPath];
      if (args.inputHex !== undefined && args.inputHex !== null) cliArgs.push("--input", args.inputHex);
      if (args.steps !== undefined && args.steps !== null) cliArgs.push("--steps", String(args.steps));
      if (args.gasLimit !== undefined && args.gasLimit !== null) cliArgs.push("--gas", String(args.gasLimit));
      if (args.chainId !== undefined && args.chainId !== null) cliArgs.push("--chain-id", String(args.chainId));
      return { content: [{ type: "text", text: JSON.stringify(runScript("run-com.mjs", cliArgs)) }] };
    }
    if (command.params?.name === "diagnose_dos_image") {
      if (typeof args.imagePath !== "string") throw new Error("imagePath is required");
      const cliArgs = [args.imagePath];
      if (args.steps !== undefined && args.steps !== null) cliArgs.push("--steps", String(args.steps));
      if (args.enterCount !== undefined && args.enterCount !== null) cliArgs.push("--enter-count", String(args.enterCount));
      if (args.timerInterval !== undefined && args.timerInterval !== null) cliArgs.push("--timer-interval", String(args.timerInterval));
      if (args.keyboardInterval !== undefined && args.keyboardInterval !== null) cliArgs.push("--keyboard-interval", String(args.keyboardInterval));
      if (args.allowTrailingSectors === true) cliArgs.push("--allow-trailing-sectors");
      return { content: [{ type: "text", text: JSON.stringify(runScript("boot-diagnostic.mjs", cliArgs)) }] };
    }
    throw new Error(`Unknown tool: ${command.params?.name}`);
  }
  throw new Error(`Unsupported method: ${command.method}`);
}

let buffer = "";
for (const chunk of fs.readFileSync(0, "utf8").split("\n").filter(Boolean)) {
  let parsed;
  try {
    parsed = JSON.parse(chunk);
  } catch {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }));
    continue;
  }
  try {
    const result = handle(parsed);
    if (parsed.id !== undefined) {
      console.log(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result }));
    }
  } catch (error) {
    if (parsed.id !== undefined) {
      console.log(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } }));
    }
  }
}
