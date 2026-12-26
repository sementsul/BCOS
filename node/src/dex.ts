import { keccak256Hex } from "./keccak.js";
import { StateManager, StateTransaction, normalizeAddress } from "./state.js";
import {
  AMM_FEE_DENOMINATOR,
  AMM_FEE_NUMERATOR,
  getAmountOut,
  getLiquidityMinted,
  getAmountsForLiquidity,
  quote,
} from "./dex-math.js";
import type { DexRequest, DexResult, DexRuntime, EvmLog } from "./int60.js";

export interface BcosDexLog {
  address: string;
  topics: string[];
  data: Uint8Array;
}

/**
 * The token of the chain counts eighteen decimals.
 */
export const USDT_DECIMALS = 18n;

/**
 * The deployer account of the BCOS mainnet chain (BCOS_LOGICAL_SIGNERS from
 * worker/wrangler.toml). This address is the default authorized minter.
 */
export const CHAIN_OWNER: string = "0xa9f552c0ba2a0e766e7a979e0039e84f7f1c85cd";

export interface CreateDexRuntimeOptions {
  /** Addresses allowed to call op=2 (mintUsdt). Defaults to [CHAIN_OWNER]. */
  authorizedMinters?: readonly string[];
}

/**
 * Builds the runtime that a DOS contract reaches through the system call
 * 0Dh. The arguments arrive as words of the calling convention: an address
 * is padded on the left, an amount is big endian.
 *
 * The runtime works in the transaction of the calling contract, so that the
 * accounting of the exchange is part of the same block and rolls back with
 * it when the call fails.
 */
