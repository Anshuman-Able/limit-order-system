import {
  Connection,
  PublicKey,
  TransactionInstruction,
  SystemProgram,
  SYSVAR_RENT_PUBKEY,
} from '@solana/web3.js';
import {
  TOKEN_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  getAssociatedTokenAddress,
} from '@solana/spl-token';
import BN from 'bn.js';

// Titan Limit Order Program
const TITAN_LIMIT_ORDER_PROGRAM = new PublicKey('TitanLozLMhczcwrioEguG2aAmiATAPXdYpBg3DbeKK');
const FEE_RECEIVER = new PublicKey('Bq5ZzfiU3vTiJPrBJFcr98BnUy9Wc1dg9ASeycB2tX1C');

// Time-in-force options
export enum TimeInForce {
  GoodTillCancelled = 0,  // Allows partial fills until manual cancellation
  TakeCancelsOrder = 1,   // Closes after any fill
  AllOrNothing = 2,       // Requires complete execution
  ImmediateOrCancel = 3,  // Must fill entirely at creation
  FillOrKill = 4,         // AllOrNothing executed immediately
}

// Order status
export enum OrderStatus {
  Open = 0,
  Filled = 1,
  Cancelled = 2,
  Expired = 3,
}

export interface LimitOrderParams {
  maker: PublicKey;
  inputMint: PublicKey;
  outputMint: PublicKey;
  amount: BN;              // Amount to sell (in raw units)
  priceBase: BN;           // Price numerator
  priceExponent: number;   // Price = priceBase * 10^(-priceExponent)
  expirationSlot?: BN;     // Optional expiration
  timeInForce: TimeInForce;
  feeTicks: number;        // Fee in 25 bps units (1 = 0.25%, 4 = 1%)
}

export interface TakeOrderParams {
  taker: PublicKey;
  orderAccount: PublicKey;
  amount: BN;              // Amount to take from order
  maxCostLimit?: BN;       // Max output tokens willing to pay
  feeTicks: number;
}

// Derive order PDA
export function deriveOrderPDA(
  maker: PublicKey,
  inputMint: PublicKey,
  outputMint: PublicKey,
  nonce: BN
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [
      Buffer.from('order'),
      maker.toBuffer(),
      inputMint.toBuffer(),
      outputMint.toBuffer(),
      nonce.toArrayLike(Buffer, 'le', 8),
    ],
    TITAN_LIMIT_ORDER_PROGRAM
  );
}

// Derive vault PDA for holding tokens
export function deriveVaultPDA(
  orderAccount: PublicKey
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [Buffer.from('vault'), orderAccount.toBuffer()],
    TITAN_LIMIT_ORDER_PROGRAM
  );
}

