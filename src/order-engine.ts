import { EventEmitter } from 'events';
import { LimitOrder, Position, PriceUpdate, BatchOrderCallback, BatchPositionCallback } from './types';
import { PriceMonitor } from './price-monitor';

export class OrderEngine extends EventEmitter {
  private priceMonitor: PriceMonitor;
  private orders: Map<string, LimitOrder> = new Map();
  private positions: Map<string, Position> = new Map();
  private onBatchOrders: BatchOrderCallback;
  private onBatchPositionExit: BatchPositionCallback;
  private isProcessing: boolean = false;

  constructor(
    priceMonitor: PriceMonitor,
    onBatchOrders: BatchOrderCallback,
    onBatchPositionExit: BatchPositionCallback
  ) {
    super();
    this.priceMonitor = priceMonitor;
    this.onBatchOrders = onBatchOrders;
    this.onBatchPositionExit = onBatchPositionExit;

    // Listen to price updates
    this.priceMonitor.on('price', (update: PriceUpdate) => {
      this.processUpdate(update);
    });
  }

  private async processUpdate(update: PriceUpdate) {
    if (this.isProcessing) return;
    this.isProcessing = true;

    try {
      await Promise.all([
        this.checkOrders(update),
        this.checkPositions(update)
      ]);
    } finally {
      this.isProcessing = false;
    }
  }

  // Add order
  addOrder(order: LimitOrder) {
    this.orders.set(order.id, order);
    const mintToWatch = order.side === 'buy' ? order.outputMint : order.inputMint;
    this.priceMonitor.watchMint(mintToWatch);
    console.log(`[OrderEngine] Added order ${order.id} - ${order.side} at $${order.triggerPrice}`);
  }

  // Remove order
  removeOrder(orderId: string) {
    const order = this.orders.get(orderId);
    if (order) {
      this.orders.delete(orderId);
      const mintToWatch = order.side === 'buy' ? order.outputMint : order.inputMint;
      const stillNeeded = Array.from(this.orders.values()).some(o =>
        (o.side === 'buy' ? o.outputMint : o.inputMint) === mintToWatch
      );
      if (!stillNeeded) {
        this.priceMonitor.unwatchMint(mintToWatch);
      }
    }
  }

  // Add position
  addPosition(position: Position) {
    this.positions.set(position.id, position);
    this.priceMonitor.watchMint(position.mint);
    console.log(`[OrderEngine] Added position ${position.id} - entry: $${position.entryPrice}, SL: $${position.stopLoss}, TP: $${position.takeProfit}`);
  }

  // Remove position
  removePosition(positionId: string) {
    const position = this.positions.get(positionId);
    if (position) {
      this.positions.delete(positionId);
      const stillNeeded = Array.from(this.positions.values()).some(p => p.mint === position.mint) ||
        Array.from(this.orders.values()).some(o =>
          (o.side === 'buy' ? o.outputMint : o.inputMint) === position.mint
        );
      if (!stillNeeded) {
        this.priceMonitor.unwatchMint(position.mint);
      }
    }
  }

  // Check and execute triggered orders (BATCH with Jito)
  private async checkOrders(update: PriceUpdate) {
    // Collect all triggered orders
    const triggeredOrders: { order: LimitOrder; price: number }[] = [];

    for (const order of this.orders.values()) {
      if (order.status !== 'pending') continue;

      const mintToCheck = order.side === 'buy' ? order.outputMint : order.inputMint;
      if (mintToCheck !== update.mint) continue;

      if (this.isOrderTriggered(order, update.price)) {
        order.status = 'executing';
        triggeredOrders.push({ order, price: update.price });
        this.emit('orderTriggered', order, update.price);
      }
    }

    if (triggeredOrders.length === 0) return;

    console.log(`[OrderEngine] ${triggeredOrders.length} orders triggered at $${update.price} - sending to Jito bundler`);

    try {
      // Execute as batch (will use Jito bundles)
      const results = await this.onBatchOrders(triggeredOrders);

      // Process results
      let successCount = 0;
      let failCount = 0;

      for (const result of results) {
        const order = this.orders.get(result.orderId);
        if (!order) continue;

        if (result.success) {
          order.status = 'filled';
          this.emit('orderFilled', order);
          successCount++;
        } else {
          order.status = 'pending'; // Retry later
          this.emit('orderError', order, new Error(result.error || 'Unknown error'));
          failCount++;
        }
      }

      console.log(`[OrderEngine] Batch result: ${successCount} filled, ${failCount} failed`);
    } catch (err: any) {
      console.error('[OrderEngine] Batch execution failed:', err.message);
      // Reset all orders to pending for retry
      for (const { order } of triggeredOrders) {
        order.status = 'pending';
        this.emit('orderError', order, err);
      }
    }
  }

