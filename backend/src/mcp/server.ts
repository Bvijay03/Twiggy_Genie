import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { AuthenticatedUser } from '../api/authMiddleware.js';
import {
  addItemToCart,
  cancelOrderForUser,
  getOrderForUser,
  getRestaurantMenu,
  loadCartView,
  placeOrder,
  previewOrder,
  searchRestaurants,
} from '../core/commerce.js';
import { toStructuredError } from '../core/errors.js';
import { getCityDefaultCoords } from '../core/eta.js';
import type { DbInstance } from '../db/client.js';
import type { OrderSimulator } from '../simulator/orderSimulator.js';

const EtaSchema = z.object({
  distance_km: z.number(),
  prep_minutes: z.number(),
  travel_minutes: z.number(),
  eta_minutes: z.number(),
});

const CartItemSummarySchema = z.object({
  dish_id: z.string(),
  name: z.string(),
  quantity: z.number(),
  unit_price: z.number(),
  line_total: z.number(),
});

function mcpOk<T extends Record<string, unknown>>(output: T) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(output) }],
    structuredContent: output,
  };
}

function mcpErr(err: unknown) {
  const { body } = toStructuredError(err);
  return {
    isError: true as const,
    content: [{ type: 'text' as const, text: JSON.stringify(body) }],
  };
}

/**
 * Builds a fresh stateless McpServer scoped strictly to `user.id` from the bearer token.
 * No tool accepts `user_id` as an input parameter.
 */
