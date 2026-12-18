export class OutOfGasError extends Error {
  readonly limit: bigint;

  constructor(limit: bigint) {
    super("Execution ran out of gas.");
    this.name = "OutOfGasError";
    this.limit = limit;
  }
}

export class GasMeter {
  private consumed = 0n;

  constructor(readonly limit: bigint) {
    if (limit < 0n) {
      throw new RangeError("Gas limit cannot be negative.");
    }
  }

  get used(): bigint {
    return this.consumed;
  }

  get remaining(): bigint {
    return this.limit - this.consumed;
  }

  charge(amount: bigint): void {
    if (amount < 0n) {
      throw new RangeError("Gas cost cannot be negative.");
    }

    if (amount > this.remaining) {
      this.consumed = this.limit;
      throw new OutOfGasError(this.limit);
    }

    this.consumed += amount;
  }
}
