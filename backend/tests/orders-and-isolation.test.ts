import type { AddressInfo } from 'node:net';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { hashToken } from '../src/core/auth.js';
import { createDatabase, type DatabaseConnection } from '../src/db/client.js';
import { auth_tokens, confirmations, dishes, restaurants } from '../src/db/schema.js';
import { seedDatabase } from '../src/db/seed.js';
import { ORDER_STATUS_FLOW, OrderSimulator } from '../src/simulator/orderSimulator.js';

describe('Auth, closed restaurants, order lifecycle, and per-user isolation', () => {
  let conn: DatabaseConnection;
  let simulator: OrderSimulator;
  let baseUrl: string;
  let closeServer: () => Promise<void>;

  beforeAll(async () => {
    conn = createDatabase(':memory:');
    seedDatabase(conn.db);
    simulator = new OrderSimulator(conn.db, { stepDelayMs: 15 });
    const app = createApp(conn.db, simulator);
    const server = app.listen(0);
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
    closeServer = () => new Promise<void>((resolve) => server.close(() => resolve()));
  });

  afterAll(async () => {
    simulator.stopAll();
    await closeServer();
    conn.close();
  });

  async function createEvalUser(profile: {
    diet: 'veg' | 'jain' | 'eggetarian' | 'nonveg';
    allergens: string[];
    city: string;
    budget: number;
  }) {
    const res = await fetch(`${baseUrl}/api/eval/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(profile),
    });
    expect(res.status).toBe(201);
    return (await res.json()) as { token: string; user_id: string };
  }

  it('supports signup/login with hashed passwords and hashed opaque bearer tokens', async () => {
    const signupRes = await fetch(`${baseUrl}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'alice@example.com',
        password: 'supersecretpassword',
        address: '12 MG Road, Bengaluru',
        diet: 'veg',
        allergens: ['peanut'],
        default_budget: 500,
        city: 'Bengaluru',
      }),
    });
    expect(signupRes.status).toBe(201);
    const signupData = (await signupRes.json()) as { token: string; user: { id: string; email: string } };
    expect(signupData.token.length).toBeGreaterThan(20);

    // Raw token is NOT stored in DB; SHA-256 hash IS stored.
    const rawLookup = conn.db
      .select()
      .from(auth_tokens)
      .where(eq(auth_tokens.token_hash, signupData.token))
      .get();
    expect(rawLookup).toBeUndefined();

    const hashedLookup = conn.db
      .select()
      .from(auth_tokens)
      .where(eq(auth_tokens.token_hash, hashToken(signupData.token)))
      .get();
    expect(hashedLookup?.user_id).toBe(signupData.user.id);

    // Wrong password returns structured 401
    const badLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'alice@example.com', password: 'wrong' }),
    });
    expect(badLogin.status).toBe(401);
    const badBody = (await badLogin.json()) as { error_code: string; message: string; hint: string };
    expect(badBody.error_code).toBe('INVALID_CREDENTIALS');
    expect(badBody.hint).toBeTruthy();

    // Valid login issues a fresh token that accesses /api/me
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'alice@example.com', password: 'supersecretpassword' }),
    });
    expect(loginRes.status).toBe(200);
    const loginData = (await loginRes.json()) as { token: string };
    const meRes = await fetch(`${baseUrl}/api/me`, {
      headers: { Authorization: `Bearer ${loginData.token}` },
    });
    expect(meRes.status).toBe(200);
  });

  it('rejects cart adds and orders for closed restaurants', async () => {
    const { token } = await createEvalUser({
      diet: 'nonveg',
      allergens: [],
      city: 'Bengaluru',
      budget: 1000,
    });

    // R013 is closed in the dataset; find one of its dishes
    const closedDish = conn.db.select().from(dishes).where(eq(dishes.restaurant_id, 'R013')).get()!;
    expect(closedDish).toBeDefined();

    const addClosedRes = await fetch(`${baseUrl}/api/cart/items`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ dish_id: closedDish.id, quantity: 1 }),
    });
    expect(addClosedRes.status).toBe(409);
    const addClosedErr = (await addClosedRes.json()) as { error_code: string };
    expect(addClosedErr.error_code).toBe('RESTAURANT_CLOSED');

    // Also verify if an open restaurant closes after preview, place_order rejects it.
    const openDish = conn.db.select().from(dishes).where(eq(dishes.id, 'D0001')).get()!;
    const addOpen = await fetch(`${baseUrl}/api/cart/items`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ dish_id: openDish.id, quantity: 1 }),
    });
    expect(addOpen.status).toBe(201);

    const previewRes = await fetch(`${baseUrl}/api/orders/preview`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(previewRes.status).toBe(201);
    const preview = (await previewRes.json()) as { confirmation_id: string };

    // Close R001 temporarily and try to place order
    conn.db.update(restaurants).set({ is_open: false }).where(eq(restaurants.id, 'R001')).run();
    try {
      const orderClosedRes = await fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ confirmation_id: preview.confirmation_id }),
      });
      expect(orderClosedRes.status).toBe(409);
      const orderClosedErr = (await orderClosedRes.json()) as { error_code: string };
      expect(orderClosedErr.error_code).toBe('RESTAURANT_CLOSED');
    } finally {
      conn.db.update(restaurants).set({ is_open: true }).where(eq(restaurants.id, 'R001')).run();
    }
  });

  it('transitions orders through the full lifecycle via fast simulator timers', async () => {
    const { token } = await createEvalUser({
      diet: 'veg',
      allergens: [],
      city: 'Bengaluru',
      budget: 800,
    });

    // Add D0001 (from open R001)
    const addRes = await fetch(`${baseUrl}/api/cart/items`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ dish_id: 'D0001', quantity: 2 }),
    });
    expect(addRes.status).toBe(201);

    const previewRes = await fetch(`${baseUrl}/api/orders/preview`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(previewRes.status).toBe(201);
    const preview = (await previewRes.json()) as { confirmation_id: string };

    const placeRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ confirmation_id: preview.confirmation_id }),
    });
    expect(placeRes.status).toBe(201);
    const { order } = (await placeRes.json()) as {
      order: { id: string; status: string; status_history: Array<{ status: string }> };
    };
    expect(order.status).toBe('PLACED');

    await simulator.waitForDelivered(order.id, 3000);

    const finalRes = await fetch(`${baseUrl}/api/orders/${order.id}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(finalRes.status).toBe(200);
    const finalData = (await finalRes.json()) as {
      order: { status: string; status_history: Array<{ status: string }> };
    };
    expect(finalData.order.status).toBe('DELIVERED');
    expect(finalData.order.status_history.map((h) => h.status)).toEqual([...ORDER_STATUS_FLOW]);
  });

  it('enforces per-user isolation and confirmation integrity checks', async () => {
    const userA = await createEvalUser({
      diet: 'veg',
      allergens: [],
      city: 'Bengaluru',
      budget: 1000,
    });
    const userB = await createEvalUser({
      diet: 'nonveg',
      allergens: [],
      city: 'Bengaluru',
      budget: 1000,
    });

    // User A adds D0001 and previews
    await fetch(`${baseUrl}/api/cart/items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userA.token}` },
      body: JSON.stringify({ dish_id: 'D0001', quantity: 1 }),
    });
    const previewARes = await fetch(`${baseUrl}/api/orders/preview`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${userA.token}` },
    });
    const previewA = (await previewARes.json()) as { confirmation_id: string };

    // User B has an isolated empty cart
    const cartBRes = await fetch(`${baseUrl}/api/cart`, {
      headers: { Authorization: `Bearer ${userB.token}` },
    });
    const cartB = (await cartBRes.json()) as { items: unknown[] };
    expect(cartB.items).toHaveLength(0);

    // User B adds D0001 and tries to hijack User A's confirmation_id -> 403 CONFIRMATION_FORBIDDEN
    await fetch(`${baseUrl}/api/cart/items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userB.token}` },
      body: JSON.stringify({ dish_id: 'D0001', quantity: 1 }),
    });
    const hijackRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userB.token}` },
      body: JSON.stringify({ confirmation_id: previewA.confirmation_id }),
    });
    expect(hijackRes.status).toBe(403);
    const hijackErr = (await hijackRes.json()) as { error_code: string };
    expect(hijackErr.error_code).toBe('CONFIRMATION_FORBIDDEN');

    // User A modifies cart after preview -> CART_CHANGED
    await fetch(`${baseUrl}/api/cart/items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userA.token}` },
      body: JSON.stringify({ dish_id: 'D0003', quantity: 1 }),
    });
    const staleRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userA.token}` },
      body: JSON.stringify({ confirmation_id: previewA.confirmation_id }),
    });
    expect(staleRes.status).toBe(409);
    const staleErr = (await staleRes.json()) as { error_code: string };
    expect(staleErr.error_code).toBe('CART_CHANGED');

    // Fresh preview -> User A places order; User B cannot see or fetch it
    const freshPreviewRes = await fetch(`${baseUrl}/api/orders/preview`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${userA.token}` },
    });
    const freshPreview = (await freshPreviewRes.json()) as { confirmation_id: string };
    const placeARes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userA.token}` },
      body: JSON.stringify({ confirmation_id: freshPreview.confirmation_id }),
    });
    expect(placeARes.status).toBe(201);
    const { order: orderA } = (await placeARes.json()) as { order: { id: string } };

    // Expired confirmation test
    const expiredPreviewRes = await fetch(`${baseUrl}/api/cart/items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userA.token}` },
      body: JSON.stringify({ dish_id: 'D0001', quantity: 1 }),
    });
    expect(expiredPreviewRes.status).toBe(201);
    const expPrev = (await (
      await fetch(`${baseUrl}/api/orders/preview`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${userA.token}` },
      })
    ).json()) as { confirmation_id: string };
    conn.db
      .update(confirmations)
      .set({ expires_at: Date.now() - 1000 })
      .where(eq(confirmations.id, expPrev.confirmation_id))
      .run();
    const expiredOrderRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userA.token}` },
      body: JSON.stringify({ confirmation_id: expPrev.confirmation_id }),
    });
    expect(expiredOrderRes.status).toBe(409);
    expect(((await expiredOrderRes.json()) as { error_code: string }).error_code).toBe(
      'CONFIRMATION_EXPIRED'
    );

    // User B cannot list or read User A's order
    const listBRes = await fetch(`${baseUrl}/api/orders`, {
      headers: { Authorization: `Bearer ${userB.token}` },
    });
    const listB = (await listBRes.json()) as { orders: Array<{ id: string }> };
    expect(listB.orders.some((o) => o.id === orderA.id)).toBe(false);

    const getOrderBRes = await fetch(`${baseUrl}/api/orders/${orderA.id}`, {
      headers: { Authorization: `Bearer ${userB.token}` },
    });
    expect(getOrderBRes.status).toBe(403);
    expect(((await getOrderBRes.json()) as { error_code: string }).error_code).toBe('ORDER_FORBIDDEN');

    // Reusing freshPreview.confirmation_id after adding an item fails as CONFIRMATION_ALREADY_USED
    const reuseRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userA.token}` },
      body: JSON.stringify({ confirmation_id: freshPreview.confirmation_id }),
    });
    expect(reuseRes.status).toBe(409);
    expect(((await reuseRes.json()) as { error_code: string }).error_code).toBe(
      'CONFIRMATION_ALREADY_USED'
    );

    await simulator.waitForDelivered(orderA.id, 3000);
  });
});
