import {
  Connection,
  PublicKey,
  VersionedTransaction,
  TransactionMessage,
  SystemProgram,
  LAMPORTS_PER_SOL,
} from '@solana/web3.js';

// Jito Block Engine endpoints
const JITO_ENDPOINTS = {
  mainnet: 'https://mainnet.block-engine.jito.wtf/api/v1/bundles',
  amsterdam: 'https://amsterdam.mainnet.block-engine.jito.wtf/api/v1/bundles',
  frankfurt: 'https://frankfurt.mainnet.block-engine.jito.wtf/api/v1/bundles',
  ny: 'https://ny.mainnet.block-engine.jito.wtf/api/v1/bundles',
  tokyo: 'https://tokyo.mainnet.block-engine.jito.wtf/api/v1/bundles',
};

// Jito tip accounts (randomly select one)
const JITO_TIP_ACCOUNTS = [
  '96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5',
  'HFqU5x63VTqvQss8hp11i4bVmkekGTo46LjNiJ2njS',
  'Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY',
  'ADaUMid9yfUytqMBgopwjb2DTLSLzEH6DhB7bYQK5xnv',
  'DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLWNDXjh',
  'ADuUkR4vqLUMWXxW9gh6D6L8pMSawimctcNZ5pGwDcEt',
  'DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL',
  '3AVi9Tg9Uo68tJfuvoKvqKNWKkC5wPdSSdeBnizKZ6jT',
];

const JITO_TIP_LAMPORTS = 0.001 * LAMPORTS_PER_SOL; // 0.001 SOL fixed tip

export interface BundleTransaction {
  transaction: VersionedTransaction;
  userPublicKey: string;
  orderId: string;
}

export interface BundleResult {
  success: boolean;
  bundleId?: string;
  transactions: {
    orderId: string;
    success: boolean;
    error?: string;
  }[];
  error?: string;
}

export class JitoBundler {
  private connection: Connection;
  private jitoEndpoint: string;

  constructor(connection: Connection, region: keyof typeof JITO_ENDPOINTS = 'mainnet') {
    this.connection = connection;
    this.jitoEndpoint = JITO_ENDPOINTS[region];
  }

  // Get random Jito tip account
  private getRandomTipAccount(): PublicKey {
    const index = Math.floor(Math.random() * JITO_TIP_ACCOUNTS.length);
    return new PublicKey(JITO_TIP_ACCOUNTS[index]);
  }

  // Create tip transaction that collects from all users
  async createTipTransaction(
    userPublicKeys: string[],
    recentBlockhash: string
  ): Promise<VersionedTransaction> {
    const tipPerUser = Math.ceil(JITO_TIP_LAMPORTS / userPublicKeys.length);
    const tipAccount = this.getRandomTipAccount();

    // Create transfer instructions from each user
    const instructions = userPublicKeys.map(userPubkey =>
      SystemProgram.transfer({
        fromPubkey: new PublicKey(userPubkey),
        toPubkey: tipAccount,
        lamports: tipPerUser,
      })
    );

    // Use first user as fee payer for the tip tx
    const message = new TransactionMessage({
      payerKey: new PublicKey(userPublicKeys[0]),
      recentBlockhash,
      instructions,
    }).compileToV0Message();

    return new VersionedTransaction(message);
  }

  // Create a bundle from multiple transactions
  async createBundle(
    transactions: BundleTransaction[],
    signTransaction: (tx: VersionedTransaction, userPubkey: string) => Promise<VersionedTransaction>
  ): Promise<{ bundle: VersionedTransaction[]; tipPerUser: number }> {
    if (transactions.length === 0) {
      throw new Error('No transactions to bundle');
    }

    if (transactions.length > 4) {
      throw new Error('Max 4 transactions per bundle (+ 1 tip)');
    }

    const recentBlockhash = (await this.connection.getLatestBlockhash()).blockhash;
    const userPublicKeys = transactions.map(t => t.userPublicKey);
    const tipPerUser = Math.ceil(JITO_TIP_LAMPORTS / transactions.length);

    // Create and sign tip transaction
    const tipTx = await this.createTipTransaction(userPublicKeys, recentBlockhash);

    // Sign all transactions (including tip tx which needs all users to sign)
    const signedTransactions: VersionedTransaction[] = [];

    // Sign each swap transaction
    for (const tx of transactions) {
      const signed = await signTransaction(tx.transaction, tx.userPublicKey);
      signedTransactions.push(signed);
    }

    // Sign tip transaction (needs signature from all users)
    let signedTipTx = tipTx;
    for (const userPubkey of userPublicKeys) {
      signedTipTx = await signTransaction(signedTipTx, userPubkey);
    }
    signedTransactions.push(signedTipTx);

    return { bundle: signedTransactions, tipPerUser };
  }

  // Submit bundle to Jito
  async submitBundle(bundle: VersionedTransaction[]): Promise<string> {
    const encodedTransactions = bundle.map(tx =>
      Buffer.from(tx.serialize()).toString('base64')
    );

    const response = await fetch(this.jitoEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'sendBundle',
        params: [encodedTransactions],
      }),
    });

    const result = await response.json();

    if (result.error) {
      throw new Error(result.error.message || 'Bundle submission failed');
    }

    return result.result; // Bundle ID
  }

  // Check bundle status
  async getBundleStatus(bundleId: string): Promise<any> {
    const response = await fetch(this.jitoEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'getBundleStatuses',
        params: [[bundleId]],
      }),
    });

    const result = await response.json();
    return result.result?.value?.[0] || null;
  }

  // Wait for bundle confirmation
  async waitForBundle(bundleId: string, timeoutMs: number = 30000): Promise<boolean> {
    const startTime = Date.now();

    while (Date.now() - startTime < timeoutMs) {
      const status = await this.getBundleStatus(bundleId);

      if (status?.confirmation_status === 'confirmed' || status?.confirmation_status === 'finalized') {
        return true;
      }

      if (status?.err) {
        throw new Error('Bundle failed: ' + JSON.stringify(status.err));
      }

      // Wait 1 second before checking again
      await new Promise(resolve => setTimeout(resolve, 1000));
    }

    return false; // Timeout
  }

  // Get tip amount per user for a given bundle size
  getTipPerUser(bundleSize: number): number {
    return Math.ceil(JITO_TIP_LAMPORTS / bundleSize);
  }

  // Get tip amount in SOL
  getTipPerUserSOL(bundleSize: number): number {
    return this.getTipPerUser(bundleSize) / LAMPORTS_PER_SOL;
  }
}

// Group orders into bundles of max 4
export function groupIntoBundles<T>(items: T[], maxPerBundle: number = 4): T[][] {
  const bundles: T[][] = [];

  for (let i = 0; i < items.length; i += maxPerBundle) {
    bundles.push(items.slice(i, i + maxPerBundle));
  }

  return bundles;
}