export function createDexRuntime(
  dex: BcosDex,
  options: CreateDexRuntimeOptions = {},
): DexRuntime {
  const authSet = new Set(
    (options.authorizedMinters ?? [CHAIN_OWNER]).map((a) =>
      normalizeAddress(a).toLowerCase(),
    ),
  );
  const addressOf = (word: string): string => `0x${word.slice(-40)}`.toLowerCase();
  const amountOf = (word: string): bigint => {
    const digits = word.startsWith("0x") ? word.slice(2) : word;
    return digits === "" ? 0n : BigInt(`0x${digits}`);
  };
  return {
    call(request: DexRequest, transaction: StateTransaction): DexResult {
      const argument = (index: number): string => request.args[index] ?? "";
      try {
        switch (request.op) {
          case 1:
            dex.initializePair(addressOf(argument(0)), addressOf(argument(1)), transaction);
            return { ok: true, result: 0n, second: 0n, logs: [] };
          case 2: {
            if (
              !request.sender ||
              !authSet.has(normalizeAddress(request.sender).toLowerCase())
            ) {
              return { ok: false, result: 0n, second: 0n, logs: [] };
            }
            return {
              ok: true,
              result: 0n,
              second: 0n,
              logs: dex
                .mintUsdt(addressOf(argument(0)), amountOf(argument(1)), transaction)
                .logs.map((log) => toEvmLog(log)),
            };
          }
          case 3:
            return {
              ok: true,
              result: dex.usdtBalanceOf(addressOf(argument(0)), transaction),
              second: 0n,
              logs: [],
            };
          case 4:
            return { ok: true, result: dex.usdtTotalSupply(transaction), second: 0n, logs: [] };
          case 5: {
            const reserves = dex.getReserves(transaction);
            return { ok: true, result: reserves.reserve0, second: reserves.reserve1, logs: [] };
          }
          case 6: {
            const added = dex.addLiquidity(
              request.sender,
              amountOf(argument(0)),
              amountOf(argument(1)),
              transaction,
            );
            return {
              ok: true,
              result: added.liquidity,
              second: 0n,
              logs: added.logs.map((log) => toEvmLog(log)),
            };
          }
          case 7: {
            const swapped = dex.swapExactBnbForUsdt(
              request.sender,
              request.args[0] === undefined ? request.value : amountOf(argument(0)),
              transaction,
            );
            return {
              ok: true,
              result: swapped.amountOut,
              second: 0n,
              logs: swapped.logs.map((log) => toEvmLog(log)),
            };
          }
          case 8: {
            const balance = dex.transferUsdt(
              request.sender,
              addressOf(argument(0)),
              amountOf(argument(1)),
              transaction,
            );
            return {
              ok: true,
              result: balance,
              second: 0n,
              logs: [transferLog(dex.usdtAddress, request.sender, addressOf(argument(0)), amountOf(argument(1)))],
            };
          }
          case 9: {
            const allowance = dex.approveUsdt(
              request.sender,
              addressOf(argument(0)),
              amountOf(argument(1)),
              transaction,
            );
            return {
              ok: true,
              result: allowance,
              second: 0n,
              logs: [approvalLog(dex.usdtAddress, request.sender, addressOf(argument(0)), amountOf(argument(1)))],
            };
          }
          case 10:
            return {
              ok: true,
              result: dex.allowanceUsdt(addressOf(argument(0)), addressOf(argument(1)), transaction),
              second: 0n,
              logs: [],
            };
          case 11: {
            const removed = dex.removeLiquidity(request.sender, amountOf(argument(0)), transaction);
            return {
              ok: true,
              result: removed.amount0,
              second: removed.amount1,
              logs: removed.logs.map((log) => toEvmLog(log)),
            };
          }
          case 12:
            return { ok: true, result: USDT_DECIMALS, second: 0n, logs: [] };
          case 13: {
            // The two assets of the pair, in the order of the pair.
            const pair = dex.getPair(transaction);
            return {
              ok: true,
              result: BigInt(pair.token0),
              second: BigInt(pair.token1),
              logs: [],
            };
          }
          case 14:
            return { ok: true, result: dex.getSlot0(transaction), second: 0n, logs: [] };
          case 15: {
            const swapped = dex.swapExactUsdtForBnb(
              request.sender,
              amountOf(argument(0)),
              transaction,
            );
            return {
              ok: true,
              result: swapped.amountOut,
              second: 0n,
              logs: swapped.logs.map((log) => toEvmLog(log)),
            };
          }
          case 16:
            return {
              ok: true,
              result: BigInt(CHAIN_OWNER),
              second: 0n,
              logs: [],
            };
          case 17: {
            const transferred = dex.transferFromUsdt(
              addressOf(argument(0)),
              addressOf(argument(1)),
              request.sender,
              amountOf(argument(2)),
              transaction,
            );
            return {
              ok: true,
              result: transferred,
              second: 0n,
              logs: [transferLog(dex.usdtAddress, addressOf(argument(0)), addressOf(argument(1)), amountOf(argument(2)))],
            };
          }
          default:
            return { ok: false, result: 0n, second: 0n, logs: [] };
        }
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        return { ok: false, result: 0n, second: 0n, logs: [] };
      }
    },
  };
}

function toEvmLog(log: BcosDexLog): EvmLog {
  return { address: log.address, topics: log.topics, data: log.data };
}

export class BcosDex {
  constructor(
    readonly state: StateManager,
    readonly usdtAddress: string,
    readonly poolAddress: string,
  ) {
    this.usdtAddress = normalizeAddress(usdtAddress);
    this.poolAddress = normalizeAddress(poolAddress);
  }

  initializePair(token0: string, token1: string, transaction?: StateTransaction): void {
    this.run(transaction, (tx) => {
      tx.setStorage(this.poolAddress, token0Slot(), addressWord(normalizeAddress(token0)));
      tx.setStorage(this.poolAddress, token1Slot(), addressWord(normalizeAddress(token1)));
    });
  }

  mintUsdt(
    to: string,
    amount: bigint,
    transaction?: StateTransaction,
  ): { logs: readonly BcosDexLog[] } {
    return this.run(transaction, (tx) => {
      const address = normalizeAddress(to);
      const balance = this.usdtBalance(tx, address) + amount;
      tx.setStorage(this.usdtAddress, usdtBalanceSlot(address), u256Word(balance));
      const supply = this.usdtTotalSupplyInTransaction(tx) + amount;
      tx.setStorage(this.usdtAddress, usdtSupplySlot(), u256Word(supply));
      return {
        logs: [
          transferLog(
            this.usdtAddress,
            "0x0000000000000000000000000000000000000000",
            address,
            amount,
          ),
        ],
      };
    });
  }