  private isOrderTriggered(order: LimitOrder, currentPrice: number): boolean {
    if (order.side === 'buy') {
      return currentPrice <= order.triggerPrice;
    } else {
      return currentPrice >= order.triggerPrice;
    }
  }

  // Check and execute triggered positions (SL/TP) - BATCH with Jito
  private async checkPositions(update: PriceUpdate) {
    const triggeredPositions: { position: Position; price: number; reason: 'stop_loss' | 'take_profit' }[] = [];

    for (const position of this.positions.values()) {
      if (position.status !== 'active') continue;
      if (position.mint !== update.mint) continue;

      // Check stop loss
      if (position.stopLoss && update.price <= position.stopLoss) {
        position.status = 'closing';
        triggeredPositions.push({ position, price: update.price, reason: 'stop_loss' });
        this.emit('stopLossTriggered', position, update.price);
        continue;
      }

      // Check take profit
      if (position.takeProfit && update.price >= position.takeProfit) {
        position.status = 'closing';
        triggeredPositions.push({ position, price: update.price, reason: 'take_profit' });
        this.emit('takeProfitTriggered', position, update.price);
      }
    }

    if (triggeredPositions.length === 0) return;

    console.log(`[OrderEngine] ${triggeredPositions.length} positions triggered at $${update.price} - sending to Jito bundler`);

    try {
      const results = await this.onBatchPositionExit(triggeredPositions);

      let successCount = 0;
      let failCount = 0;

      for (const result of results) {
        const position = this.positions.get(result.positionId);
        if (!position) continue;

        if (result.success) {
          position.status = 'closed';
          this.emit('positionClosed', position, triggeredPositions.find(p => p.position.id === result.positionId)?.reason);
          successCount++;
        } else {
          position.status = 'active'; // Retry later
          this.emit('positionError', position, new Error(result.error || 'Unknown error'));
          failCount++;
        }
      }

      console.log(`[OrderEngine] Position exits: ${successCount} closed, ${failCount} failed`);
    } catch (err: any) {
      console.error('[OrderEngine] Batch position exit failed:', err.message);
      for (const { position } of triggeredPositions) {
        position.status = 'active';
        this.emit('positionError', position, err);
      }
    }
  }

  // Load orders from database
  loadOrders(orders: LimitOrder[]) {
    for (const order of orders) {
      this.addOrder(order);
    }
    console.log(`[OrderEngine] Loaded ${orders.length} orders`);
  }

  // Load positions from database
  loadPositions(positions: Position[]) {
    for (const position of positions) {
      this.addPosition(position);
    }
    console.log(`[OrderEngine] Loaded ${positions.length} positions`);
  }

  // Get stats
  getStats() {
    return {
      pendingOrders: Array.from(this.orders.values()).filter(o => o.status === 'pending').length,
      executingOrders: Array.from(this.orders.values()).filter(o => o.status === 'executing').length,
      activePositions: Array.from(this.positions.values()).filter(p => p.status === 'active').length,
      closingPositions: Array.from(this.positions.values()).filter(p => p.status === 'closing').length,
      watchedMints: this.priceMonitor.getWatchedCount()
    };
  }
}
