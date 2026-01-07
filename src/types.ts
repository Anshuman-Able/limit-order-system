// Order and Position Types

export interface LimitOrder {
  id: string;
  userId: string;
  inputMint: string;      // Token to sell
  outputMint: string;     // Token to buy
  inputAmount: number;    // Raw amount (with decimals)
  triggerPrice: number;   // Price in USDC to trigger
  side: 'buy' | 'sell';   // buy = price drops to X, sell = price rises to X
  status: 'pending' | 'executing' | 'filled' | 'cancelled';
  createdAt: Date;

  // After fill, create position with these
  stopLoss?: number;      // Exit if price drops to this
  takeProfit?: number;    // Exit if price rises to this
}

export interface Position {
  id: string;
  userId: string;
  orderId: string;        // Original order that created this
  mint: string;           // Token held
  entryPrice: number;     // Price at which we entered
  amount: number;         // Amount of tokens held
  stopLoss?: number;
  takeProfit?: number;
  status: 'active' | 'closing' | 'closed';
  createdAt: Date;
}

export interface PriceUpdate {
  mint: string;
  price: number;          // Price in USDC
  timestamp: number;
}

export type OrderCallback = (order: LimitOrder, price: number) => Promise<void>;
export type BatchOrderCallback = (orders: { order: LimitOrder; price: number }[]) => Promise<{ orderId: string; success: boolean; error?: string }[]>;
export type PositionCallback = (position: Position, price: number, reason: 'stop_loss' | 'take_profit') => Promise<void>;
export type BatchPositionCallback = (positions: { position: Position; price: number; reason: 'stop_loss' | 'take_profit' }[]) => Promise<{ positionId: string; success: boolean; error?: string }[]>;
