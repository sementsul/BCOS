import type { Env } from "./indexer.js";

/**
 * A minimal view of the Cloudflare Durable Object runtime, so the worker
 * compiles under the DOM typings that the project already carries.
 */
export interface DurableObjectState {
  storage: {
    setAlarm(scheduledTime: number): Promise<void>;
    getAlarm(): Promise<number | null>;
  };
}

export interface DurableObjectNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
}

interface CloudflareWebSocket extends WebSocket {
  accept(): void;
}

interface WebSocketPairLike {
  0: CloudflareWebSocket;
  1: CloudflareWebSocket;
}

declare const WebSocketPair: new () => WebSocketPairLike;

const POLL_INTERVAL_MS = 2_000;
const MAX_SUBSCRIPTIONS_PER_SOCKET = 32;

interface Subscription {
  type: "newHeads" | "logs";
  filter?: Record<string, unknown>;
}

interface ClientState {
  subscriptions: Map<string, Subscription>;
  /** The highest block already delivered to this client, or null before the baseline. */
  lastBlock: number | null;
}

/**
 * The hub of the WebSocket subscriptions of the logical chain.
 *
 * A client opens `wss://<worker>/ws`, calls `eth_subscribe` with `newHeads`
 * or `logs`, and receives `eth_subscription` notifications as the indexer
 * derives new logical blocks. The worker does not mine: a notification
 * arrives after the settlement chain publishes the carrier block and the
 * scheduled scan derives it.
 *
 * The hub is a Durable Object, so one instance holds the sockets of the
 * chain and an alarm polls the derived state for new blocks. A production
 * endpoint behind a load balancer needs one named instance per chain, which
 * `idFromName` gives.
 */
export class SubscriptionHub {
  private readonly sockets = new Map<WebSocket, ClientState>();
  private nextSubscriptionId = 1;
  private lastBlock = -1;

