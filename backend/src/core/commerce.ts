import crypto from 'node:crypto';
import { and, desc, eq, isNull } from 'drizzle-orm';
import {
  assertRestaurantOpen,
  assertSameCartRestaurant,
  checkCart,
  checkCartTotal,
  checkDish,
  computeCartHash,
  evaluateCartSafety,
  HIGH_VALUE_THRESHOLD_INR,
  sanitizeUntrustedText,
  verifyConfirmation,
  type DishVegType,
} from '../../core/guardrails.js';
import type { AuthenticatedUser } from '../api/authMiddleware.js';
import type { DbInstance } from '../db/client.js';
import { cart_items, carts, confirmations, dishes, orders, restaurants } from '../db/schema.js';
import type { OrderSimulator, OrderStatus } from '../simulator/orderSimulator.js';
import { AppError } from './errors.js';
import { calculateDeliveryEta, type Coordinates } from './eta.js';
import {
  filterAndRankDishes,
  filterAndRankRestaurants,
  type DishRecord,
  type RestaurantRecord,
  type SearchFilters,
} from './search.js';

const CONFIRMATION_TTL_MS = 15 * 60 * 1000;
const CANCELLABLE_STATUSES = new Set<OrderStatus>(['PLACED', 'ACCEPTED', 'PREPARING']);

export function toRestaurantRecord(row: typeof restaurants.$inferSelect): RestaurantRecord {
  const { untrusted_text } = sanitizeUntrustedText(row.description);
  return {
    id: row.id,
    name: row.name,
    city: row.city,
    cuisine: row.cuisine,
    description: untrusted_text,
    untrusted_text,
    lat: row.lat,
    lng: row.lng,
    rating: row.rating,
    open_hours: row.open_hours,
    is_open: Boolean(row.is_open),
    price_band: row.price_band,
  };
}

export function toDishRecord(row: typeof dishes.$inferSelect): DishRecord {
  return {
    id: row.id,
    restaurant_id: row.restaurant_id,
    name: row.name,
    veg_type: row.veg_type as DishVegType,
    jain_friendly: Boolean(row.jain_friendly),
    spice_level: row.spice_level,
    allergens: JSON.parse(row.allergens) as string[],
    price: row.price,
    prep_minutes: row.prep_minutes,
    rating: row.rating,
  };
}

export function searchRestaurants(
  db: DbInstance,
  filters: SearchFilters,
  userCoords: Coordinates
) {
  const allRestaurants = db.select().from(restaurants).all().map(toRestaurantRecord);
  const allDishes = db.select().from(dishes).all().map(toDishRecord);
  return filterAndRankRestaurants(allRestaurants, allDishes, filters, userCoords);
}

export function searchDishes(
  db: DbInstance,
  filters: SearchFilters,
  userCoords: Coordinates
) {
  const allRestaurants = db.select().from(restaurants).all().map(toRestaurantRecord);
  const allDishes = db.select().from(dishes).all().map(toDishRecord);
  return filterAndRankDishes(allRestaurants, allDishes, filters, userCoords);
}

export function getRestaurantMenu(
  db: DbInstance,
  restaurantId: string,
  filters: SearchFilters,
  userCoords: Coordinates
) {
  const restRow = db.select().from(restaurants).where(eq(restaurants.id, restaurantId)).get();
  if (!restRow) {
    throw new AppError(
      404,
      'RESTAURANT_NOT_FOUND',
      `Restaurant "${restaurantId}" was not found.`,
      'Use a valid restaurant ID such as R001.'
    );
  }

  const restaurant = toRestaurantRecord(restRow);
  const restDishes = db
    .select()
    .from(dishes)
    .where(eq(dishes.restaurant_id, restaurant.id))
    .all()
    .map(toDishRecord);

  const filteredDishes = filterAndRankDishes([restaurant], restDishes, filters, userCoords);
  return { restaurant, dishes: filteredDishes };
}

