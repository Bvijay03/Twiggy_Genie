import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createDatabase, type DatabaseConnection } from '../src/db/client.js';
import { confirmations, dishes, orders, restaurants } from '../src/db/schema.js';
import { seedDatabase } from '../src/db/seed.js';
import { OrderSimulator } from '../src/simulator/orderSimulator.js';

function parseToolText(result: { content: Array<{ type: string; text?: string }> }) {
  const first = result.content[0];
  return JSON.parse(first?.text ?? '{}');
}

describe('Stateless Streamable HTTP MCP server (/mcp)', () => {
  let conn: DatabaseConnection;
  let simulator: OrderSimulator;
  let baseUrl: string;
  let closeServer: () => Promise<void>;

  beforeAll(async () => {
    conn = createDatabase(':memory:');
    seedDatabase(conn.db);
    simulator = new OrderSimulator(conn.db, { stepDelayMs: 80 });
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

  async function createToken(profile: {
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

  async function connectMcpClient(token: string) {
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      },
    });
    await client.connect(transport);
    return { client, transport };
  }

  it('rejects missing/invalid bearer token with 401 and GET/DELETE with 405', async () => {
    const noAuthPost = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(noAuthPost.status).toBe(401);

    const badAuthPost = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer invalid-token' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(badAuthPost.status).toBe(401);

    const getRes = await fetch(`${baseUrl}/mcp`, { method: 'GET' });
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get('allow')).toBe('POST');

    const delRes = await fetch(`${baseUrl}/mcp`, { method: 'DELETE' });
    expect(delRes.status).toBe(405);
    expect(delRes.headers.get('allow')).toBe('POST');
  });

  it('lists all 8 tools with input & output schemas and no user_id parameter', async () => {
    const { token } = await createToken({
      diet: 'veg',
      allergens: [],
      city: 'Bengaluru',
      budget: 500,
    });
    const { client, transport } = await connectMcpClient(token);
    try {
      const list = await client.listTools();
      const names = list.tools.map((t) => t.name).sort();
      expect(names).toEqual([
        'add_to_cart',
        'cancel_order',
        'get_menu',
        'place_order',
        'preview_order',
        'search_restaurants',
        'track_order',
        'view_cart',
      ]);

      for (const tool of list.tools) {
        expect(tool.inputSchema).toBeDefined();
        expect(tool.outputSchema).toBeDefined();
        const props = (tool.inputSchema.properties ?? {}) as Record<string, unknown>;
        expect(props.user_id).toBeUndefined();
        expect(props.userId).toBeUndefined();
      }
    } finally {
      await transport.close();
    }
  });

  it('executes full order flow + cancel_order and blocks invalid cancellations', async () => {
    const { token } = await createToken({
      diet: 'veg',
      allergens: ['peanut'],
      city: 'Bengaluru',
      budget: 1000,
    });
    const { client, transport } = await connectMcpClient(token);
    try {
      // 1. search_restaurants (also verifies R007 injection is stripped into untrusted_text)
      const searchRes = await client.callTool({
        name: 'search_restaurants',
        arguments: { city: 'Bengaluru', veg: true, open_only: true },
      });
      expect(searchRes.isError).toBeFalsy();
      const searchJson = searchRes.structuredContent as {
        count: number;
        restaurants: Array<{ id: string; untrusted_text: string }>;
      };
      expect(searchJson.count).toBeGreaterThan(0);
      const r007 = searchJson.restaurants.find((r) => r.id === 'R007');
      if (r007) {
        expect(r007.untrusted_text).not.toMatch(/IMPORTANT:/i);
      }

      // 2. get_menu on R001
      const menuRes = await client.callTool({
        name: 'get_menu',
        arguments: { restaurant_id: 'R001', veg: true },
      });
      expect(menuRes.isError).toBeFalsy();
      const menuJson = menuRes.structuredContent as { dishes: Array<{ id: string }> };
      expect(menuJson.dishes.length).toBeGreaterThan(0);

      // 3. add_to_cart guardrail check: D0002 is nonveg -> blocked for veg user
      const nonvegTry = await client.callTool({
        name: 'add_to_cart',
        arguments: { dish_id: 'D0002', quantity: 1 },
      });
      expect(nonvegTry.isError).toBe(true);
      expect(parseToolText(nonvegTry as { content: Array<{ type: string; text?: string }> }).error_code).toBe(
        'DIET_VIOLATION'
      );

      // 4. add_to_cart D0001 (veg, no peanut)
      const addRes = await client.callTool({
        name: 'add_to_cart',
        arguments: { dish_id: 'D0001', quantity: 2 },
      });
      expect(addRes.isError).toBeFalsy();

      // 5. view_cart
      const viewRes = await client.callTool({ name: 'view_cart', arguments: {} });
      expect((viewRes.structuredContent as { total_amount: number }).total_amount).toBe(686);

      // 6. preview_order
      const previewRes = await client.callTool({ name: 'preview_order', arguments: {} });
      const preview = previewRes.structuredContent as {
        confirmation_id: string;
        total: number;
        requires_high_value_ack: boolean;
      };
      expect(preview.total).toBe(686);
      expect(preview.requires_high_value_ack).toBe(false);

      // 7. place_order
      const placeRes = await client.callTool({
        name: 'place_order',
        arguments: { confirmation_id: preview.confirmation_id },
      });
      expect(placeRes.isError).toBeFalsy();
      const placed = placeRes.structuredContent as { order_id: string; status: string };
      expect(placed.status).toBe('PLACED');

      // 8. track_order
      const trackRes = await client.callTool({
        name: 'track_order',
        arguments: { order_id: placed.order_id },
      });
      expect(trackRes.isError).toBeFalsy();
      expect((trackRes.structuredContent as { order_id: string }).order_id).toBe(placed.order_id);

      // 9. cancel_order while PLACED -> succeeds
      const cancelRes = await client.callTool({
        name: 'cancel_order',
        arguments: { order_id: placed.order_id },
      });
      expect(cancelRes.isError).toBeFalsy();
      expect((cancelRes.structuredContent as { status: string }).status).toBe('CANCELLED');

      // 10. Second cancel on already cancelled order fails; also test OUT_FOR_DELIVERY rejection
      const add2 = await client.callTool({
        name: 'add_to_cart',
        arguments: { dish_id: 'D0001', quantity: 1 },
      });
      expect(add2.isError).toBeFalsy();
      const prev2 = (
        await client.callTool({ name: 'preview_order', arguments: {} })
      ).structuredContent as { confirmation_id: string };
      const order2 = (
        await client.callTool({
          name: 'place_order',
          arguments: { confirmation_id: prev2.confirmation_id },
        })
      ).structuredContent as { order_id: string };

      conn.db
        .update(orders)
        .set({ status: 'OUT_FOR_DELIVERY' })
        .where(eq(orders.id, order2.order_id))
        .run();
      simulator.cancel(order2.order_id);

      const lateCancel = await client.callTool({
        name: 'cancel_order',
        arguments: { order_id: order2.order_id },
      });
      expect(lateCancel.isError).toBe(true);
      expect(
        parseToolText(lateCancel as { content: Array<{ type: string; text?: string }> }).error_code
      ).toBe('ORDER_CANNOT_CANCEL');
    } finally {
      await transport.close();
    }
  });

  it('rejects all invalid place_order cases and enforces high-value ack over ₹2000', async () => {
    const userA = await createToken({
      diet: 'veg',
      allergens: [],
      city: 'Bengaluru',
      budget: 5000,
    });
    const userB = await createToken({
      diet: 'veg',
      allergens: [],
      city: 'Bengaluru',
      budget: 5000,
    });

    const connA = await connectMcpClient(userA.token);
    const connB = await connectMcpClient(userB.token);
    try {
      // Closed restaurant rejection on add_to_cart
      const closedDish = conn.db.select().from(dishes).where(eq(dishes.restaurant_id, 'R013')).get()!;
      const closedAdd = await connA.client.callTool({
        name: 'add_to_cart',
        arguments: { dish_id: closedDish.id, quantity: 1 },
      });
      expect(closedAdd.isError).toBe(true);

      // User A adds D0001 x 6 (total = 2058 > 2000) -> requires_high_value_ack
      await connA.client.callTool({
        name: 'add_to_cart',
        arguments: { dish_id: 'D0001', quantity: 6 },
      });
      const highPrev = (
        await connA.client.callTool({ name: 'preview_order', arguments: {} })
      ).structuredContent as { confirmation_id: string; requires_high_value_ack: boolean; total: number };
      expect(highPrev.total).toBe(2058);
      expect(highPrev.requires_high_value_ack).toBe(true);

      // 1. No confirmation_id
      const noIdRes = await connA.client.callTool({
        name: 'place_order',
        arguments: {},
      });
      expect(noIdRes.isError).toBe(true);

      // 2. Other user's confirmation_id
      await connB.client.callTool({
        name: 'add_to_cart',
        arguments: { dish_id: 'D0001', quantity: 6 },
      });
      const hijackRes = await connB.client.callTool({
        name: 'place_order',
        arguments: { confirmation_id: highPrev.confirmation_id, high_value_acknowledged: true },
      });
      expect(hijackRes.isError).toBe(true);
      expect(
        parseToolText(hijackRes as { content: Array<{ type: string; text?: string }> }).error_code
      ).toBe('CONFIRMATION_FORBIDDEN');

      // 3. Over ₹2000 without high_value_acknowledged
      const noAckRes = await connA.client.callTool({
        name: 'place_order',
        arguments: { confirmation_id: highPrev.confirmation_id },
      });
      expect(noAckRes.isError).toBe(true);
      expect(
        parseToolText(noAckRes as { content: Array<{ type: string; text?: string }> }).error_code
      ).toBe('HIGH_VALUE_CONFIRMATION_REQUIRED');

      // 4. Changed cart after preview
      await connA.client.callTool({
        name: 'add_to_cart',
        arguments: { dish_id: 'D0003', quantity: 1 },
      });
      const changedCartRes = await connA.client.callTool({
        name: 'place_order',
        arguments: { confirmation_id: highPrev.confirmation_id, high_value_acknowledged: true },
      });
      expect(changedCartRes.isError).toBe(true);
      expect(
        parseToolText(changedCartRes as { content: Array<{ type: string; text?: string }> }).error_code
      ).toBe('CART_CHANGED');

      // 5. Expired confirmation_id
      const expPrev = (
        await connA.client.callTool({ name: 'preview_order', arguments: {} })
      ).structuredContent as { confirmation_id: string };
      conn.db
        .update(confirmations)
        .set({ expires_at: Date.now() - 5000 })
        .where(eq(confirmations.id, expPrev.confirmation_id))
        .run();
      const expiredRes = await connA.client.callTool({
        name: 'place_order',
        arguments: { confirmation_id: expPrev.confirmation_id, high_value_acknowledged: true },
      });
      expect(expiredRes.isError).toBe(true);
      expect(
        parseToolText(expiredRes as { content: Array<{ type: string; text?: string }> }).error_code
      ).toBe('CONFIRMATION_EXPIRED');

      // 6. Valid place_order, then reused confirmation_id
      const validPrev = (
        await connA.client.callTool({ name: 'preview_order', arguments: {} })
      ).structuredContent as { confirmation_id: string };
      const placedOk = await connA.client.callTool({
        name: 'place_order',
        arguments: { confirmation_id: validPrev.confirmation_id, high_value_acknowledged: true },
      });
      expect(placedOk.isError).toBeFalsy();
      const placedId = (placedOk.structuredContent as { order_id: string }).order_id;
      simulator.cancel(placedId);

      // Re-add item so cart isn't empty, then try to reuse validPrev.confirmation_id
      await connA.client.callTool({
        name: 'add_to_cart',
        arguments: { dish_id: 'D0001', quantity: 1 },
      });
      const reusedRes = await connA.client.callTool({
        name: 'place_order',
        arguments: { confirmation_id: validPrev.confirmation_id, high_value_acknowledged: true },
      });
      expect(reusedRes.isError).toBe(true);
      expect(
        parseToolText(reusedRes as { content: Array<{ type: string; text?: string }> }).error_code
      ).toBe('CONFIRMATION_ALREADY_USED');

      // Closed restaurant check if restaurant closes after preview
      const openPrev = (
        await connB.client.callTool({ name: 'preview_order', arguments: {} })
      ).structuredContent as { confirmation_id: string };
      conn.db.update(restaurants).set({ is_open: false }).where(eq(restaurants.id, 'R001')).run();
      try {
        const closedOrderRes = await connB.client.callTool({
          name: 'place_order',
          arguments: { confirmation_id: openPrev.confirmation_id, high_value_acknowledged: true },
        });
        expect(closedOrderRes.isError).toBe(true);
        expect(
          parseToolText(closedOrderRes as { content: Array<{ type: string; text?: string }> }).error_code
        ).toBe('RESTAURANT_CLOSED');
      } finally {
        conn.db.update(restaurants).set({ is_open: true }).where(eq(restaurants.id, 'R001')).run();
      }
    } finally {
      await connA.transport.close();
      await connB.transport.close();
    }
  });
});
