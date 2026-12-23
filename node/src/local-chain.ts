import {
  CpuDivideError,
  InstructionLimitError,
  UnsupportedInterruptError,
  UnsupportedOpcodeError,
} from "./cpu.js";
import { OutOfGasError, GasMeter } from "./gas-meter.js";
import { keccak256, keccak256Hex } from "./keccak.js";
import { encodeRlp } from "./rlp.js";
import { executeComInTransaction } from "./sdk.js";
import {
  normalizeAddress,
  StateManager,
} from "./state.js";
import {
  decodeSignedTransaction,
  TransactionDecodeError,
  type DecodedSignedTransaction,
} from "./transaction.js";
import { BcosDex, createDexRuntime } from "./dex.js";
import type { DexRuntime } from "./int60.js";
import { assertU256 } from "./u256.js";

const U256_MAX = (1n << 256n) - 1n;
const DEFAULT_BASE_FEE = 1_000_000_000n;
const EMPTY_HASH = `0x${"0".repeat(64)}`;

export interface LocalChainOptions {
  state: StateManager;
  chainId?: bigint;
  blockGasLimit?: bigint;
  instructionLimit?: number;
  baseSnapshot?: Uint8Array;
  feeRecipient?: string;
  allocations?: Readonly<Record<string, bigint>>;
  /**
   * The contracts of the decentralised exchange. A DOS contract reaches this
   * accounting through the system call 0Dh, so the balances of the token and
   * the reserves of the pool live in the state of the chain and not in the
   * program.
   */
  dex?: { usdtAddress: string; poolAddress: string };
}

export interface LocalLog {
  address: string;
  topics: string[];
  data: string;
  blockNumber: string;
  blockHash: string;
  transactionHash: string;
  transactionIndex: string;
  logIndex: string;
  removed: false;
}

export interface LocalTransactionReceipt {
  transactionHash: string;
  transactionIndex: string;
  blockHash: string;
  blockNumber: string;
  from: string;
  to: string | null;
  cumulativeGasUsed: string;
  gasUsed: string;
  contractAddress: string | null;
  logs: LocalLog[];
  logsBloom: string;
  status: string;
  effectiveGasPrice: string;
  type: string;
}

export interface LocalBlock {
  number: string;
  hash: string;
  parentHash: string;
  timestamp: string;
  nonce: string;
  difficulty: string;
  gasLimit: string;
  gasUsed: string;
  miner: string;
  extraData: string;
  baseFeePerGas: string;
  logsBloom: string;
  transactions: string[];
}

export class LocalTransactionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LocalTransactionError";
  }
}

interface StoredTransaction {
  decoded: DecodedSignedTransaction;
  receipt: LocalTransactionReceipt;
  block: LocalBlock;
}

export class LocalChain {
  readonly chainId: bigint;
  readonly feeRecipient: string;
  private readonly state: StateManager;
  private readonly blockGasLimit: bigint;
  private readonly instructionLimit: number;
  private readonly baseSnapshot: Uint8Array | undefined;
  private readonly dex: DexRuntime | undefined;
  private readonly blocks: LocalBlock[] = [];
  private readonly transactions = new Map<string, StoredTransaction>();

