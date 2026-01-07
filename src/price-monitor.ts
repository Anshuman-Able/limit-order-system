import WebSocket from 'ws';
import { encode, decode } from '@msgpack/msgpack';
import bs58 from 'bs58';
import { EventEmitter } from 'events';
import { PriceUpdate } from './types';

const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

export class PriceMonitor extends EventEmitter {
  private ws: WebSocket | null = null;
  private apiToken: string;
  private endpoint: string;
  private requestId = 0;
  private watchedMints: Map<string, { decimals: number }> = new Map();
  private prices: Map<string, number> = new Map();
  private reconnectTimer: NodeJS.Timeout | null = null;
  private pollInterval: NodeJS.Timeout | null = null;
  private pollIntervalMs: number;

  // Track pending requests: requestId -> mint
  private pendingRequests: Map<number, string> = new Map();

  constructor(
    apiToken: string,
    endpoint: string = 'wss://us1.api.demo.titan.exchange/api/v1/ws',
    pollIntervalMs: number = 1000  // Default 1 second polling
  ) {
    super();
    this.apiToken = apiToken;
    this.endpoint = endpoint;
    this.pollIntervalMs = pollIntervalMs;
  }

  connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(
        this.endpoint,
        ['v1.api.titan.ag', 'v1.msgpack.api.titan.ag'],
        { headers: { 'Authorization': `Bearer ${this.apiToken}` } }
      );

      this.ws.on('open', () => {
        console.log(`[PriceMonitor] Connected (polling every ${this.pollIntervalMs}ms)`);
        this.emit('connected');
        this.startPolling();
        resolve();
      });

      this.ws.on('message', (data: Buffer) => this.handleMessage(data));

      this.ws.on('error', (err) => {
        console.error('[PriceMonitor] Error:', err.message);
        this.emit('error', err);
        reject(err);
      });

      this.ws.on('close', () => {
        console.log('[PriceMonitor] Disconnected');
        this.stopPolling();
        this.emit('disconnected');
        this.scheduleReconnect();
      });
    });
  }

  private handleMessage(data: Buffer) {
    const message = decode(data) as any;

    if (message.Response?.data?.GetSwapPrice) {
      const reqId = message.Response.requestId;
      const mint = this.pendingRequests.get(reqId);

      if (mint) {
        const price = message.Response.data.GetSwapPrice;
        // Price is already for 1 token (we send 10^decimals as input)
        const priceUsdc = price.amountOut / 1_000_000;

        this.prices.set(mint, priceUsdc);
        this.pendingRequests.delete(reqId);

        const update: PriceUpdate = {
          mint,
          price: priceUsdc,
          timestamp: Date.now()
        };
        this.emit('price', update);
      }
    }

    if (message.Error) {
      console.error('[PriceMonitor] API Error:', message.Error);
    }
  }

  private fetchPrice(mint: string) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;

    const mintInfo = this.watchedMints.get(mint);
    const decimals = mintInfo?.decimals || 9;
    const amount = Math.pow(10, decimals); // 1 token

    const reqId = ++this.requestId;
    this.pendingRequests.set(reqId, mint);

    const request = {
      id: reqId,
      data: {
        GetSwapPrice: {
          inputMint: bs58.decode(mint),
          outputMint: bs58.decode(USDC_MINT),
          amount
        }
      }
    };
    this.ws.send(encode(request));
  }

  private startPolling() {
    // Fetch all prices immediately
    this.fetchAllPrices();

    // Then poll at interval
    this.pollInterval = setInterval(() => {
      this.fetchAllPrices();
    }, this.pollIntervalMs);
  }

  private stopPolling() {
    if (this.pollInterval) {
      clearInterval(this.pollInterval);
      this.pollInterval = null;
    }
  }

  private fetchAllPrices() {
    for (const mint of this.watchedMints.keys()) {
      this.fetchPrice(mint);
    }
  }

  private scheduleReconnect() {
    if (this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      console.log('[PriceMonitor] Reconnecting...');
      this.connect().catch(console.error);
    }, 5000);
  }

  // Add a mint to watch
  watchMint(mint: string, decimals: number = 9) {
    if (this.watchedMints.has(mint)) return;
    this.watchedMints.set(mint, { decimals });
    // Fetch immediately if connected
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.fetchPrice(mint);
    }
    console.log(`[PriceMonitor] Watching ${mint.slice(0, 8)}...`);
  }

  // Remove a mint from watch list
  unwatchMint(mint: string) {
    this.watchedMints.delete(mint);
    this.prices.delete(mint);
  }

  // Get current price for a mint
  getPrice(mint: string): number | undefined {
    return this.prices.get(mint);
  }

  // Get all current prices
  getAllPrices(): Map<string, number> {
    return new Map(this.prices);
  }

  // Get watched mint count
  getWatchedCount(): number {
    return this.watchedMints.size;
  }

  // Update poll interval
  setPollInterval(ms: number) {
    this.pollIntervalMs = ms;
    if (this.pollInterval) {
      this.stopPolling();
      this.startPolling();
    }
  }

  disconnect() {
    this.stopPolling();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
    }
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }
}