  transferUsdt(
    from: string,
    to: string,
    amount: bigint,
    transaction?: StateTransaction,
  ): bigint {
    return this.run(transaction, (tx) => {
      const sender = normalizeAddress(from);
      const recipient = normalizeAddress(to);
      const balance = this.usdtBalance(tx, sender);
      if (balance < amount) throw new RangeError("Insufficient USDT balance.");
      this.setUsdtBalance(tx, sender, balance - amount);
      this.setUsdtBalance(tx, recipient, this.usdtBalance(tx, recipient) + amount);
      return this.usdtBalance(tx, sender);
    });
  }

  approveUsdt(
    owner: string,
    spender: string,
    amount: bigint,
    transaction?: StateTransaction,
  ): bigint {
    return this.run(transaction, (tx) => {
      this.setAllowance(tx, normalizeAddress(owner), normalizeAddress(spender), amount);
      return amount;
    });
  }

  allowanceUsdt(owner: string, spender: string, transaction?: StateTransaction): bigint {
    return this.run(transaction, (tx) =>
      this.allowance(tx, normalizeAddress(owner), normalizeAddress(spender)),
    );
  }

  /**
   * transferFrom(owner, recipient, amount): moves tokens on behalf of a
   * spender that was granted an allowance. Fails when the allowance is
   * smaller than the amount or the owner does not hold enough tokens.
   * Returns the allowance left to the spender.
   */
  transferFromUsdt(
    owner: string,
    recipient: string,
    spender: string,
    amount: bigint,
    transaction?: StateTransaction,
  ): bigint {
    return this.run(transaction, (tx) => {
      const normalizedOwner = normalizeAddress(owner);
      const normalizedSpender = normalizeAddress(spender);
      const previous = this.allowance(tx, normalizedOwner, normalizedSpender);
      if (previous < amount) throw new RangeError("Insufficient USDT allowance.");
      const balance = this.usdtBalance(tx, normalizedOwner);
      if (balance < amount) throw new RangeError("Insufficient USDT balance.");
      this.setUsdtBalance(tx, normalizedOwner, balance - amount);
      this.setUsdtBalance(
        tx,
        normalizeAddress(recipient),
        this.usdtBalance(tx, normalizeAddress(recipient)) + amount,
      );
      this.setAllowance(tx, normalizedOwner, normalizedSpender, previous - amount);
      return previous - amount;
    });
  }

  usdtBalanceOf(address: string, transaction?: StateTransaction): bigint {
    return this.run(transaction, (tx) => this.usdtBalance(tx, normalizeAddress(address)));
  }

  lpBalanceOf(owner: string, transaction?: StateTransaction): bigint {
    return this.run(transaction, (tx) => this.lpBalance(tx, normalizeAddress(owner)));
  }

  usdtTotalSupply(transaction?: StateTransaction): bigint {
    return this.run(transaction, (tx) => this.usdtTotalSupplyInTransaction(tx));
  }

  getReserves(transaction?: StateTransaction): { reserve0: bigint; reserve1: bigint } {
    return this.run(transaction, (tx) => this.getReservesInTransaction(tx));
  }

  /**
   * The two assets of the pair, in the order of the pair.
   */
  getPair(transaction?: StateTransaction): { token0: bigint; token1: bigint } {
    return this.run(transaction, (tx) => ({
      token0: wordU256(tx.getStorage(this.poolAddress, token0Slot())),
      token1: wordU256(tx.getStorage(this.poolAddress, token1Slot())),
    }));
  }