  constructor(options: LocalChainOptions) {
    this.state = options.state;
    this.chainId = options.chainId ?? 32902n;
    this.blockGasLimit = options.blockGasLimit ?? 30_000_000n;
    this.instructionLimit = options.instructionLimit ?? 100_000;
    this.dex =
      options.dex === undefined
        ? undefined
        : createDexRuntime(
            new BcosDex(this.state, options.dex.usdtAddress, options.dex.poolAddress),
          );
    this.feeRecipient = normalizeAddress(
      options.feeRecipient ?? "0x0000000000000000000000000000000000000001",
    );
    this.baseSnapshot = options.baseSnapshot?.slice();
    assertU256(this.chainId, "Local chain ID");
    assertU256(this.blockGasLimit, "Block gas limit");
    if (this.chainId === 0n || this.blockGasLimit === 0n) {
      throw new RangeError("Local chain ID and block gas limit must be positive.");
    }

    const genesisHash = keccak256Hex(encodeRlp([
      Buffer.from("BCOS local genesis", "utf8"),
      bigintBytes(this.chainId),
      Object.entries(options.allocations ?? {})
        .map(([address, balance]) => {
          assertU256(balance, "Genesis balance");
          return [normalizeAddress(address), balance] as const;
        })
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([address, balance]) => [
          Uint8Array.from(Buffer.from(address.slice(2), "hex")),
          bigintBytes(balance),
        ]),
    ]));
    this.blocks.push({
      number: "0x0",
      hash: genesisHash,
      parentHash: EMPTY_HASH,
      timestamp: "0x0",
      nonce: "0x0000000000000000",
      difficulty: "0x0",
      gasLimit: toQuantity(this.blockGasLimit),
      gasUsed: "0x0",
      miner: this.feeRecipient,
      extraData: "0x",
      baseFeePerGas: toQuantity(DEFAULT_BASE_FEE),
      logsBloom: emptyBloom(),
      transactions: [],
    });
  }

  get blockNumber(): bigint {
    return BigInt(this.blocks.length - 1);
  }

  sendRawTransaction(rawTransaction: Uint8Array): string {
    let decoded: DecodedSignedTransaction;
    try {
      decoded = decodeSignedTransaction(rawTransaction, this.chainId);
    } catch (error) {
      if (error instanceof TransactionDecodeError) {
        throw new LocalTransactionError(error.message);
      }
      throw error;
    }
    if (this.transactions.has(decoded.hash)) {
      throw new LocalTransactionError("Transaction has already been included.");
    }
    if (decoded.gasLimit > this.blockGasLimit) {
      throw new LocalTransactionError("Transaction gas limit exceeds the local block gas limit.");
    }
    if (decoded.to === null && decoded.data.length > 0xff00) {
      throw new LocalTransactionError("DOS .COM deployment exceeds the maximum program size.");
    }

    const intrinsicGas = transactionIntrinsicGas(decoded);
    if (decoded.gasLimit < intrinsicGas) {
      throw new LocalTransactionError("Transaction gas limit is below intrinsic gas.");
    }
    const effectiveGasPrice = this.effectiveGasPrice(decoded);
    const maxGasCost = decoded.gasLimit * effectiveGasPrice;
    if (maxGasCost > U256_MAX) throw new LocalTransactionError("Maximum gas cost exceeds uint256.");
    const upfrontCost = maxGasCost + decoded.value;
    if (upfrontCost > U256_MAX || this.stateBalance(decoded.sender) < upfrontCost) {
      throw new LocalTransactionError("Insufficient balance for transaction value and gas.");
    }
    const currentNonce = this.stateNonce(decoded.sender);
    if (decoded.nonce !== currentNonce) {
      throw new LocalTransactionError(
        `Nonce mismatch: expected ${currentNonce}, received ${decoded.nonce}.`,
      );
    }
    if (decoded.nonce === U256_MAX) {
      throw new LocalTransactionError("Account nonce cannot be incremented beyond uint256.");
    }

    const root = this.state.beginTransaction();
    let rootClosed = false;
    try {
      root.setNonce(decoded.sender, decoded.nonce + 1n);
      root.setBalance(decoded.sender, root.getBalance(decoded.sender) - maxGasCost);
      const execution = root.beginNestedTransaction();
      let success = false;
      let gasUsed = intrinsicGas;
      let contractAddress: string | null = null;
      let logs: LocalLog[] = [];
      let executionGas: GasMeter | undefined;
      try {
        if (decoded.to === null) {
          contractAddress = calculateContractAddress(decoded.sender, decoded.nonce);
          execution.setCode(contractAddress, decoded.data);
          execution.transfer(decoded.sender, contractAddress, decoded.value);
          gasUsed += BigInt(decoded.data.length) * 200n;
          if (gasUsed > decoded.gasLimit) {
            gasUsed = decoded.gasLimit;
            throw new OutOfGasError(decoded.gasLimit - intrinsicGas);
          }
        } else {
          execution.transfer(decoded.sender, decoded.to, decoded.value);
          const code = execution.getCode(decoded.to);
          if (code.length > 0) {
            executionGas = new GasMeter(decoded.gasLimit - intrinsicGas);
            const result = executeComInTransaction(execution, code, executionGas, {
              baseSnapshot: this.baseSnapshot,
              instructionLimit: this.instructionLimit,
              dex: this.dex,
              call: {
                calldata: decoded.data,
                contractAddress: decoded.to,
                sender: decoded.sender,
                origin: decoded.sender,
                value: decoded.value,
                blockNumber: this.blockNumber + 1n,
                timestamp: BigInt(this.blocks.length),
              },
            });
            gasUsed += executionGas.used;
            logs = (result.logs ?? []).map((log) => ({
              address: normalizeAddress(log.address),
              topics: log.topics.map(normalizeHash),
              data: bytesToHex(log.data),
              blockNumber: "",
              blockHash: "",
              transactionHash: decoded.hash,
              transactionIndex: "0x0",
              logIndex: "",
              removed: false,
            }));
          }
        }
        success = true;
        execution.commit();
      } catch (error) {
        execution.rollback();
        if (!isVmFailure(error)) throw error;
        if (error instanceof OutOfGasError) gasUsed = decoded.gasLimit;
        else if (executionGas !== undefined) gasUsed += executionGas.used;
        logs = [];
      }

      const actualFee = gasUsed * effectiveGasPrice;
      const refund = maxGasCost - actualFee;
      root.setBalance(decoded.sender, root.getBalance(decoded.sender) + refund);
      if (actualFee > 0n) {
        root.setBalance(this.feeRecipient, root.getBalance(this.feeRecipient) + actualFee);
      }

      const blockNumber = this.blockNumber + 1n;
      const parentBlock = this.blocks[this.blocks.length - 1]!;
      const timestamp = BigInt(this.blocks.length);
      const blockHash = calculateBlockHash({
        chainId: this.chainId,
        number: blockNumber,
        parentHash: parentBlock.hash,
        timestamp,
        transactionHash: decoded.hash,
        gasUsed,
        status: success,
      });
      const bloom = logsBloom(logs);
      const block: LocalBlock = {
        number: toQuantity(blockNumber),
        hash: blockHash,
        parentHash: parentBlock.hash,
        timestamp: toQuantity(timestamp),
        nonce: "0x0000000000000000",
        difficulty: "0x0",
        gasLimit: toQuantity(this.blockGasLimit),
        gasUsed: toQuantity(gasUsed),
        miner: this.feeRecipient,
        extraData: "0x",
        baseFeePerGas: toQuantity(DEFAULT_BASE_FEE),
        logsBloom: bloom,
        transactions: [decoded.hash],
      };
      for (let index = 0; index < logs.length; index += 1) {
        logs[index]!.blockNumber = block.number;
        logs[index]!.blockHash = blockHash;
        logs[index]!.logIndex = toQuantity(BigInt(index));
      }
      const receipt: LocalTransactionReceipt = {
        transactionHash: decoded.hash,
        transactionIndex: "0x0",
        blockHash,
        blockNumber: block.number,
        from: decoded.sender,
        to: decoded.to,
        cumulativeGasUsed: toQuantity(gasUsed),
        gasUsed: toQuantity(gasUsed),
        contractAddress: success ? contractAddress : null,
        logs,
        logsBloom: bloom,
        status: success ? "0x1" : "0x0",
        effectiveGasPrice: toQuantity(effectiveGasPrice),
        type: decoded.type === "legacy" ? "0x0" : "0x2",
      };
      root.commit();
      rootClosed = true;
      this.blocks.push(block);
      this.transactions.set(decoded.hash, { decoded, receipt, block });
      return decoded.hash;
    } finally {
      if (!rootClosed) root.rollback();
    }
  }

  getReceipt(hash: string): LocalTransactionReceipt | null {
    return this.transactions.get(normalizeHash(hash))?.receipt ?? null;
  }

  getTransaction(hash: string): Record<string, unknown> | null {
    const stored = this.transactions.get(normalizeHash(hash));
    if (stored === undefined) return null;
    const { decoded, receipt } = stored;
    const gasPrice = decoded.gasPrice ?? BigInt(receipt.effectiveGasPrice);
    return {
      hash: decoded.hash,
      nonce: toQuantity(decoded.nonce),
      blockHash: receipt.blockHash,
      blockNumber: receipt.blockNumber,
      transactionIndex: receipt.transactionIndex,
      from: decoded.sender,
      to: decoded.to,
      value: toQuantity(decoded.value),
      gas: toQuantity(decoded.gasLimit),
      gasPrice: toQuantity(gasPrice),
      input: bytesToHex(decoded.data),
      type: receipt.type,
      chainId: toQuantity(decoded.chainId),
      ...(decoded.maxFeePerGas === undefined ? {} : {
        maxFeePerGas: toQuantity(decoded.maxFeePerGas),
        maxPriorityFeePerGas: toQuantity(decoded.maxPriorityFeePerGas!),
      }),
    };
  }

  getBlockByNumber(number: bigint): LocalBlock | null {
    if (number < 0n || number >= BigInt(this.blocks.length)) return null;
    return this.blocks[Number(number)] ?? null;
  }

  getBlockByHash(hash: string): LocalBlock | null {
    const normalized = normalizeHash(hash);
    return this.blocks.find((block) => block.hash === normalized) ?? null;
  }

  getTransactionByBlockNumberAndIndex(number: bigint, index: bigint): Record<string, unknown> | null {
    const block = this.getBlockByNumber(number);
    return block === null ? null : this.getTransactionAt(block, index);
  }

  getTransactionByBlockHashAndIndex(hash: string, index: bigint): Record<string, unknown> | null {
    const block = this.getBlockByHash(hash);
    return block === null ? null : this.getTransactionAt(block, index);
  }

  getBlockTransactionCount(block: LocalBlock): bigint {
    return BigInt(block.transactions.length);
  }

  getLogs(fromBlock: bigint, toBlock: bigint): LocalLog[] {
    const logs: LocalLog[] = [];
    for (const stored of this.transactions.values()) {
      const blockNumber = BigInt(stored.receipt.blockNumber);
      if (blockNumber < fromBlock || blockNumber > toBlock) continue;
      logs.push(...stored.receipt.logs);
    }
    return logs;
  }

  private stateBalance(address: string): bigint {
    return this.state.getBalance(address);
  }

  private stateNonce(address: string): bigint {
    return this.state.getNonce(address);
  }

  private getTransactionAt(block: LocalBlock, index: bigint): Record<string, unknown> | null {
    if (index < 0n || index >= BigInt(block.transactions.length)) return null;
    return this.getTransaction(block.transactions[Number(index)]!);
  }

  private effectiveGasPrice(transaction: DecodedSignedTransaction): bigint {
    if (transaction.gasPrice !== undefined) {
      if (transaction.gasPrice < DEFAULT_BASE_FEE) {
        throw new LocalTransactionError("Gas price is below the local base fee.");
      }
      return transaction.gasPrice;
    }
    const maxFee = transaction.maxFeePerGas!;
    if (maxFee < DEFAULT_BASE_FEE) {
      throw new LocalTransactionError("Max fee per gas is below the local base fee.");
    }
    const priority = transaction.maxPriorityFeePerGas!;
    return maxFee < DEFAULT_BASE_FEE + priority ? maxFee : DEFAULT_BASE_FEE + priority;
  }
}

