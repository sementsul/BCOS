import assert from "node:assert/strict";
import { test } from "node:test";

import { GasMeter, OutOfGasError } from "../dist/gas-meter.js";

test("gas charges cannot exceed the limit", () => {
  const meter = new GasMeter(10n);
  meter.charge(4n);
  assert.equal(meter.used, 4n);
  assert.equal(meter.remaining, 6n);

  assert.throws(() => meter.charge(7n), (error) => {
    assert.ok(error instanceof OutOfGasError);
    assert.equal(error.limit, 10n);
    return true;
  });
  assert.equal(meter.used, 10n);
  assert.equal(meter.remaining, 0n);
});

test("gas meter rejects negative limits and costs", () => {
  assert.throws(() => new GasMeter(-1n), RangeError);
  assert.throws(() => new GasMeter(1n).charge(-1n), RangeError);
});
