import { Connection, VersionedTransaction, LAMPORTS_PER_SOL } from '@solana/web3.js';
import { LimitOrder, Position } from './types';
import { JitoBundler, BundleTransaction, groupIntoBundles, BundleResult } from './jito-bundler';

// Jupiter API endpoint
const JUPITER_API = 'https://quote-api.jup.ag/v6';
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

export interface SwapResult {
  success: boolean;
  txSignature?: string;
  inputAmount: number;
  outputAmount: number;
  error?: string;
}

export interface BatchSwapResult {
  bundleId?: string;
  results: {
    orderId: string;
    success: boolean;
    txSignature?: string;
    error?: string;
  }[];
  usedJito: boolean;
  tipPerUser?: number;
}

export class SwapExecutor {
  private connection: Connection;
  private signTransaction: (tx: VersionedTransaction, userPubkey: string) => Promise<VersionedTransaction>;
  private jitoBundler: JitoBundler;
  private useJito: boolean;

  constructor(
    rpcUrl: string,
    signTransaction: (tx: VersionedTransaction, userPubkey: string) => Promise<VersionedTransaction>,
    useJito: boolean = true
  ) {
    this.connection = new Connection(rpcUrl, 'confirmed');
    this.signTransaction = signTransaction;
    this.jitoBundler = new JitoBundler(this.connection);
    this.useJito = useJito;
  }