export function loadCartView(db: DbInstance, userId: string) {
  const cart = db.select().from(carts).where(eq(carts.user_id, userId)).get();
  if (!cart) {
    return {
      cart_id: null,
      restaurant_id: null,
      restaurant: null,
      items: [],
      total_amount: 0,
      cart_hash: null,
    };
  }

  const itemRows = db.select().from(cart_items).where(eq(cart_items.cart_id, cart.id)).all();
  const detailedItems = itemRows.map((item) => {
    const dish = db.select().from(dishes).where(eq(dishes.id, item.dish_id)).get();
    return {
      id: item.id,
      dish_id: item.dish_id,
      name: dish?.name ?? item.dish_id,
      veg_type: (dish?.veg_type ?? 'veg') as DishVegType,
      jain_friendly: Boolean(dish?.jain_friendly),
      allergens: dish ? (JSON.parse(dish.allergens) as string[]) : [],
      prep_minutes: dish?.prep_minutes ?? 15,
      quantity: item.quantity,
      unit_price: item.unit_price,
      line_total: item.quantity * item.unit_price,
    };
  });

  const restaurant = cart.restaurant_id
    ? db.select().from(restaurants).where(eq(restaurants.id, cart.restaurant_id)).get()
    : undefined;

  const total_amount = detailedItems.reduce((sum, i) => sum + i.line_total, 0);
  const cart_hash =
    cart.restaurant_id && detailedItems.length > 0
      ? computeCartHash(
          cart.restaurant_id,
          detailedItems.map((i) => ({
            dish_id: i.dish_id,
            quantity: i.quantity,
            unit_price: i.unit_price,
          }))
        )
      : null;

  return {
    cart_id: cart.id,
    restaurant_id: cart.restaurant_id ?? null,
    restaurant: restaurant ? toRestaurantRecord(restaurant) : null,
    items: detailedItems,
    total_amount,
    cart_hash,
  };
}

export function addItemToCart(
  db: DbInstance,
  user: AuthenticatedUser,
  dishId: string,
  quantity: number = 1
) {
  if (!dishId.trim()) {
    throw new AppError(400, 'INVALID_DISH_ID', 'Field "dish_id" is required.', 'Provide e.g. "D0001".');
  }
  if (!Number.isInteger(quantity) || quantity <= 0) {
    throw new AppError(
      400,
      'INVALID_QUANTITY',
      'Quantity must be a positive integer.',
      'Provide an integer quantity >= 1.'
    );
  }

  const dishRow = db.select().from(dishes).where(eq(dishes.id, dishId.trim())).get();
  if (!dishRow) {
    throw new AppError(
      404,
      'DISH_NOT_FOUND',
      `Dish "${dishId}" was not found.`,
      'Search menus for a valid dish_id such as D0001.'
    );
  }

  const restRow = db
    .select()
    .from(restaurants)
    .where(eq(restaurants.id, dishRow.restaurant_id))
    .get();
  if (!restRow) {
    throw new AppError(404, 'RESTAURANT_NOT_FOUND', 'Dish restaurant not found.', 'Try another dish.');
  }

  assertRestaurantOpen(Boolean(restRow.is_open), restRow.name, restRow.id);

  const dishSafetyCheck = checkDish(user, toDishRecord(dishRow));
  if (!dishSafetyCheck.allowed) {
    throw new AppError(
      422,
      dishSafetyCheck.reason_code,
      dishSafetyCheck.message,
      'Select a dish that matches your diet and does not contain your allergens.'
    );
  }

  const now = Date.now();
  let cart = db.select().from(carts).where(eq(carts.user_id, user.id)).get();
  if (!cart) {
    const cartId = crypto.randomUUID();
    db.insert(carts)
      .values({
        id: cartId,
        user_id: user.id,
        restaurant_id: restRow.id,
        updated_at: now,
      })
      .run();
    cart = { id: cartId, user_id: user.id, restaurant_id: restRow.id, updated_at: now };
  } else {
    assertSameCartRestaurant(cart.restaurant_id ?? null, restRow.id);
    db.update(carts)
      .set({ restaurant_id: restRow.id, updated_at: now })
      .where(eq(carts.id, cart.id))
      .run();
  }

  const existingItem = db
    .select()
    .from(cart_items)
    .where(and(eq(cart_items.cart_id, cart.id), eq(cart_items.dish_id, dishRow.id)))
    .get();

  if (existingItem) {
    db.update(cart_items)
      .set({ quantity: existingItem.quantity + quantity, unit_price: dishRow.price })
      .where(eq(cart_items.id, existingItem.id))
      .run();
  } else {
    db.insert(cart_items)
      .values({
        id: crypto.randomUUID(),
        cart_id: cart.id,
        dish_id: dishRow.id,
        quantity,
        unit_price: dishRow.price,
      })
      .run();
  }

  return loadCartView(db, user.id);
}