  /**
   * The first word of the pair, in the shape a bot reads it: the address of
   * the pair, the fee of the pool in hundredths of a bip and the tick
   * spacing. The pool is a constant product one, so it carries no price.
   */
  getSlot0(transaction?: StateTransaction): bigint {
    return this.run(transaction, () => {
      const address = BigInt(this.poolAddress);
      const fee = BigInt(AMM_FEE_DENOMINATOR - AMM_FEE_NUMERATOR);
      const tickSpacing = 0n;
      return (address << 96n) | (fee << 64n) | (tickSpacing << 48n);
    });
  }

  addLiquidity(
    provider: string,
    amount0: bigint,
    amount1: bigint,
    transaction?: StateTransaction,
  ): { liquidity: bigint; logs: readonly BcosDexLog[] } {
    return this.run(transaction, (tx) => {
      const owner = normalizeAddress(provider);
      const reserves = this.getReservesInTransaction(tx);
      const supply = this.lpSupply(tx);

      // AMM price-enforcement: when reserves are non-empty, accept only the amount
      // pair that preserves the current reserve ratio. quote(a,rA,rB) = a*rB/rA.
      let actual0 = amount0;
      let actual1 = amount1;
      if (reserves.reserve0 > 0n && reserves.reserve1 > 0n) {
        const optimalUsdt = quote(amount0, reserves.reserve0, reserves.reserve1);
        if (amount1 > optimalUsdt) {
          // Caller brought excess USDT; cap it, return surplus to wallet.
          actual1 = optimalUsdt;
        } else {
          // Caller brought insufficient USDT; cap BNB to match what USDT can balance.
          actual0 = quote(amount1, reserves.reserve1, reserves.reserve0);
        }
      }

      const minted = getLiquidityMinted(
        actual0,
        actual1,
        reserves.reserve0,
        reserves.reserve1,
        supply,
      );

      const usdt = this.usdtBalance(tx, owner);
      if (usdt < actual1) throw new RangeError("Insufficient USDT balance.");

      tx.transfer(owner, this.poolAddress, actual0);
      this.setUsdtBalance(tx, owner, usdt - actual1);
      this.setUsdtBalance(tx, this.poolAddress, this.usdtBalance(tx, this.poolAddress) + actual1);
      tx.setStorage(this.poolAddress, reserve0Slot(), u256Word(reserves.reserve0 + actual0));
      tx.setStorage(this.poolAddress, reserve1Slot(), u256Word(reserves.reserve1 + actual1));
      this.setLpSupply(tx, supply + minted.liquidity + minted.minimumLiquidity);
      this.setLpBalance(tx, owner, this.lpBalance(tx, owner) + minted.liquidity);
      return {
        liquidity: minted.liquidity,
        logs: [mintLog(this.poolAddress, owner, actual0, actual1)],
      };
    });
  }

  swapExactBnbForUsdt(
    buyer: string,
    amountIn: bigint,
    transaction?: StateTransaction,
  ): { amountOut: bigint; logs: readonly BcosDexLog[] } {
    return this.run(transaction, (tx) => {
      const owner = normalizeAddress(buyer);
      const reserves = this.getReservesInTransaction(tx);
      const amountOut = getAmountOut(amountIn, reserves.reserve0, reserves.reserve1);
      if (amountOut === 0n) throw new RangeError("Swap produces zero USDT.");
      const usdt = this.usdtBalance(tx, this.poolAddress);
      if (usdt < amountOut) throw new RangeError("The pool holds too little USDT.");

      tx.transfer(owner, this.poolAddress, amountIn);
      this.setUsdtBalance(tx, this.poolAddress, usdt - amountOut);
      this.setUsdtBalance(tx, owner, this.usdtBalance(tx, owner) + amountOut);
      tx.setStorage(this.poolAddress, reserve0Slot(), u256Word(reserves.reserve0 + amountIn));
      tx.setStorage(this.poolAddress, reserve1Slot(), u256Word(reserves.reserve1 - amountOut));
      return {
        amountOut,
        logs: [
          swapLog(this.poolAddress, owner, amountIn, amountOut),
          syncLog(this.poolAddress, reserves.reserve0 + amountIn, reserves.reserve1 - amountOut),
        ],
      };
    });
  }

