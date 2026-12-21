import { assertU256 } from "./u256.js";
import { encodeRlp } from "./rlp.js";
import { keccak256Hex } from "./keccak.js";

export const ZERO_STORAGE_WORD = `0x${"0".repeat(64)}`;
const ADDRESS_PATTERN = /^0x[0-9a-fA-F]{40}$/;
const STORAGE_WORD_PATTERN = /^0x[0-9a-fA-F]{64}$/;

export interface AccountSnapshot {
  address: string;
  balance: bigint;
  nonce: bigint;
  code: Uint8Array;
  storage: ReadonlyMap<string, string>;
}

interface MutableAccount {
  address: string;
  balance: bigint;
  nonce: bigint;
  code: Uint8Array;
  storage: Map<string, string>;
}

type AccountChange = MutableAccount | null;
type CommitChanges = (baseRevision: number, changes: ReadonlyMap<string, AccountChange>) => void;
type ReadAccount = (address: string) => MutableAccount | undefined;

export class StateConflictError extends Error {
  constructor() {
    super("State changed during this transaction; retry against the latest revision.");
    this.name = "StateConflictError";
  }
}

export class StateManager {
  private readonly accounts = new Map<string, MutableAccount>();
  private currentRevision = 0;

  get revision(): number {
    return this.currentRevision;
  }

  beginTransaction(): StateTransaction {
    const snapshot = new Map(this.accounts);
    const baseRevision = this.currentRevision;
    return new StateTransaction(
      baseRevision,
      (address) => {
        const account = snapshot.get(address);
        return account === undefined ? undefined : cloneAccount(account);
      },
      (baseRevision, changes) => this.commitChanges(baseRevision, changes),
    );
  }

  getAccount(address: string): AccountSnapshot {
    const normalizedAddress = normalizeAddress(address);
    const account = this.accounts.get(normalizedAddress) ?? createAccount(normalizedAddress);
    return toSnapshot(account);
  }

  getBalance(address: string): bigint {
    return this.getAccount(address).balance;
  }

  getNonce(address: string): bigint {
    return this.getAccount(address).nonce;
  }

  getCode(address: string): Uint8Array {
    return this.getAccount(address).code;
  }

  getStorage(address: string, key: string): string {
    const normalizedKey = normalizeStorageWord(key, "storage key");
    return this.getAccount(address).storage.get(normalizedKey) ?? ZERO_STORAGE_WORD;
  }

  getStateRoot(): string {
    const accounts = this.getAllAccounts().map((account) => {
      const storage = [...account.storage.entries()]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, value]) => [
          Uint8Array.from(Buffer.from(key.slice(2), "hex")),
          Uint8Array.from(Buffer.from(value.slice(2), "hex")),
        ]);
      const balanceBytes = new Uint8Array(32);
      for (let index = 31, value = account.balance; index >= 0; index -= 1, value >>= 8n) balanceBytes[index] = Number(value & 0xffn);
      const nonceBytes = new Uint8Array(32);
      for (let index = 31, value = account.nonce; index >= 0; index -= 1, value >>= 8n) nonceBytes[index] = Number(value & 0xffn);
      return [
        Uint8Array.from(Buffer.from(account.address.slice(2), "hex")),
        balanceBytes,
        nonceBytes,
        account.code,
        storage,
      ];
    });
    return keccak256Hex(encodeRlp(accounts));
  }

  getAllAccounts(): readonly AccountSnapshot[] {
    return [...this.accounts.values()]
      .sort((left, right) => left.address.localeCompare(right.address))
      .map((account) => toSnapshot(account));
  }

  private commitChanges(
    baseRevision: number,
    changes: ReadonlyMap<string, AccountChange>,
  ): void {
    if (changes.size === 0) return;
    if (baseRevision !== this.currentRevision) throw new StateConflictError();

    for (const [address, account] of changes) {
      if (account === null) this.accounts.delete(address);
      else this.accounts.set(address, cloneAccount(account));
    }

    this.currentRevision += 1;
  }
}

export class StateTransaction {
  private readonly changes = new Map<string, AccountChange>();
  private closed = false;

  constructor(
    private readonly baseRevision: number,
    private readonly readAccount: ReadAccount,
    private readonly commitChanges: CommitChanges,
  ) {}

  getBalance(address: string): bigint {
    return this.getAccount(normalizeAddress(address))?.balance ?? 0n;
  }

  setBalance(address: string, balance: bigint): void {
    assertU256(balance, "Account balance");
    this.editAccount(address).balance = balance;
  }

  getNonce(address: string): bigint {
    return this.getAccount(normalizeAddress(address))?.nonce ?? 0n;
  }