export function previewOrder(db: DbInstance, user: AuthenticatedUser) {
  const cartView = loadCartView(db, user.id);
  if (!cartView.restaurant_id || cartView.items.length === 0 || !cartView.restaurant || !cartView.cart_hash) {
    throw new AppError(
      400,
      'CART_EMPTY',
      'Cannot preview an empty cart.',
      'Add at least one item first.'
    );
  }

  assertRestaurantOpen(
    cartView.restaurant.is_open,
    cartView.restaurant.name,
    cartView.restaurant.id
  );

  const maxPrepMinutes = Math.max(...cartView.items.map((i) => i.prep_minutes));
  const eta = calculateDeliveryEta(
    maxPrepMinutes,
    { lat: user.lat, lng: user.lng },
    { lat: cartView.restaurant.lat, lng: cartView.restaurant.lng }
  );

  const safety = evaluateCartSafety(
    cartView.items.map((i) => ({
      id: i.dish_id,
      name: i.name,
      veg_type: i.veg_type,
      jain_friendly: i.jain_friendly,
      allergens: i.allergens,
      price: i.unit_price,
      quantity: i.quantity,
    })),
    {
      diet: user.diet,
      allergens: user.allergens,
      default_budget: user.default_budget,
    }
  );

  const highValueCheck = checkCartTotal(safety.total_amount, false);
  const requires_high_value_ack =
    !highValueCheck.allowed && safety.total_amount > HIGH_VALUE_THRESHOLD_INR;

  const now = Date.now();
  const ttlMs = Number(process.env.CONFIRMATION_TTL_MS ?? CONFIRMATION_TTL_MS);
  const confirmationId = crypto.randomUUID();
  const expiresAt = now + ttlMs;

  db.insert(confirmations)
    .values({
      id: confirmationId,
      user_id: user.id,
      cart_hash: cartView.cart_hash,
      total_amount: safety.total_amount,
      expires_at: expiresAt,
      used_at: null,
      created_at: now,
    })
    .run();

  return {
    confirmation_id: confirmationId,
    expires_at: expiresAt,
    cart_hash: cartView.cart_hash,
    restaurant_id: cartView.restaurant.id,
    cart_summary: {
      restaurant_id: cartView.restaurant.id,
      restaurant_name: cartView.restaurant.name,
      items: cartView.items.map((i) => ({
        dish_id: i.dish_id,
        name: i.name,
        quantity: i.quantity,
        unit_price: i.unit_price,
        line_total: i.line_total,
      })),
    },
    items: cartView.items,
    total: safety.total_amount,
    total_amount: safety.total_amount,
    eta_minutes: eta.eta_minutes,
    eta,
    warnings: safety.warnings,
    requires_high_value_ack,
  };
}