  constructor(private readonly state: DurableObjectState, private readonly env: Env) {}

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected a WebSocket upgrade on /ws.", { status: 426 });
    }
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    server.accept();
    this.sockets.set(server, { subscriptions: new Map(), lastBlock: null });
    server.addEventListener("message", (event) => {
      void this.handleMessage(server, String((event as MessageEvent).data));
    });
    const forget = () => {
      this.sockets.delete(server);
      if (this.sockets.size === 0) this.lastBlock = -1;
    };
    server.addEventListener("close", forget);
    server.addEventListener("error", forget);
    void this.schedulePoll();
    return new Response(null, { status: 101, webSocket: client } as unknown as ResponseInit);
  }

  async alarm(): Promise<void> {
    await this.poll();
    await this.schedulePoll();
  }

  private async schedulePoll(): Promise<void> {
    if (this.sockets.size === 0) return;
    await this.state.storage.setAlarm(Date.now() + POLL_INTERVAL_MS);
  }

  private async handleMessage(socket: WebSocket, text: string): Promise<void> {
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      this.send(socket, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    const requests = Array.isArray(payload) ? payload : [payload];
    for (const request of requests) {
      await this.handleRequest(socket, request);
    }
  }

  private async handleRequest(socket: WebSocket, value: unknown): Promise<void> {
    if (typeof value !== "object" || value === null) {
      this.send(socket, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
      return;
    }
    const request = value as { id?: unknown; method?: unknown; params?: unknown };
    const id = request.id ?? null;
    const params = Array.isArray(request.params) ? request.params : [];
    const client = this.sockets.get(socket);
    if (client === undefined) return;

    if (request.method === "eth_chainId") {
      const chainId = this.env.BCOS_LOGICAL_CHAIN_ID ?? "32902";
      this.send(socket, { jsonrpc: "2.0", id, result: `0x${BigInt(chainId).toString(16)}` });
      return;
    }
    if (request.method === "eth_blockNumber") {
      this.send(socket, { jsonrpc: "2.0", id, result: `0x${Math.max(this.lastBlock, 0).toString(16)}` });
      return;
    }
    if (request.method === "eth_subscribe") {
      const type = params[0];
      if (type !== "newHeads" && type !== "logs") {
        this.send(socket, {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: "Only newHeads and logs are supported." },
        });
        return;
      }
      if (client.subscriptions.size >= MAX_SUBSCRIPTIONS_PER_SOCKET) {
        this.send(socket, {
          jsonrpc: "2.0",
          id,
          error: { code: -32000, message: "Too many subscriptions on this connection." },
        });
        return;
      }
      const filter = type === "logs" && typeof params[1] === "object" && params[1] !== null
        ? (params[1] as Record<string, unknown>)
        : undefined;
      const subscriptionId = `0x${this.nextSubscriptionId.toString(16)}`;
      this.nextSubscriptionId += 1;
      client.subscriptions.set(subscriptionId, { type, filter });
      client.lastBlock ??= this.lastBlock;
      this.send(socket, { jsonrpc: "2.0", id, result: subscriptionId });
      return;
    }
    if (request.method === "eth_unsubscribe") {
      const subscriptionId = typeof params[0] === "string" ? params[0] : "";
      const removed = client.subscriptions.delete(subscriptionId);
      this.send(socket, { jsonrpc: "2.0", id, result: removed });
      return;
    }
    this.send(socket, { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
  }

  private send(socket: WebSocket, payload: unknown): void {
    try {
      socket.send(JSON.stringify(payload));
    } catch {
      this.sockets.delete(socket);
    }
  }

  /**
   * Reads the derived blocks that appeared since the previous poll and
   * fans them out to the subscribers of the chain. The first poll only
   * records the current head, so a fresh subscription never replays history.
   */
  private async poll(): Promise<void> {
    if (this.sockets.size === 0) return;
    try {
      const head = await this.env.DB.prepare(
        "SELECT logical_block_number FROM derived_state_meta WHERE id = 1",
      ).first<{ logical_block_number: number }>();
      const headNumber = head?.logical_block_number ?? 0;
      if (this.lastBlock < 0) {
        this.lastBlock = headNumber;
        return;
      }
      if (headNumber <= this.lastBlock) return;
      const from = this.lastBlock + 1;
      this.lastBlock = headNumber;
      const rows = await this.env.DB.prepare(
        `SELECT block_number, block_json FROM derived_blocks
         WHERE block_number >= ? AND block_number <= ?
         ORDER BY block_number ASC`,
      ).bind(from, headNumber).all<{ block_number: number; block_json: string }>();
      for (const row of rows.results) {
        let block: Record<string, unknown>;
        try {
          block = JSON.parse(row.block_json) as Record<string, unknown>;
        } catch {
          continue;
        }
        this.broadcastNewHead(block);
        await this.broadcastLogs(row.block_number);
      }
    } catch (error) {
      console.error("Subscription poll failed.", error);
    }
  }

  private broadcastNewHead(block: Record<string, unknown>): void {
    for (const [socket, client] of this.sockets) {
      for (const [id, subscription] of client.subscriptions) {
        if (subscription.type !== "newHeads") continue;
        this.send(socket, {
          jsonrpc: "2.0",
          method: "eth_subscription",
          params: { subscription: id, result: block },
        });
      }
    }
  }

  private async broadcastLogs(blockNumber: number): Promise<void> {
    const rows = await this.env.DB.prepare(
      "SELECT receipt_json FROM derived_receipts WHERE block_number = ? ORDER BY transaction_hash ASC",
    ).bind(blockNumber).all<{ receipt_json: string }>();
    const logs: Record<string, unknown>[] = [];
    for (const row of rows.results) {
      try {
        const receipt = JSON.parse(row.receipt_json) as { logs?: unknown };
        if (Array.isArray(receipt.logs)) {
          for (const log of receipt.logs) if (typeof log === "object" && log !== null) logs.push(log as Record<string, unknown>);
        }
      } catch {
        // A malformed stored receipt is skipped; the next scan rewrites it.
      }
    }
    if (logs.length === 0) return;
    for (const [socket, client] of this.sockets) {
      for (const [id, subscription] of client.subscriptions) {
        if (subscription.type !== "logs") continue;
        for (const log of logs) {
          if (!matchesFilter(log, subscription.filter)) continue;
          this.send(socket, {
            jsonrpc: "2.0",
            method: "eth_subscription",
            params: { subscription: id, result: log },
          });
        }
      }
    }
  }
}

function matchesFilter(log: Record<string, unknown>, filter: Record<string, unknown> | undefined): boolean {
  if (filter === undefined) return true;
  if (typeof filter.address === "string" && String(log.address).toLowerCase() !== filter.address.toLowerCase()) {
    return false;
  }
  if (Array.isArray(filter.topics) && Array.isArray(log.topics)) {
    for (let index = 0; index < filter.topics.length; index += 1) {
      const wanted = filter.topics[index];
      if (wanted === null || wanted === undefined) continue;
      const actual = log.topics[index];
      if (actual === undefined) return false;
      if (Array.isArray(wanted)) {
        if (!wanted.some((value) => String(value).toLowerCase() === String(actual).toLowerCase())) return false;
      } else if (String(wanted).toLowerCase() !== String(actual).toLowerCase()) {
        return false;
      }
    }
  }
  return true;
}
