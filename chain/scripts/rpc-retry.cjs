/**
 * Retries a JSON-RPC call when the public endpoint rate limits it.
 *
 * The BSC testnet endpoints answer "limit exceeded" or drop the connection
 * when a publication sends a long run of transactions. Waiting and trying
 * again is the correct response: the transaction either made it to the
 * mempool or it did not, and a nonce check decides which.
 */
const RETRYABLE = /limit exceeded|429|timeout|timed out|ECONNRESET|ECONNREFUSED|EPIPE|socket hang up|503|502|504|fetch failed|network error|disconnected before secure TLS|Client network socket|gas price below minimum|intrinsic gas too low|replacement fee underpriced/i;

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function withRetry(operation, options = {}) {
  const attempts = options.attempts ?? 8;
  const baseDelay = options.baseDelay ?? 1500;
  const label = options.label ?? "rpc call";
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      const message = error?.message ?? String(error);
      lastError = error;
      if (options.onRetry !== undefined) {
        await options.onRetry(message);
      }
      if (attempt === attempts || !RETRYABLE.test(message)) {
        throw error;
      }
      const delay = baseDelay * 2 ** (attempt - 1);
      console.log(
        `  ${label}: ${message.split("\n")[0].slice(0, 90)} — retry ${attempt}/${attempts - 1} in ${delay} ms`,
      );
      await sleep(delay);
    }
  }
  throw lastError;
}

module.exports = { withRetry, sleep };