function transactionIntrinsicGas(transaction: DecodedSignedTransaction): bigint {
  const creation = transaction.to === null;
  const base = creation ? 53_000n : 21_000n;
  const dataGas = Array.from(transaction.data).reduce(
    (total, byte) => total + (byte === 0 ? 4n : 16n),
    0n,
  );
  return base + dataGas;
}

function calculateContractAddress(sender: string, nonce: bigint): string {
  const senderBytes = Uint8Array.from(Buffer.from(sender.slice(2), "hex"));
  const digest = keccak256(encodeRlp([senderBytes, bigintBytes(nonce)]));
  return bytesToHex(digest.subarray(12));
}

function calculateBlockHash(fields: {
  chainId: bigint;
  number: bigint;
  parentHash: string;
  timestamp: bigint;
  transactionHash: string;
  gasUsed: bigint;
  status: boolean;
}): string {
  return keccak256Hex(encodeRlp([
    bigintBytes(fields.chainId),
    bigintBytes(fields.number),
    Uint8Array.from(Buffer.from(fields.parentHash.slice(2), "hex")),
    bigintBytes(fields.timestamp),
    Uint8Array.from(Buffer.from(fields.transactionHash.slice(2), "hex")),
    bigintBytes(fields.gasUsed),
    Uint8Array.of(fields.status ? 1 : 0),
  ]));
}

