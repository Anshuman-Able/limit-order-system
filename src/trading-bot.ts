import { VersionedTransaction } from '@solana/web3.js';
import { PriceMonitor } from './price-monitor';
import { OrderEngine } from './order-engine';
import { SwapExecutor } from './swap-executor';
import { LimitOrder, Position } from './types';

// Configuration
const TITAN_API_TOKEN = process.env.TITAN_API_TOKEN || 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCIsImtpZCI6ImUzOWE2NzI4LTBiNDQtNGZlOC04NmM2LTBjNzYzZTU4YmNjMyJ9.eyJpYXQiOjE3NjYxNTYxOTMsImV4cCI6MTc5NzY5MjE5MywiYXVkIjoiYXBpLnRpdGFuLmFnIiwiaXNzIjoidGl0YW5fZGVtbyIsInN1YiI6ImFwaTpib2JhX2RlbW8ifQ.Tpa6kgryamox85AwB5W-R5WUW2gPRAfKqqyhRNGICcU';
const TITAN_WS_ENDPOINT = 'wss://us1.api.demo.titan.exchange/api/v1/ws';
const SOLANA_RPC = process.env.SOLANA_RPC || 'https://api.mainnet-beta.solana.com';

export class TradingBot {
  private priceMonitor: PriceMonitor;
  private orderEngine: OrderEngine;
  private swapExecutor: SwapExecutor;
  private userWallets: Map<string, string> = new Map(); // userId -> publicKey

  constructor(
    signTransaction: (tx: VersionedTransaction, userPubkey: string) => Promise<VersionedTransaction>,
    useJito: boolean = true
  ) {
    // Initialize components
    this.priceMonitor = new PriceMonitor(TITAN_API_TOKEN, TITAN_WS_ENDPOINT);
    this.swapExecutor = new SwapExecutor(SOLANA_RPC, signTransaction, useJito);

    this.orderEngine = new OrderEngine(
      this.priceMonitor,
      this.handleBatchOrders.bind(this),
      this.handleBatchPositionExits.bind(this)
    );

    this.setupEventListeners();
  }

  private setupEventListeners() {
    // Price updates
    this.priceMonitor.on('price', (update) => {
      // Uncomment for verbose logging
      // console.log(`[Bot] Price: ${update.mint.slice(0, 8)}... = $${update.price.toFixed(6)}`);
    });

    // Order events
    this.orderEngine.on('orderFilled', (order: LimitOrder) => {
      console.log(`[Bot] Order ${order.id} filled!`);
      // Create position for monitoring SL/TP
      if (order.stopLoss || order.takeProfit) {
        const position: Position = {
          id: 'pos_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8),
          userId: order.userId,
          orderId: order.id,
          mint: order.outputMint,
          entryPrice: this.priceMonitor.getPrice(order.outputMint) || 0,
          amount: 0, // TODO: Get from swap result
          stopLoss: order.stopLoss,
          takeProfit: order.takeProfit,
          status: 'active',
          createdAt: new Date()
        };
        this.orderEngine.addPosition(position);
      }
    });

    this.orderEngine.on('positionClosed', (position: Position, reason: string) => {
      console.log(`[Bot] Position ${position.id} closed via ${reason}`);
    });
  }

  // Handle batch order execution with Jito bundles
  private async handleBatchOrders(
    orders: { order: LimitOrder; price: number }[]
  ): Promise<{ orderId: string; success: boolean; error?: string }[]> {
    // Map orders to include user public keys
    const ordersWithWallets = orders.map(({ order, price }) => {
      const userPublicKey = this.userWallets.get(order.userId);
      if (!userPublicKey) {
        throw new Error(`User wallet not found: ${order.userId}`);
      }
      return { order, userPublicKey };
    });

    console.log(`[Bot] Executing ${orders.length} orders via Jito bundle`);

    // Execute as batch (will use Jito bundles internally)
    const result = await this.swapExecutor.executeBatchSwaps(ordersWithWallets);

    if (result.usedJito) {
      console.log(`[Bot] Jito bundle ${result.bundleId} - tip per user: ${result.tipPerUser} lamports`);
    }

    return result.results;
  }

  // Handle batch position exits with Jito bundles
  private async handleBatchPositionExits(
    positions: { position: Position; price: number; reason: 'stop_loss' | 'take_profit' }[]
  ): Promise<{ positionId: string; success: boolean; error?: string }[]> {
    const results: { positionId: string; success: boolean; error?: string }[] = [];

    // For now, execute position exits individually (could bundle these too)
    for (const { position, price, reason } of positions) {
      const userPublicKey = this.userWallets.get(position.userId);
      if (!userPublicKey) {
        results.push({ positionId: position.id, success: false, error: 'User wallet not found' });
        continue;
      }

      console.log(`[Bot] Closing position ${position.id} via ${reason} at $${price}`);

      const result = await this.swapExecutor.executePositionExit(position, userPublicKey);

      results.push({
        positionId: position.id,
        success: result.success,
        error: result.error
      });
    }

    return results;
  }

  // Start the bot
  async start() {
    console.log('[Bot] Starting...');
    await this.priceMonitor.connect();
    console.log('[Bot] Ready! Jito bundling enabled');
  }

