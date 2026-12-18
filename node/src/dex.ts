import { keccak256Hex } from "./keccak.js";
import { StateManager, StateTransaction, normalizeAddress } from "./state.js";
import { getAmountIn, getAmountOut, getLiquidityMinted, getAmountsForLiquidity } from "./dex-math.js";

export interface BcosDexLog {
  address: string;
  topics: string[];
  data: Uint8Array;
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

  initializePair(token0: string, token1: string): void {
    const transaction = this.state.beginTransaction();
    try {
      transaction.setStorage(this.poolAddress, token0Slot(), addressWord(normalizeAddress(token0)));
      transaction.setStorage(this.poolAddress, token1Slot(), addressWord(normalizeAddress(token1)));
      transaction.commit();
    } catch (error) {
      transaction.rollback();
      throw error;
    }
  }

  mintUsdt(to: string, amount: bigint): void {
    const transaction = this.state.beginTransaction();
    try {
      const address = normalizeAddress(to);
      const balance = this.usdtBalance(transaction, address) + amount;
      transaction.setStorage(this.usdtAddress, usdtBalanceSlot(address), u256Word(balance));
      const supply = this.usdtTotalSupplyInTransaction(transaction) + amount;
      transaction.setStorage(this.usdtAddress, usdtSupplySlot(), u256Word(supply));
      transaction.commit();
    } catch (error) {
      transaction.rollback();
      throw error;
    }
  }

  usdtBalanceOf(address: string): bigint {
    const transaction = this.state.beginTransaction();
    try {
      return this.usdtBalance(transaction, normalizeAddress(address));
    } finally {
      transaction.rollback();
    }
  }

  usdtTotalSupply(): bigint {
    const transaction = this.state.beginTransaction();
    try {
      return this.usdtTotalSupplyInTransaction(transaction);
    } finally {
      transaction.rollback();
    }
  }

  getReserves(): { reserve0: bigint; reserve1: bigint } {
    const transaction = this.state.beginTransaction();
    try {
      return {
        reserve0: wordU256(transaction.getStorage(this.poolAddress, reserve0Slot())),
        reserve1: wordU256(transaction.getStorage(this.poolAddress, reserve1Slot())),
      };
    } finally {
      transaction.rollback();
    }
  }

  addLiquidity(
    provider: string,
    amount0: bigint,
    amount1: bigint,
  ): { liquidity: bigint; logs: readonly BcosDexLog[] } {
    const transaction = this.state.beginTransaction();
    try {
      const reserves = this.getReservesInTransaction(transaction);
      const supply = this.lpSupply(transaction);
      const minted = getLiquidityMinted(
        amount0,
        amount1,
        reserves.reserve0,
        reserves.reserve1,
        supply,
      );

      transaction.transfer(normalizeAddress(provider), this.poolAddress, amount0);
      this.setUsdtBalance(transaction, normalizeAddress(provider), this.usdtBalance(transaction, normalizeAddress(provider)) - amount1);
      this.setUsdtBalance(transaction, this.poolAddress, this.usdtBalance(transaction, this.poolAddress) + amount1);
      transaction.setStorage(this.poolAddress, reserve0Slot(), u256Word(reserves.reserve0 + amount0));
      transaction.setStorage(this.poolAddress, reserve1Slot(), u256Word(reserves.reserve1 + amount1));
      this.setLpSupply(transaction, supply + minted.liquidity + minted.minimumLiquidity);
      this.setLpBalance(transaction, normalizeAddress(provider), this.lpBalance(transaction, normalizeAddress(provider)) + minted.liquidity);
      transaction.commit();
      return {
        liquidity: minted.liquidity,
        logs: [mintLog(this.poolAddress, normalizeAddress(provider), minted.liquidity)],
      };
    } catch (error) {
      transaction.rollback();
      throw error;
    }
  }

  swapExactBnbForUsdt(
    buyer: string,
    amountIn: bigint,
  ): { amountOut: bigint; logs: readonly BcosDexLog[] } {
    const transaction = this.state.beginTransaction();
    try {
      const reserves = this.getReservesInTransaction(transaction);
      const amountOut = getAmountOut(amountIn, reserves.reserve0, reserves.reserve1);
      if (amountOut === 0n) throw new RangeError("Swap produces zero USDT.");

      transaction.transfer(normalizeAddress(buyer), this.poolAddress, amountIn);
      this.setUsdtBalance(transaction, this.poolAddress, this.usdtBalance(transaction, this.poolAddress) - amountOut);
      this.setUsdtBalance(transaction, normalizeAddress(buyer), this.usdtBalance(transaction, normalizeAddress(buyer)) + amountOut);
      transaction.setStorage(this.poolAddress, reserve0Slot(), u256Word(reserves.reserve0 + amountIn));
      transaction.setStorage(this.poolAddress, reserve1Slot(), u256Word(reserves.reserve1 - amountOut));
      transaction.commit();
      return {
        amountOut,
        logs: [
          swapLog(this.poolAddress, normalizeAddress(buyer), amountIn, amountOut),
          syncLog(this.poolAddress, reserves.reserve0 + amountIn, reserves.reserve1 - amountOut),
        ],
      };
    } catch (error) {
      transaction.rollback();
      throw error;
    }
  }

  removeLiquidity(provider: string, liquidity: bigint): { amount0: bigint; amount1: bigint } {
    const transaction = this.state.beginTransaction();
    try {
      const address = normalizeAddress(provider);
      const reserves = this.getReservesInTransaction(transaction);
      const supply = this.lpSupply(transaction);
      const amounts = getAmountsForLiquidity(liquidity, reserves.reserve0, reserves.reserve1, supply);
      if (this.lpBalance(transaction, address) < liquidity) throw new RangeError("Insufficient LP balance.");

      this.setLpBalance(transaction, address, this.lpBalance(transaction, address) - liquidity);
      this.setLpSupply(transaction, supply - liquidity);
      transaction.setStorage(this.poolAddress, reserve0Slot(), u256Word(reserves.reserve0 - amounts.amountA));
      transaction.setStorage(this.poolAddress, reserve1Slot(), u256Word(reserves.reserve1 - amounts.amountB));
      transaction.transfer(this.poolAddress, address, amounts.amountA);
      this.setUsdtBalance(transaction, this.poolAddress, this.usdtBalance(transaction, this.poolAddress) - amounts.amountB);
      this.setUsdtBalance(transaction, address, this.usdtBalance(transaction, address) + amounts.amountB);
      transaction.commit();
      return { amount0: amounts.amountA, amount1: amounts.amountB };
    } catch (error) {
      transaction.rollback();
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

function addressWord(address: string): string {
  return `0x${"0".repeat(24)}${address.slice(2)}`;
}

function u256Word(value: bigint): string {
  return `0x${value.toString(16).padStart(64, "0")}`;
}

function wordU256(value: string): bigint {
  return BigInt(value);
}

function mintLog(address: string, provider: string, liquidity: bigint): BcosDexLog {
  return { address, topics: [keccak256Hex(new TextEncoder().encode("Mint(address,uint256)"))], data: encodeDexLog(provider, liquidity) };
}

function swapLog(address: string, buyer: string, amountIn: bigint, amountOut: bigint): BcosDexLog {
  return { address, topics: [keccak256Hex(new TextEncoder().encode("Swap(address,uint256,uint256,address,uint256)"))], data: encodeDexLog(buyer, amountIn, amountOut) };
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