function logsBloom(logs: readonly LocalLog[]): string {
  const bloom = new Uint8Array(256);
  for (const log of logs) {
    addBloomValue(bloom, log.address);
    for (const topic of log.topics) addBloomValue(bloom, topic);
  }
  return bytesToHex(bloom);
}

function addBloomValue(bloom: Uint8Array, value: string): void {
  const digest = keccak256(Uint8Array.from(Buffer.from(value.slice(2), "hex")));
  for (let offset = 0; offset < 6; offset += 2) {
    const bit = ((digest[offset]! << 8) | digest[offset + 1]!) & 2047;
    bloom[255 - (bit >> 3)]! |= 1 << (bit & 7);
  }
}

function emptyBloom(): string {
  return `0x${"0".repeat(512)}`;
}

function normalizeHash(value: string): string {
  if (!/^0x[0-9a-fA-F]{64}$/.test(value)) {
    throw new TypeError("Hash must be exactly 32 bytes of 0x-prefixed hexadecimal.");
  }
  return value.toLowerCase();
}

function bigintBytes(value: bigint): Uint8Array {
  if (value === 0n) return new Uint8Array();
  const bytes: number[] = [];
  for (let current = value; current > 0n; current >>= 8n) {
    bytes.unshift(Number(current & 0xffn));
  }
  return Uint8Array.from(bytes);
}

function bytesToHex(bytes: Uint8Array): string {
  return `0x${Buffer.from(bytes).toString("hex")}`;
}

function toQuantity(value: bigint): string {
  return `0x${value.toString(16)}`;
}

function isVmFailure(error: unknown): boolean {
  return error instanceof OutOfGasError ||
    error instanceof InstructionLimitError ||
    error instanceof CpuDivideError ||
    error instanceof UnsupportedInterruptError ||
    error instanceof UnsupportedOpcodeError ||
    error instanceof RangeError;
}