  // Stop the bot
  stop() {
    console.log('[Bot] Stopping...');
    this.priceMonitor.disconnect();
  }

  // Register user wallet
  registerUser(userId: string, publicKey: string) {
    this.userWallets.set(userId, publicKey);
  }

  // Add order
  addOrder(order: LimitOrder) {
    this.orderEngine.addOrder(order);
  }

  // Add position
  addPosition(position: Position) {
    this.orderEngine.addPosition(position);
  }

  // Get stats
  getStats() {
    return this.orderEngine.getStats();
  }

  // Get price
  getPrice(mint: string): number | undefined {
    return this.priceMonitor.getPrice(mint);
  }

  // Enable/disable Jito
  setUseJito(use: boolean) {
    this.swapExecutor.setUseJito(use);
  }
}

// Example usage with Turnkey
async function main() {
  const useTurnkey = process.env.TURNKEY_DA_PRIVATE_KEY ? true : false;

  let signTransaction: (tx: VersionedTransaction, userPubkey: string) => Promise<VersionedTransaction>;

  if (useTurnkey) {
    // Real Turnkey signing
    const { createTurnkeySignerFromEnv } = await import('./turnkey-signer');
    const turnkeySigner = createTurnkeySignerFromEnv();

    // Register user wallets (wallet address must match Turnkey wallet)
    // In production, load these from your database
    const userWallets = [
      { userId: 'user_A', wallet: '5cqiLR7j48oJTjVNSBkdvE4v3zWbjnA1BFPCiuzFgzAF' },
      // Add more users as needed
    ];

    for (const { userId, wallet } of userWallets) {
      turnkeySigner.registerUserWallet(userId, { walletAddress: wallet });
    }

    signTransaction = turnkeySigner.getSignFunction();
    console.log('[Bot] Using Turnkey for transaction signing');
  } else {
    // Mock signing for testing
    signTransaction = async (tx: VersionedTransaction, userPubkey: string) => {
      console.log(`[Mock] Would sign tx for ${userPubkey.slice(0, 8)}...`);
      return tx;
    };
    console.log('[Bot] Using mock signing (set TURNKEY_DA_PRIVATE_KEY for real signing)');
  }

  const bot = new TradingBot(signTransaction, true); // Enable Jito

  // Register users with their wallet addresses
  // These must match the wallets registered with TurnkeySigner
  if (useTurnkey) {
    bot.registerUser('user_A', '5cqiLR7j48oJTjVNSBkdvE4v3zWbjnA1BFPCiuzFgzAF');
  } else {
    // Test wallets for mock mode
    bot.registerUser('user_A', 'WalletA111111111111111111111111111111111111');
    bot.registerUser('user_B', 'WalletB222222222222222222222222222222222222');
    bot.registerUser('user_C', 'WalletC333333333333333333333333333333333333');
    bot.registerUser('user_D', 'WalletD444444444444444444444444444444444444');
  }

  await bot.start();

  // Add orders based on mode
  const SOL = 'So11111111111111111111111111111111111111112';
  const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

  if (useTurnkey) {
    // Real order with Turnkey wallet - buy SOL when price drops to $130
    bot.addOrder({
      id: 'order_1',
      userId: 'user_A',
      inputMint: USDC,
      outputMint: SOL,
      inputAmount: 1_000_000, // 1 USDC (6 decimals)
      triggerPrice: 130,
      side: 'buy',
      status: 'pending',
      createdAt: new Date(),
      stopLoss: 125,
      takeProfit: 150
    });
  } else {
    // Test orders for mock mode - multiple users at same trigger price
    bot.addOrder({
      id: 'order_1',
      userId: 'user_A',
      inputMint: USDC,
      outputMint: SOL,
      inputAmount: 100_000_000,
      triggerPrice: 130,
      side: 'buy',
      status: 'pending',
      createdAt: new Date(),
      stopLoss: 125,
      takeProfit: 150
    });

    bot.addOrder({
      id: 'order_2',
      userId: 'user_B',
      inputMint: USDC,
      outputMint: SOL,
      inputAmount: 200_000_000,
      triggerPrice: 130,
      side: 'buy',
      status: 'pending',
      createdAt: new Date(),
      stopLoss: 120,
      takeProfit: 160
    });

    bot.addOrder({
      id: 'order_3',
      userId: 'user_C',
      inputMint: USDC,
      outputMint: SOL,
      inputAmount: 150_000_000,
      triggerPrice: 130,
      side: 'buy',
      status: 'pending',
      createdAt: new Date()
    });

    bot.addOrder({
      id: 'order_4',
      userId: 'user_D',
      inputMint: USDC,
      outputMint: SOL,
      inputAmount: 50_000_000,
      triggerPrice: 130,
      side: 'buy',
      status: 'pending',
      createdAt: new Date()
    });
  }

  console.log('\n[Bot] Stats:', bot.getStats());
  console.log('[Bot] Monitoring prices... When SOL hits $130, all 4 orders will bundle!');
  console.log('[Bot] Press Ctrl+C to stop\n');

  process.on('SIGINT', () => {
    bot.stop();
    process.exit(0);
  });
}

if (require.main === module) {
  main().catch(console.error);
}