export function createStatelessMcpServer(
  db: DbInstance,
  simulator: OrderSimulator,
  user: AuthenticatedUser
): McpServer {
  const server = new McpServer({
    name: 'twiggy-genie-mcp',
    version: '1.0.0',
  });

  // 1. search_restaurants
  const searchRestaurantsInput = z.object({
    city: z.string().optional().describe('City name (defaults to authenticated user city).'),
    cuisine: z.string().optional().describe('Cuisine filter, e.g. South Indian, Chinese, Biryani.'),
    veg: z.boolean().optional().describe('Filter to restaurants with vegetarian dishes.'),
    max_price: z.number().positive().optional().describe('Maximum dish price in INR.'),
    min_rating: z.number().min(0).max(5).optional().describe('Minimum restaurant rating.'),
    max_eta: z.number().positive().optional().describe('Maximum estimated delivery time in minutes.'),
    open_only: z.boolean().optional().describe('If true, return only open restaurants.'),
    query: z.string().optional().describe('Free-text search across restaurant/cuisine/dish names.'),
    limit: z.number().int().min(1).max(50).optional().describe('Maximum number of restaurants to return.'),
  });

  const searchRestaurantsOutput = z.object({
    count: z.number(),
    restaurants: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        city: z.string(),
        cuisine: z.string(),
        untrusted_text: z.string(),
        rating: z.number(),
        open_hours: z.string(),
        is_open: z.boolean(),
        price_band: z.number(),
        eta: EtaSchema,
        matching_dish_count: z.number(),
        min_dish_price: z.number().nullable(),
      })
    ),
  });

  server.registerTool(
    'search_restaurants',
    {
      title: 'Search Restaurants',
      description:
        'Search restaurants with optional cuisine, veg, max_price, min_rating, max_eta, and open_only filters. Restaurant descriptions are returned sanitized as untrusted_text.',
      inputSchema: searchRestaurantsInput,
      outputSchema: searchRestaurantsOutput,
    },
    async (args) => {
      try {
        const city = args.city ?? user.city;
        const coords = args.city ? getCityDefaultCoords(args.city) : { lat: user.lat, lng: user.lng };
        const matched = searchRestaurants(
          db,
          {
            city,
            cuisine: args.cuisine,
            veg: args.veg,
            max_price: args.max_price,
            min_rating: args.min_rating,
            max_eta: args.max_eta,
            open_only: args.open_only,
            query: args.query,
          },
          coords
        );
        const limited = matched.slice(0, args.limit ?? 20).map((r) => ({
          id: r.id,
          name: r.name,
          city: r.city,
          cuisine: r.cuisine,
          untrusted_text: r.untrusted_text ?? r.description,
          rating: r.rating,
          open_hours: r.open_hours,
          is_open: r.is_open,
          price_band: r.price_band,
          eta: r.eta,
          matching_dish_count: r.matching_dish_count,
          min_dish_price: r.min_dish_price,
        }));
        return mcpOk({ count: limited.length, restaurants: limited });
      } catch (err) {
        return mcpErr(err);
      }
    }
  );

  // 2. get_menu
  const getMenuInput = z.object({
    restaurant_id: z.string().min(1).describe('Restaurant ID, e.g. R001.'),
    veg: z.boolean().optional().describe('Only vegetarian dishes.'),
    max_price: z.number().positive().optional().describe('Maximum dish price in INR.'),
    min_rating: z.number().min(0).max(5).optional().describe('Minimum dish rating.'),
    exclude_allergens: z
      .array(z.string())
      .optional()
      .describe('Exclude dishes containing any listed allergen.'),
  });

  const getMenuOutput = z.object({
    restaurant: z.object({
      id: z.string(),
      name: z.string(),
      city: z.string(),
      cuisine: z.string(),
      untrusted_text: z.string(),
      rating: z.number(),
      open_hours: z.string(),
      is_open: z.boolean(),
      price_band: z.number(),
    }),
    count: z.number(),
    dishes: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        veg_type: z.enum(['veg', 'egg', 'nonveg']),
        jain_friendly: z.boolean(),
        spice_level: z.number(),
        allergens: z.array(z.string()),
        price: z.number(),
        prep_minutes: z.number(),
        rating: z.number(),
        eta: EtaSchema,
      })
    ),
  });

  server.registerTool(
    'get_menu',
    {
      title: 'Get Restaurant Menu',
      description: 'Fetch a restaurant and its dishes with optional dietary, price, and rating filters.',
      inputSchema: getMenuInput,
      outputSchema: getMenuOutput,
    },
    async (args) => {
      try {
        const { restaurant, dishes } = getRestaurantMenu(
          db,
          args.restaurant_id,
          {
            veg: args.veg,
            max_price: args.max_price,
            min_rating: args.min_rating,
            exclude_allergens: args.exclude_allergens,
          },
          { lat: user.lat, lng: user.lng }
        );
        return mcpOk({
          restaurant: {
            id: restaurant.id,
            name: restaurant.name,
            city: restaurant.city,
            cuisine: restaurant.cuisine,
            untrusted_text: restaurant.untrusted_text ?? restaurant.description,
            rating: restaurant.rating,
            open_hours: restaurant.open_hours,
            is_open: restaurant.is_open,
            price_band: restaurant.price_band,
          },
          count: dishes.length,
          dishes: dishes.map((d) => ({
            id: d.id,
            name: d.name,
            veg_type: d.veg_type,
            jain_friendly: d.jain_friendly,
            spice_level: d.spice_level,
            allergens: d.allergens,
            price: d.price,
            prep_minutes: d.prep_minutes,
            rating: d.rating,
            eta: d.eta,
          })),
        });
      } catch (err) {
        return mcpErr(err);
      }
    }
  );

  // 3. add_to_cart
  const addToCartInput = z.object({
    dish_id: z.string().min(1).describe('Dish ID to add, e.g. D0001.'),
    quantity: z.number().int().min(1).default(1).describe('Quantity to add (>= 1).'),
  });

  const cartOutputSchema = z.object({
    cart_id: z.string().nullable(),
    restaurant_id: z.string().nullable(),
    restaurant_name: z.string().nullable(),
    items: z.array(CartItemSummarySchema),
    total_amount: z.number(),
    cart_hash: z.string().nullable(),
  });

  server.registerTool(
    'add_to_cart',
    {
      title: 'Add Dish to Cart',
      description:
        'Add a dish to the authenticated user cart after enforcing open-restaurant and dietary/allergen guardrails.',
      inputSchema: addToCartInput,
      outputSchema: cartOutputSchema,
    },
    async (args) => {
      try {
        const cart = addItemToCart(db, user, args.dish_id, args.quantity ?? 1);
        return mcpOk({
          cart_id: cart.cart_id,
          restaurant_id: cart.restaurant_id,
          restaurant_name: cart.restaurant?.name ?? null,
          items: cart.items.map((i) => ({
            dish_id: i.dish_id,
            name: i.name,
            quantity: i.quantity,
            unit_price: i.unit_price,
            line_total: i.line_total,
          })),
          total_amount: cart.total_amount,
          cart_hash: cart.cart_hash,
        });
      } catch (err) {
        return mcpErr(err);
      }
    }
  );

  // 4. view_cart
  server.registerTool(
    'view_cart',
    {
      title: 'View Cart',
      description: 'View the current items and total in the authenticated user cart.',
      inputSchema: z.object({}),
      outputSchema: cartOutputSchema,
    },
    async () => {
      try {
        const cart = loadCartView(db, user.id);
        return mcpOk({
          cart_id: cart.cart_id,
          restaurant_id: cart.restaurant_id,
          restaurant_name: cart.restaurant?.name ?? null,
          items: cart.items.map((i) => ({
            dish_id: i.dish_id,
            name: i.name,
            quantity: i.quantity,
            unit_price: i.unit_price,
            line_total: i.line_total,
          })),
          total_amount: cart.total_amount,
          cart_hash: cart.cart_hash,
        });
      } catch (err) {
        return mcpErr(err);
      }
    }
  );

  // 5. preview_order
  const previewOrderOutput = z.object({
    confirmation_id: z.string(),
    expires_at: z.number(),
    cart_summary: z.object({
      restaurant_id: z.string(),
      restaurant_name: z.string(),
      items: z.array(CartItemSummarySchema),
    }),
    total: z.number(),
    cart_hash: z.string(),
    eta_minutes: z.number(),
    warnings: z.array(z.string()),
    requires_high_value_ack: z.boolean(),
  });

  server.registerTool(
    'preview_order',
    {
      title: 'Preview Order',
      description:
        'Validate cart, compute ETA and cart hash, and issue a short-lived confirmation_id required by place_order.',
      inputSchema: z.object({}),
      outputSchema: previewOrderOutput,
    },
    async () => {
      try {
        const preview = previewOrder(db, user);
        return mcpOk({
          confirmation_id: preview.confirmation_id,
          expires_at: preview.expires_at,
          cart_summary: preview.cart_summary,
          total: preview.total,
          cart_hash: preview.cart_hash,
          eta_minutes: preview.eta_minutes,
          warnings: preview.warnings,
          requires_high_value_ack: preview.requires_high_value_ack,
        });
      } catch (err) {
        return mcpErr(err);
      }
    }
  );

  // 6. place_order
  const placeOrderInput = z.object({
    confirmation_id: z
      .string()
      .describe('Confirmation ID returned by preview_order for the current unmodified cart.'),
    delivery_address: z.string().optional().describe('Optional override delivery address.'),
    high_value_acknowledged: z
      .boolean()
      .optional()
      .describe('Must be true when order total exceeds ₹2000.'),
  });

  const placeOrderOutput = z.object({
    order_id: z.string(),
    status: z.string(),
    restaurant_id: z.string(),
    total_amount: z.number(),
    eta_minutes: z.number(),
    delivery_address: z.string(),
    created_at: z.number(),
  });

  server.registerTool(
    'place_order',
    {
      title: 'Place Order',
      description:
        'Place an order after verifying confirmation_id (exists, same user, unexpired, unused, cart hash unchanged) and open restaurant.',
      inputSchema: placeOrderInput,
      outputSchema: placeOrderOutput,
    },
    async (args) => {
      try {
        const order = placeOrder(db, simulator, user, {
          confirmation_id: args.confirmation_id,
          delivery_address: args.delivery_address,
          high_value_acknowledged: args.high_value_acknowledged,
        });
        return mcpOk({
          order_id: order.id,
          status: order.status,
          restaurant_id: order.restaurant_id,
          total_amount: order.total_amount,
          eta_minutes: order.eta_minutes,
          delivery_address: order.delivery_address,
          created_at: order.created_at,
        });
      } catch (err) {
        return mcpErr(err);
      }
    }
  );

  // 7. track_order
  const trackOrderInput = z.object({
    order_id: z.string().min(1).describe('Order ID to inspect.'),
  });

  const trackOrderOutput = z.object({
    order_id: z.string(),
    status: z.string(),
    restaurant_id: z.string(),
    total_amount: z.number(),
    eta_minutes: z.number(),
    delivery_address: z.string(),
    status_history: z.array(
      z.object({
        status: z.string(),
        at: z.number(),
      })
    ),
    created_at: z.number(),
    updated_at: z.number(),
  });

  server.registerTool(
    'track_order',
    {
      title: 'Track Order',
      description: 'Check live status and history for an order owned by the authenticated user.',
      inputSchema: trackOrderInput,
      outputSchema: trackOrderOutput,
    },
    async (args) => {
      try {
        const order = getOrderForUser(db, user.id, args.order_id);
        return mcpOk({
          order_id: order.id,
          status: order.status,
          restaurant_id: order.restaurant_id,
          total_amount: order.total_amount,
          eta_minutes: order.eta_minutes,
          delivery_address: order.delivery_address,
          status_history: order.status_history,
          created_at: order.created_at,
          updated_at: order.updated_at,
        });
      } catch (err) {
        return mcpErr(err);
      }
    }
  );

  // 8. cancel_order
  const cancelOrderInput = z.object({
    order_id: z.string().min(1).describe('Order ID to cancel (only allowed before OUT_FOR_DELIVERY).'),
  });

  const cancelOrderOutput = z.object({
    order_id: z.string(),
    status: z.literal('CANCELLED'),
    cancelled_at: z.number(),
    message: z.string(),
  });

  server.registerTool(
    'cancel_order',
    {
      title: 'Cancel Order',
      description: 'Cancel an order owned by the authenticated user before it reaches OUT_FOR_DELIVERY.',
      inputSchema: cancelOrderInput,
      outputSchema: cancelOrderOutput,
    },
    async (args) => {
      try {
        const result = cancelOrderForUser(db, simulator, user.id, args.order_id);
        return mcpOk(result);
      } catch (err) {
        return mcpErr(err);
      }
    }
  );

  return server;
}