  /**
   * The other direction of the swap: the token goes in and the native asset
   * comes out. A bot that finds the pool above the external price sells the
   * token into it, which is the direction the first shape of the pool could
   * not express.
   */
  swapExactUsdtForBnb(
    seller: string,
    amountIn: bigint,
    transaction?: StateTransaction,
  ): { amountOut: bigint; logs: readonly BcosDexLog[] } {
    return this.run(transaction, (tx) => {
      const owner = normalizeAddress(seller);
      const reserves = this.getReservesInTransaction(tx);
      const amountOut = getAmountOut(amountIn, reserves.reserve1, reserves.reserve0);
      if (amountOut === 0n) throw new RangeError("Swap produces zero BNB.");
      const usdt = this.usdtBalance(tx, owner);
      if (usdt < amountIn) throw new RangeError("Insufficient USDT balance.");

      this.setUsdtBalance(tx, owner, usdt - amountIn);
      this.setUsdtBalance(tx, this.poolAddress, this.usdtBalance(tx, this.poolAddress) + amountIn);
      tx.transfer(this.poolAddress, owner, amountOut);
      tx.setStorage(this.poolAddress, reserve0Slot(), u256Word(reserves.reserve0 - amountOut));
      tx.setStorage(this.poolAddress, reserve1Slot(), u256Word(reserves.reserve1 + amountIn));
      return {
        amountOut,
        logs: [
          swapLog(this.poolAddress, owner, amountIn, amountOut, "usdtForBnb"),
          syncLog(this.poolAddress, reserves.reserve0 - amountOut, reserves.reserve1 + amountIn),
        ],
      };
    });
  }

  removeLiquidity(
    provider: string,
    liquidity: bigint,
    transaction?: StateTransaction,
  ): { amount0: bigint; amount1: bigint; logs: readonly BcosDexLog[] } {
    return this.run(transaction, (tx) => {
      const address = normalizeAddress(provider);
      const reserves = this.getReservesInTransaction(tx);
      const supply = this.lpSupply(tx);
      const amounts = getAmountsForLiquidity(liquidity, reserves.reserve0, reserves.reserve1, supply);
      if (this.lpBalance(tx, address) < liquidity) throw new RangeError("Insufficient LP balance.");

      this.setLpBalance(tx, address, this.lpBalance(tx, address) - liquidity);
      this.setLpSupply(tx, supply - liquidity);
      tx.setStorage(this.poolAddress, reserve0Slot(), u256Word(reserves.reserve0 - amounts.amountA));
      tx.setStorage(this.poolAddress, reserve1Slot(), u256Word(reserves.reserve1 - amounts.amountB));
      tx.transfer(this.poolAddress, address, amounts.amountA);
      this.setUsdtBalance(tx, this.poolAddress, this.usdtBalance(tx, this.poolAddress) - amounts.amountB);
      this.setUsdtBalance(tx, address, this.usdtBalance(tx, address) + amounts.amountB);
      return {
        amount0: amounts.amountA,
        amount1: amounts.amountB,
        logs: [burnLog(this.poolAddress, address, amounts.amountA, amounts.amountB)],
      };
    });
  }

  /**
   * Runs the accounting of the exchange in one transaction. Without a
   * transaction of the caller the exchange opens its own, and the changes
   * reach the state of the chain when it commits. With the transaction of
   * the caller the changes belong to that transaction, so the block keeps
   * them together and drops them when the call fails.
   */
  private run<T>(transaction: StateTransaction | undefined, action: (tx: StateTransaction) => T): T {
    const own = transaction === undefined
      ? this.state.beginTransaction()
      : transaction.beginNestedTransaction();
    try {
      const result = action(own);
      own.commit();
      return result;
    } catch (error) {
      own.rollback();
      throw error;
    }
  }

  private getReservesInTransaction(transaction: StateTransaction): { reserve0: bigint; reserve1: bigint } {
    return {
      reserve0: wordU256(transaction.getStorage(this.poolAddress, reserve0Slot())),
      reserve1: wordU256(transaction.getStorage(this.poolAddress, reserve1Slot())),
    };
  }