// Create limit order instruction
export async function createLimitOrderInstruction(
  params: LimitOrderParams,
  nonce: BN
): Promise<TransactionInstruction> {
  const [orderAccount] = deriveOrderPDA(
    params.maker,
    params.inputMint,
    params.outputMint,
    nonce
  );
  const [vault] = deriveVaultPDA(orderAccount);

  const makerInputAta = await getAssociatedTokenAddress(
    params.inputMint,
    params.maker
  );

  // Instruction data layout:
  // [0]: discriminator (1 = Create)
  // [1-8]: amount (u64 LE)
  // [9-16]: priceBase (u64 LE)
  // [17]: priceExponent (u8)
  // [18-25]: expirationSlot (u64 LE, optional)
  // [26]: timeInForce (u8)
  // [27]: feeTicks (u8)

  const data = Buffer.alloc(28);
  data.writeUInt8(1, 0); // Create discriminator
  params.amount.toArrayLike(Buffer, 'le', 8).copy(data, 1);
  params.priceBase.toArrayLike(Buffer, 'le', 8).copy(data, 9);
  data.writeUInt8(params.priceExponent, 17);
  (params.expirationSlot || new BN(0)).toArrayLike(Buffer, 'le', 8).copy(data, 18);
  data.writeUInt8(params.timeInForce, 26);
  data.writeUInt8(params.feeTicks, 27);

  return new TransactionInstruction({
    programId: TITAN_LIMIT_ORDER_PROGRAM,
    keys: [
      { pubkey: params.maker, isSigner: true, isWritable: true },
      { pubkey: orderAccount, isSigner: false, isWritable: true },
      { pubkey: vault, isSigner: false, isWritable: true },
      { pubkey: makerInputAta, isSigner: false, isWritable: true },
      { pubkey: params.inputMint, isSigner: false, isWritable: false },
      { pubkey: params.outputMint, isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
    ],
    data,
  });
}

// Take (fill) order instruction
export async function takeOrderInstruction(
  params: TakeOrderParams,
  orderData: {
    maker: PublicKey;
    inputMint: PublicKey;
    outputMint: PublicKey;
  }
): Promise<TransactionInstruction> {
  const [vault] = deriveVaultPDA(params.orderAccount);

  const takerInputAta = await getAssociatedTokenAddress(
    orderData.inputMint,
    params.taker
  );
  const takerOutputAta = await getAssociatedTokenAddress(
    orderData.outputMint,
    params.taker
  );
  const makerOutputAta = await getAssociatedTokenAddress(
    orderData.outputMint,
    orderData.maker
  );
  const feeReceiverAta = await getAssociatedTokenAddress(
    orderData.outputMint,
    FEE_RECEIVER
  );

  // Instruction data:
  // [0]: discriminator (2 = Take)
  // [1-8]: amount (u64 LE)
  // [9-16]: maxCostLimit (u64 LE, optional - use max if not set)
  // [17]: feeTicks (u8)

  const data = Buffer.alloc(18);
  data.writeUInt8(2, 0); // Take discriminator
  params.amount.toArrayLike(Buffer, 'le', 8).copy(data, 1);
  (params.maxCostLimit || new BN('18446744073709551615')).toArrayLike(Buffer, 'le', 8).copy(data, 9);
  data.writeUInt8(params.feeTicks, 17);

  return new TransactionInstruction({
    programId: TITAN_LIMIT_ORDER_PROGRAM,
    keys: [
      { pubkey: params.taker, isSigner: true, isWritable: true },
      { pubkey: params.orderAccount, isSigner: false, isWritable: true },
      { pubkey: vault, isSigner: false, isWritable: true },
      { pubkey: orderData.maker, isSigner: false, isWritable: true },
      { pubkey: takerInputAta, isSigner: false, isWritable: true },
      { pubkey: takerOutputAta, isSigner: false, isWritable: true },
      { pubkey: makerOutputAta, isSigner: false, isWritable: true },
      { pubkey: feeReceiverAta, isSigner: false, isWritable: true },
      { pubkey: FEE_RECEIVER, isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data,
  });
}

// Cancel order instruction
export function cancelOrderInstruction(
  maker: PublicKey,
  orderAccount: PublicKey,
  inputMint: PublicKey
): TransactionInstruction {
  const data = Buffer.alloc(1);
  data.writeUInt8(3, 0); // Cancel discriminator

  return new TransactionInstruction({
    programId: TITAN_LIMIT_ORDER_PROGRAM,
    keys: [
      { pubkey: maker, isSigner: true, isWritable: true },
      { pubkey: orderAccount, isSigner: false, isWritable: true },
      { pubkey: inputMint, isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data,
  });
}

// Helper: Calculate price components from decimal price
export function priceToComponents(
  price: number,
  inputDecimals: number,
  outputDecimals: number
): { priceBase: BN; priceExponent: number } {
  // Price = (outputAmount / 10^outputDecimals) / (inputAmount / 10^inputDecimals)
  // Rearranged: outputAmount = inputAmount * price * 10^(outputDecimals - inputDecimals)

  const decimalAdjustment = outputDecimals - inputDecimals;
  const adjustedPrice = price * Math.pow(10, 6); // Use 6 decimal precision
  const priceExponent = 6 - decimalAdjustment;

  return {
    priceBase: new BN(Math.floor(adjustedPrice)),
    priceExponent: Math.max(0, priceExponent),
  };
}

// Example usage
async function example() {
  const connection = new Connection('https://api.mainnet-beta.solana.com');

  // Your wallet public key
  const maker = new PublicKey('YOUR_WALLET_PUBKEY');

  // Create a limit order: Sell 1 SOL for 150 USDC
  const SOL_MINT = new PublicKey('So11111111111111111111111111111111111111112');
  const USDC_MINT = new PublicKey('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');

  const { priceBase, priceExponent } = priceToComponents(150, 9, 6); // SOL=9 dec, USDC=6 dec

  const orderParams: LimitOrderParams = {
    maker,
    inputMint: SOL_MINT,
    outputMint: USDC_MINT,
    amount: new BN(1_000_000_000), // 1 SOL
    priceBase,
    priceExponent,
    timeInForce: TimeInForce.GoodTillCancelled,
    feeTicks: 4, // 1% fee (4 * 25 bps)
  };

  const nonce = new BN(Date.now()); // Use timestamp as nonce
  const createIx = await createLimitOrderInstruction(orderParams, nonce);

  console.log('Limit order instruction created');
  console.log('Order PDA:', deriveOrderPDA(maker, SOL_MINT, USDC_MINT, nonce)[0].toBase58());

  // To execute: add createIx to a transaction and sign with your wallet
}

// Run example if called directly
if (require.main === module) {
  example().catch(console.error);
}