  setNonce(address: string, nonce: bigint): void {
    assertU256(nonce, "Account nonce");
    this.editAccount(address).nonce = nonce;
  }

  getCode(address: string): Uint8Array {
    return this.getAccount(normalizeAddress(address))?.code.slice() ?? new Uint8Array();
  }

  setCode(address: string, code: Uint8Array): void {
    this.editAccount(address).code = code.slice();
  }

  getStorage(address: string, key: string): string {
    const account = this.getAccount(normalizeAddress(address));
    const normalizedKey = normalizeStorageWord(key, "storage key");
    return account?.storage.get(normalizedKey) ?? ZERO_STORAGE_WORD;
  }

  setStorage(address: string, key: string, value: string): void {
    const normalizedKey = normalizeStorageWord(key, "storage key");
    const normalizedValue = normalizeStorageWord(value, "storage value");
    const storage = this.editAccount(address).storage;
    if (normalizedValue === ZERO_STORAGE_WORD) storage.delete(normalizedKey);
    else storage.set(normalizedKey, normalizedValue);
  }

  beginNestedTransaction(): StateTransaction {
    this.ensureOpen();
    return new StateTransaction(
      this.baseRevision,
      (address) => {
        const account = this.getAccount(address);
        return account === undefined ? undefined : cloneAccount(account);
      },
      (_baseRevision, changes) => {
        this.ensureOpen();
        for (const [address, account] of changes) {
          this.changes.set(address, account === null ? null : cloneAccount(account));
        }
      },
    );
  }

  transfer(from: string, to: string, amount: bigint): void {
    assertU256(amount, "Transfer amount");
    const normalizedFrom = normalizeAddress(from);
    const normalizedTo = normalizeAddress(to);
    if (amount === 0n || normalizedFrom === normalizedTo) return;

    const senderBalance = this.getBalance(normalizedFrom);
    if (senderBalance < amount) throw new RangeError("Insufficient balance for transfer.");
    const recipientBalance = this.getBalance(normalizedTo);
    const updatedRecipientBalance = recipientBalance + amount;
    assertU256(updatedRecipientBalance, "Recipient balance");

    this.setBalance(normalizedFrom, senderBalance - amount);
    this.setBalance(normalizedTo, updatedRecipientBalance);
  }

  commit(): void {
    this.ensureOpen();
    try {
      this.commitChanges(this.baseRevision, this.changes);
    } finally {
      this.closed = true;
    }
  }

  rollback(): void {
    this.ensureOpen();
    this.changes.clear();
    this.closed = true;
  }

  private getAccount(address: string): MutableAccount | undefined {
    this.ensureOpen();
    if (this.changes.has(address)) {
      const account = this.changes.get(address);
      return account === null || account === undefined ? undefined : account;
    }

    return this.readAccount(address);
  }

  private editAccount(address: string): MutableAccount {
    this.ensureOpen();
    const normalizedAddress = normalizeAddress(address);
    if (this.changes.has(normalizedAddress)) {
      const existing = this.changes.get(normalizedAddress);
      if (existing !== null && existing !== undefined) return existing;
    }

    const existing = this.readAccount(normalizedAddress);
    const account = existing ?? createAccount(normalizedAddress);
    this.changes.set(normalizedAddress, account);
    return account;
  }

  private ensureOpen(): void {
    if (this.closed) throw new Error("State transaction is already closed.");
  }
}

export function normalizeAddress(address: string): string {
  if (!ADDRESS_PATTERN.test(address)) {
    throw new TypeError("Address must be exactly 20 bytes of 0x-prefixed hexadecimal.");
  }
  return address.toLowerCase();
}

function normalizeStorageWord(value: string, name: string): string {
  if (!STORAGE_WORD_PATTERN.test(value)) {
    throw new TypeError(`${name} must be exactly 32 bytes of 0x-prefixed hexadecimal.`);
  }
  return value.toLowerCase();
}

function createAccount(address: string): MutableAccount {
  return {
    address,
    balance: 0n,
    nonce: 0n,
    code: new Uint8Array(),
    storage: new Map(),
  };
}

function cloneAccount(account: MutableAccount): MutableAccount {
  return {
    address: account.address,
    balance: account.balance,
    nonce: account.nonce,
    code: account.code.slice(),
    storage: new Map(account.storage),
  };
}

function toSnapshot(account: MutableAccount): AccountSnapshot {
  return {
    address: account.address,
    balance: account.balance,
    nonce: account.nonce,
    code: account.code.slice(),
    storage: new Map(account.storage),
  };
}