  private usdtBalance(transaction: StateTransaction, address: string): bigint {
    return wordU256(transaction.getStorage(this.usdtAddress, usdtBalanceSlot(address)));
  }

  private setUsdtBalance(transaction: StateTransaction, address: string, balance: bigint): void {
    transaction.setStorage(this.usdtAddress, usdtBalanceSlot(address), u256Word(balance));
  }

  private usdtTotalSupplyInTransaction(transaction: StateTransaction): bigint {
    return wordU256(transaction.getStorage(this.usdtAddress, usdtSupplySlot()));
  }

  private allowance(transaction: StateTransaction, owner: string, spender: string): bigint {
    return wordU256(transaction.getStorage(this.usdtAddress, allowanceSlot(owner, spender)));
  }

  private setAllowance(
    transaction: StateTransaction,
    owner: string,
    spender: string,
    amount: bigint,
  ): void {
    transaction.setStorage(this.usdtAddress, allowanceSlot(owner, spender), u256Word(amount));
  }

  private lpSupply(transaction: StateTransaction): bigint {
    return wordU256(transaction.getStorage(this.poolAddress, lpSupplySlot()));
  }

  private setLpSupply(transaction: StateTransaction, supply: bigint): void {
    transaction.setStorage(this.poolAddress, lpSupplySlot(), u256Word(supply));
  }

  private lpBalance(transaction: StateTransaction, address: string): bigint {
    return wordU256(transaction.getStorage(this.poolAddress, lpBalanceSlot(address)));
  }

  private setLpBalance(transaction: StateTransaction, address: string, balance: bigint): void {
    transaction.setStorage(this.poolAddress, lpBalanceSlot(address), u256Word(balance));
  }
}

function usdtBalanceSlot(address: string): string {
  return keccak256StorageWord("USDT_BALANCE", normalizeAddress(address));
}

function usdtSupplySlot(): string {
  return keccak256StorageWord("USDT_SUPPLY");
}

function lpSupplySlot(): string {
  return keccak256StorageWord("LP_SUPPLY");
}

function lpBalanceSlot(address: string): string {
  return keccak256StorageWord("LP_BALANCE", normalizeAddress(address));
}

function reserve0Slot(): string {
  return keccak256StorageWord("RESERVE0");
}

function reserve1Slot(): string {
  return keccak256StorageWord("RESERVE1");
}

function token0Slot(): string {
  return keccak256StorageWord("TOKEN0");
}

function token1Slot(): string {
  return keccak256StorageWord("TOKEN1");
}

function keccak256StorageWord(label: string, address?: string): string {
  const encoder = new TextEncoder();
  const labelBytes = encoder.encode(label);
  const addressBytes = address === undefined
    ? new Uint8Array()
    : Uint8Array.from(Buffer.from(address.slice(2), "hex"));
  const combined = new Uint8Array(labelBytes.length + addressBytes.length);
  combined.set(labelBytes);
  combined.set(addressBytes, labelBytes.length);
  return keccak256Hex(combined);
}

/**
 * The slot of an allowance holds the owner and the spender, so that an
 * allowance of one pair never touches the allowance of another.
 */
function allowanceSlot(owner: string, spender: string): string {
  const encoder = new TextEncoder();
  const labelBytes = encoder.encode("USDT_ALLOWANCE");
  const addressBytes = Uint8Array.from(
    Buffer.from(normalizeAddress(owner).slice(2) + normalizeAddress(spender).slice(2), "hex"),
  );
  const combined = new Uint8Array(labelBytes.length + addressBytes.length);
  combined.set(labelBytes);
  combined.set(addressBytes, labelBytes.length);
  return keccak256Hex(combined);
}

function addressWord(address: string): string {
  return `0x${"0".repeat(24)}${address.slice(2)}`;
}

function u256Word(value: bigint): string {
  return `0x${value.toString(16).padStart(64, "0")}`;
}