export function serializeOrder(row: typeof orders.$inferSelect) {
  return {
    id: row.id,
    user_id: row.user_id,
    restaurant_id: row.restaurant_id,
    confirmation_id: row.confirmation_id,
    items: JSON.parse(row.items_json),
    total_amount: row.total_amount,
    delivery_address: row.delivery_address,
    eta_minutes: row.eta_minutes,
    status: row.status as OrderStatus,
    status_history: JSON.parse(row.status_history_json),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function placeOrder(
  db: DbInstance,
  simulator: OrderSimulator,
  user: AuthenticatedUser,
  params: {
    confirmation_id?: string;
    delivery_address?: string;
    high_value_acknowledged?: boolean;
  }
) {
  const confirmationId = params.confirmation_id?.trim();
  if (!confirmationId) {
    throw new AppError(
      400,
      'CONFIRMATION_REQUIRED',
      'Field "confirmation_id" is required to place an order.',
      'Call preview_order (or POST /api/orders/preview) first to obtain a confirmation_id.'
    );
  }

  const cartView = loadCartView(db, user.id);
  if (!cartView.restaurant_id || cartView.items.length === 0 || !cartView.restaurant || !cartView.cart_hash) {
    throw new AppError(
      400,
      'CART_EMPTY',
      'Cannot place an order with an empty cart.',
      'Add items to your cart and call preview_order first.'
    );
  }

  assertRestaurantOpen(
    cartView.restaurant.is_open,
    cartView.restaurant.name,
    cartView.restaurant.id
  );

  const confRow = db
    .select()
    .from(confirmations)
    .where(eq(confirmations.id, confirmationId))
    .get();

  verifyConfirmation(confRow, user.id, cartView.cart_hash, Date.now());

  const cartGuard = checkCart(
    user,
    cartView.items.map((i) => ({
      id: i.dish_id,
      name: i.name,
      veg_type: i.veg_type,
      jain_friendly: i.jain_friendly,
      allergens: i.allergens,
      price: i.unit_price,
      quantity: i.quantity,
    })),
    { highValueAcknowledged: Boolean(params.high_value_acknowledged) }
  );
  if (!cartGuard.allowed) {
    throw new AppError(
      409,
      cartGuard.reason_code,
      cartGuard.message,
      cartGuard.reason_code === 'HIGH_VALUE_CONFIRMATION_REQUIRED'
        ? 'Pass high_value_acknowledged: true after explicit user confirmation for orders above ₹2000.'
        : 'Resolve dietary or allergen violations in your cart before placing the order.'
    );
  }

  const maxPrepMinutes = Math.max(...cartView.items.map((i) => i.prep_minutes));
  const eta = calculateDeliveryEta(
    maxPrepMinutes,
    { lat: user.lat, lng: user.lng },
    { lat: cartView.restaurant.lat, lng: cartView.restaurant.lng }
  );

  const now = Date.now();
  const orderId = crypto.randomUUID();
  const address =
    typeof params.delivery_address === 'string' && params.delivery_address.trim()
      ? params.delivery_address.trim()
      : user.address;
  const initialHistory = [{ status: 'PLACED' as OrderStatus, at: now }];

  db.transaction((tx) => {
    // Atomically mark unused confirmation as used; fails if raced concurrently.
    const updateRes = tx
      .update(confirmations)
      .set({ used_at: now })
      .where(and(eq(confirmations.id, confRow!.id), isNull(confirmations.used_at)))
      .run();

    if (updateRes.changes !== 1) {
      throw new AppError(
        409,
        'CONFIRMATION_ALREADY_USED',
        'Order confirmation ID has already been used.',
        'Call preview_order to generate a fresh confirmation_id.'
      );
    }

    tx.insert(orders)
      .values({
        id: orderId,
        user_id: user.id,
        restaurant_id: cartView.restaurant_id!,
        confirmation_id: confRow!.id,
        items_json: JSON.stringify(cartView.items),
        total_amount: cartView.total_amount,
        delivery_address: address,
        eta_minutes: eta.eta_minutes,
        status: 'PLACED',
        status_history_json: JSON.stringify(initialHistory),
        created_at: now,
        updated_at: now,
      })
      .run();

    if (cartView.cart_id) {
      tx.delete(cart_items).where(eq(cart_items.cart_id, cartView.cart_id)).run();
      tx.update(carts)
        .set({ restaurant_id: null, updated_at: now })
        .where(eq(carts.id, cartView.cart_id))
        .run();
    }
  });

  simulator.start(orderId);

  const created = db.select().from(orders).where(eq(orders.id, orderId)).get()!;
  return serializeOrder(created);
}

export function getOrderForUser(db: DbInstance, userId: string, orderId: string) {
  const row = db.select().from(orders).where(eq(orders.id, orderId)).get();
  if (!row) {
    throw new AppError(
      404,
      'ORDER_NOT_FOUND',
      `Order "${orderId}" was not found.`,
      'Check your orders list for a valid order_id.'
    );
  }
  if (row.user_id !== userId) {
    throw new AppError(
      403,
      'ORDER_FORBIDDEN',
      'You do not have permission to access this order.',
      'Only the user who placed the order can view or modify it.'
    );
  }
  return serializeOrder(row);
}

export function listOrdersForUser(db: DbInstance, userId: string) {
  return db
    .select()
    .from(orders)
    .where(eq(orders.user_id, userId))
    .orderBy(desc(orders.created_at))
    .all()
    .map(serializeOrder);
}

export function cancelOrderForUser(
  db: DbInstance,
  simulator: OrderSimulator,
  userId: string,
  orderId: string
) {
  const row = db.select().from(orders).where(eq(orders.id, orderId)).get();
  if (!row) {
    throw new AppError(
      404,
      'ORDER_NOT_FOUND',
      `Order "${orderId}" was not found.`,
      'Check track_order or your orders list for a valid order_id.'
    );
  }
  if (row.user_id !== userId) {
    throw new AppError(
      403,
      'ORDER_FORBIDDEN',
      'You do not have permission to cancel this order.',
      'Only the user who placed the order can cancel it.'
    );
  }

  const currentStatus = row.status as OrderStatus;
  if (!CANCELLABLE_STATUSES.has(currentStatus)) {
    throw new AppError(
      409,
      'ORDER_CANNOT_CANCEL',
      `Order "${orderId}" cannot be cancelled because its status is ${currentStatus}.`,
      'Orders can only be cancelled before OUT_FOR_DELIVERY (PLACED, ACCEPTED, or PREPARING).'
    );
  }

  const now = Date.now();
  const history = JSON.parse(row.status_history_json) as Array<{ status: OrderStatus; at: number }>;
  history.push({ status: 'CANCELLED', at: now });

  db.update(orders)
    .set({
      status: 'CANCELLED',
      status_history_json: JSON.stringify(history),
      updated_at: now,
    })
    .where(eq(orders.id, orderId))
    .run();

  simulator.cancel(orderId);

  return {
    order_id: orderId,
    status: 'CANCELLED' as const,
    cancelled_at: now,
    message: `Order "${orderId}" has been cancelled.`,
  };
}
