import { eq } from 'drizzle-orm';
import type { DbInstance } from '../db/client.js';
import { orders } from '../db/schema.js';

export const ORDER_STATUS_FLOW = [
  'PLACED',
  'ACCEPTED',
  'PREPARING',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
] as const;

export type OrderStatus = (typeof ORDER_STATUS_FLOW)[number] | 'CANCELLED';

export interface OrderSimulatorOptions {
  /**
   * Delay in milliseconds between each status transition.
   * Override to a small number (e.g., 10-20ms) in tests.
   */
  stepDelayMs?: number;
}

export class OrderSimulator {
  private readonly db: DbInstance;
  private stepDelayMs: number;
  private readonly activeTimers = new Map<string, NodeJS.Timeout>();
  private readonly completionWaiters = new Map<string, Array<() => void>>();

  constructor(db: DbInstance, options: OrderSimulatorOptions = {}) {
    this.db = db;
    this.stepDelayMs = options.stepDelayMs ?? Number(process.env.ORDER_SIM_STEP_MS ?? 4000);
  }

  public setStepDelayMs(ms: number): void {
    this.stepDelayMs = ms;
  }

  public start(orderId: string): void {
    this.cancel(orderId);
    this.scheduleNext(orderId, 0);
  }

  private scheduleNext(orderId: string, currentIndex: number): void {
    if (currentIndex >= ORDER_STATUS_FLOW.length - 1) {
      this.notifyWaiters(orderId);
      return;
    }

    const timer = setTimeout(() => {
      this.activeTimers.delete(orderId);
      const nextIndex = currentIndex + 1;
      const nextStatus = ORDER_STATUS_FLOW[nextIndex];
      const now = Date.now();

      const row = this.db.select().from(orders).where(eq(orders.id, orderId)).get();
      if (!row || row.status === 'CANCELLED') {
        this.notifyWaiters(orderId);
        return;
      }

      const history = JSON.parse(row.status_history_json) as Array<{ status: OrderStatus; at: number }>;
      history.push({ status: nextStatus, at: now });

      this.db
        .update(orders)
        .set({
          status: nextStatus,
          status_history_json: JSON.stringify(history),
          updated_at: now,
        })
        .where(eq(orders.id, orderId))
        .run();

      this.scheduleNext(orderId, nextIndex);
    }, this.stepDelayMs);

    this.activeTimers.set(orderId, timer);
  }

  public waitForDelivered(orderId: string, timeoutMs: number = 5000): Promise<void> {
    const row = this.db.select().from(orders).where(eq(orders.id, orderId)).get();
    if (!row || row.status === 'DELIVERED') {
      return Promise.resolve();
    }

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error(`Timed out waiting for order ${orderId} to reach DELIVERED`));
      }, timeoutMs);

      const list = this.completionWaiters.get(orderId) ?? [];
      list.push(() => {
        clearTimeout(timeout);
        resolve();
      });
      this.completionWaiters.set(orderId, list);
    });
  }

  private notifyWaiters(orderId: string): void {
    const waiters = this.completionWaiters.get(orderId);
    if (waiters) {
      this.completionWaiters.delete(orderId);
      for (const resolve of waiters) {
        resolve();
      }
    }
  }

  public cancel(orderId: string): void {
    const existing = this.activeTimers.get(orderId);
    if (existing) {
      clearTimeout(existing);
      this.activeTimers.delete(orderId);
    }
    this.notifyWaiters(orderId);
  }

  public stopAll(): void {
    for (const timer of this.activeTimers.values()) {
      clearTimeout(timer);
    }
    this.activeTimers.clear();
    this.completionWaiters.clear();
  }
}