function wordU256(value: string): bigint {
  return BigInt(value);
}

/**
 * The events of the pair in the shape of a Uniswap-V2 pair, so that the
 * indexers and bots that follow a Solidity pair read the logs of the DOS
 * pool without a special case: the provider or the trader is indexed, the
 * amounts are the data of the event.
 */
function mintLog(address: string, provider: string, amount0: bigint, amount1: bigint): BcosDexLog {
  return {
    address,
    topics: [
      keccak256Hex(new TextEncoder().encode("Mint(address,uint256,uint256)")),
      addressTopic(provider),
    ],
    data: encodeDexLog(amount0, amount1),
  };
}

/**
 * The event of a token that moves, in the shape an indexer of tokens reads
 * it: the sender and the receiver are indexed, the amount is the data.
 */
function transferLog(token: string, from: string, to: string, amount: bigint): BcosDexLog {
  return {
    address: token,
    topics: [
      keccak256Hex(new TextEncoder().encode("Transfer(address,address,uint256)")),
      addressTopic(from),
      addressTopic(to),
    ],
    data: encodeDexLog(amount),
  };
}

/**
 * The event of a token that grants an allowance, in the shape an indexer of
 * tokens reads it: the owner and the spender are indexed, the amount is the
 * data.
 */
function approvalLog(token: string, owner: string, spender: string, amount: bigint): BcosDexLog {
  return {
    address: token,
    topics: [
      keccak256Hex(new TextEncoder().encode("Approval(address,address,uint256)")),
      addressTopic(owner),
      addressTopic(spender),
    ],
    data: encodeDexLog(amount),
  };
}

/**
 * An address as a topic: the address on the right of thirty two bytes.
 */
function addressTopic(address: string): string {
  return `0x${"0".repeat(24)}${normalizeAddress(address).slice(2)}`;
}

function burnLog(
  address: string,
  provider: string,
  amount0: bigint,
  amount1: bigint,
): BcosDexLog {
  return {
    address,
    topics: [
      keccak256Hex(new TextEncoder().encode("Burn(address,uint256,uint256,address)")),
      addressTopic(provider),
      addressTopic(provider),
    ],
    data: encodeDexLog(amount0, amount1),
  };
}

function swapLog(
  address: string,
  trader: string,
  amountIn: bigint,
  amountOut: bigint,
  direction: "bnbForUsdt" | "usdtForBnb" = "bnbForUsdt",
): BcosDexLog {
  // The pair is the native asset (reserve0) and the token (reserve1). The
  // four amounts are in the order of the pair, so a bot reads the direction
  // from the event itself.
  const bnbForUsdt = direction === "bnbForUsdt";
  return {
    address,
    topics: [
      keccak256Hex(new TextEncoder().encode("Swap(address,uint256,uint256,uint256,uint256,address)")),
      addressTopic(trader),
      addressTopic(trader),
    ],
    data: encodeDexLog(
      bnbForUsdt ? amountIn : 0n,
      bnbForUsdt ? 0n : amountIn,
      bnbForUsdt ? 0n : amountOut,
      bnbForUsdt ? amountOut : 0n,
    ),
  };
}

function syncLog(address: string, reserve0: bigint, reserve1: bigint): BcosDexLog {
  return { address, topics: [keccak256Hex(new TextEncoder().encode("Sync(uint112,uint112)"))], data: encodeDexLog(reserve0, reserve1) };
}

function encodeDexLog(...values: (string | bigint)[]): Uint8Array {
  const bytes = new Uint8Array(values.length * 32);
  values.forEach((value, index) => {
    if (typeof value === "string") {
      const address = normalizeAddress(value);
      const encoded = Uint8Array.from(Buffer.from(address.slice(2), "hex"));
      bytes.set(encoded, index * 32 + 12);
    } else {
      const hex = value.toString(16).padStart(64, "0");
      bytes.set(Uint8Array.from(Buffer.from(hex, "hex")), index * 32);
    }
  });
  return bytes;
}
