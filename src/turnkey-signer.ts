import { Turnkey } from "@turnkey/sdk-server";
import { VersionedTransaction } from "@solana/web3.js";

export interface TurnkeyConfig {
  apiBaseUrl?: string;
  apiPrivateKey: string;
  apiPublicKey: string;
  defaultOrganizationId: string;
}

export interface UserWalletConfig {
  walletAddress: string;
  organizationId?: string; // Optional: if user has different sub-org
}

export class TurnkeySigner {
  private turnkeyClient: ReturnType<Turnkey["apiClient"]>;
  private defaultOrgId: string;
  private userWallets: Map<string, UserWalletConfig> = new Map();

  constructor(config: TurnkeyConfig) {
    const turnkey = new Turnkey({
      apiBaseUrl: config.apiBaseUrl || "https://api.turnkey.com",
      apiPrivateKey: config.apiPrivateKey,
      apiPublicKey: config.apiPublicKey,
      defaultOrganizationId: config.defaultOrganizationId,
    });
    this.turnkeyClient = turnkey.apiClient();
    this.defaultOrgId = config.defaultOrganizationId;
  }

  // Register a user's wallet for signing
  registerUserWallet(userId: string, config: UserWalletConfig) {
    this.userWallets.set(userId, config);
    console.log(`[TurnkeySigner] Registered wallet for user ${userId}: ${config.walletAddress.slice(0, 8)}...`);
  }

  // Get the sign function that matches TradingBot's expected interface
  getSignFunction(): (tx: VersionedTransaction, userPubkey: string) => Promise<VersionedTransaction> {
    return this.signTransaction.bind(this);
  }

  // Sign a transaction for a user
  async signTransaction(
    tx: VersionedTransaction,
    userPubkey: string
  ): Promise<VersionedTransaction> {
    // Find wallet config - userPubkey IS the wallet address
    const walletConfig = this.findWalletConfig(userPubkey);
    if (!walletConfig) {
      throw new Error(`No wallet registered for pubkey: ${userPubkey}`);
    }

    // Serialize unsigned transaction to hex
    const unsignedTxHex = Buffer.from(tx.serialize()).toString("hex");

    console.log(`[TurnkeySigner] Signing tx for ${userPubkey.slice(0, 8)}...`);

    // Sign with Turnkey
    const { signedTransaction } = await this.turnkeyClient.signTransaction({
      signWith: walletConfig.walletAddress,
      type: "TRANSACTION_TYPE_SOLANA",
      unsignedTransaction: unsignedTxHex,
    });

    if (!signedTransaction) {
      throw new Error(`Turnkey failed to sign transaction for ${userPubkey}`);
    }

    // Convert signed hex back to VersionedTransaction
    const signedBuffer = Buffer.from(signedTransaction, "hex");
    const signedTx = VersionedTransaction.deserialize(signedBuffer);

    console.log(`[TurnkeySigner] Transaction signed for ${userPubkey.slice(0, 8)}...`);
    return signedTx;
  }

  // Find wallet config by pubkey (wallet address)
  private findWalletConfig(pubkey: string): UserWalletConfig | undefined {
    // First check if pubkey directly matches a registered wallet
    for (const config of this.userWallets.values()) {
      if (config.walletAddress === pubkey) {
        return config;
      }
    }
    return undefined;
  }

  // Sign multiple transactions (for Jito bundles where tip tx needs multiple signatures)
  async signMultiple(
    tx: VersionedTransaction,
    userPubkeys: string[]
  ): Promise<VersionedTransaction> {
    let signedTx = tx;
    for (const pubkey of userPubkeys) {
      signedTx = await this.signTransaction(signedTx, pubkey);
    }
    return signedTx;
  }
}

// Create signer from environment variables
export function createTurnkeySignerFromEnv(): TurnkeySigner {
  const apiPrivateKey = process.env.TURNKEY_DA_PRIVATE_KEY;
  const apiPublicKey = process.env.TURNKEY_DA_PUBLIC_KEY;
  const orgId = process.env.USER_SUB_ORGANIZATION_ID;

  if (!apiPrivateKey || !apiPublicKey || !orgId) {
    throw new Error(
      "Missing Turnkey environment variables: TURNKEY_DA_PRIVATE_KEY, TURNKEY_DA_PUBLIC_KEY, USER_SUB_ORGANIZATION_ID"
    );
  }

  return new TurnkeySigner({
    apiPrivateKey,
    apiPublicKey,
    defaultOrganizationId: orgId,
  });
}