  // Get quote from Jupiter
  async getQuote(
    inputMint: string,
    outputMint: string,
    amount: number,
    slippageBps: number = 100
  ): Promise<any> {
    const params = new URLSearchParams({
      inputMint,
      outputMint,
      amount: amount.toString(),
      slippageBps: slippageBps.toString()
    });
    const url = JUPITER_API + '/quote?' + params.toString();
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error('Quote failed: ' + response.statusText);
    }
    return response.json();
  }

  // Get swap transaction from Jupiter (unsigned)
  async getSwapTransaction(
    quote: any,
    userPublicKey: string
  ): Promise<VersionedTransaction> {
    const response = await fetch(JUPITER_API + '/swap', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        quoteResponse: quote,
        userPublicKey,
        wrapAndUnwrapSol: true,
        dynamicComputeUnitLimit: true,
        prioritizationFeeLamports: 'auto'
      })
    });

    if (!response.ok) {
      throw new Error('Swap transaction failed: ' + response.statusText);
    }

    const data = await response.json();
    const txBuffer = Buffer.from(data.swapTransaction, 'base64');
    return VersionedTransaction.deserialize(txBuffer);
  }

  // Execute single swap (fallback when Jito fails or single order)
  async executeSwap(
    inputMint: string,
    outputMint: string,
    amount: number,
    userPublicKey: string,
    slippageBps: number = 100
  ): Promise<SwapResult> {
    try {
      console.log('[SwapExecutor] Getting quote:', amount, inputMint.slice(0, 8), '->', outputMint.slice(0, 8));

      const quote = await this.getQuote(inputMint, outputMint, amount, slippageBps);
      console.log('[SwapExecutor] Quote received:', quote.outAmount, 'output');

      const tx = await this.getSwapTransaction(quote, userPublicKey);
      const signedTx = await this.signTransaction(tx, userPublicKey);

      const txSignature = await this.connection.sendTransaction(signedTx, {
        skipPreflight: false,
        maxRetries: 3
      });

      console.log('[SwapExecutor] Transaction sent:', txSignature);

      const confirmation = await this.connection.confirmTransaction(txSignature, 'confirmed');
      if (confirmation.value.err) {
        throw new Error('Transaction failed: ' + JSON.stringify(confirmation.value.err));
      }

      return {
        success: true,
        txSignature,
        inputAmount: amount,
        outputAmount: parseInt(quote.outAmount)
      };
    } catch (error: any) {
      console.error('[SwapExecutor] Swap failed:', error.message);
      return {
        success: false,
        inputAmount: amount,
        outputAmount: 0,
        error: error.message
      };
    }
  }

  // Execute multiple orders as Jito bundle
  async executeBatchSwaps(
    orders: { order: LimitOrder; userPublicKey: string }[]
  ): Promise<BatchSwapResult> {
    // If single order or Jito disabled, use regular execution
    if (orders.length === 1 || !this.useJito) {
      return this.executeBatchSequential(orders);
    }

    console.log(`[SwapExecutor] Bundling ${orders.length} orders with Jito`);

    // Group into bundles of max 4
    const bundles = groupIntoBundles(orders, 4);
    const allResults: BatchSwapResult['results'] = [];
    let lastBundleId: string | undefined;
    const tipPerUser = this.jitoBundler.getTipPerUser(Math.min(orders.length, 4));

    for (const bundle of bundles) {
      try {
        const result = await this.executeJitoBundle(bundle);
        allResults.push(...result.results);
        lastBundleId = result.bundleId;
      } catch (error: any) {
        console.error('[SwapExecutor] Jito bundle failed, falling back to sequential:', error.message);
        // Fallback to sequential for this bundle
        const fallbackResult = await this.executeBatchSequential(bundle);
        allResults.push(...fallbackResult.results);
      }
    }

    return {
      bundleId: lastBundleId,
      results: allResults,
      usedJito: true,
      tipPerUser
    };
  }

  // Execute a single Jito bundle (max 4 orders)
  private async executeJitoBundle(
    orders: { order: LimitOrder; userPublicKey: string }[]
  ): Promise<{ bundleId: string; results: BatchSwapResult['results'] }> {
    const bundleTransactions: BundleTransaction[] = [];

    // Create swap transactions for each order
    for (const { order, userPublicKey } of orders) {
      try {
        const quote = await this.getQuote(
          order.inputMint,
          order.outputMint,
          order.inputAmount
        );
        const tx = await this.getSwapTransaction(quote, userPublicKey);

        bundleTransactions.push({
          transaction: tx,
          userPublicKey,
          orderId: order.id
        });
      } catch (error: any) {
        console.error(`[SwapExecutor] Failed to create tx for order ${order.id}:`, error.message);
      }
    }

    if (bundleTransactions.length === 0) {
      throw new Error('No valid transactions to bundle');
    }

    // Create and submit bundle
    const { bundle, tipPerUser } = await this.jitoBundler.createBundle(
      bundleTransactions,
      this.signTransaction
    );

    console.log(`[SwapExecutor] Submitting Jito bundle with ${bundle.length} txs (tip: ${tipPerUser / LAMPORTS_PER_SOL} SOL/user)`);

    const bundleId = await this.jitoBundler.submitBundle(bundle);
    console.log(`[SwapExecutor] Bundle submitted: ${bundleId}`);

    // Wait for confirmation
    const confirmed = await this.jitoBundler.waitForBundle(bundleId, 30000);

    if (!confirmed) {
      throw new Error('Bundle confirmation timeout');
    }

    console.log(`[SwapExecutor] Bundle confirmed: ${bundleId}`);

    return {
      bundleId,
      results: bundleTransactions.map(tx => ({
        orderId: tx.orderId,
        success: true
      }))
    };
  }

  // Fallback: Execute orders sequentially
  private async executeBatchSequential(
    orders: { order: LimitOrder; userPublicKey: string }[]
  ): Promise<BatchSwapResult> {
    const results: BatchSwapResult['results'] = [];

    for (const { order, userPublicKey } of orders) {
      const result = await this.executeSwap(
        order.inputMint,
        order.outputMint,
        order.inputAmount,
        userPublicKey
      );

      results.push({
        orderId: order.id,
        success: result.success,
        txSignature: result.txSignature,
        error: result.error
      });
    }

    return {
      results,
      usedJito: false
    };
  }

  // Execute single order
  async executeOrder(order: LimitOrder, userPublicKey: string): Promise<SwapResult> {
    return this.executeSwap(
      order.inputMint,
      order.outputMint,
      order.inputAmount,
      userPublicKey
    );
  }

  // Execute position exit
  async executePositionExit(
    position: Position,
    userPublicKey: string,
    outputMint: string = USDC_MINT
  ): Promise<SwapResult> {
    return this.executeSwap(
      position.mint,
      outputMint,
      position.amount,
      userPublicKey
    );
  }

  // Enable/disable Jito bundling
  setUseJito(use: boolean) {
    this.useJito = use;
  }
}
