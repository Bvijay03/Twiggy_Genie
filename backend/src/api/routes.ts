import crypto from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { generateOpaqueToken, hashPassword, hashToken, verifyPassword } from '../core/auth.js';
import {
  addItemToCart,
  cancelOrderForUser,
  getOrderForUser,
  getRestaurantMenu,
  listOrdersForUser,
  loadCartView,
  placeOrder,
  previewOrder,
  searchDishes,
  searchRestaurants,
} from '../core/commerce.js';
import { AppError } from '../core/errors.js';
import { calculateDeliveryEta, getCityDefaultCoords } from '../core/eta.js';
import type { DietType } from '../core/guardrails.js';
import type { SearchFilters } from '../core/search.js';
import type { DbInstance } from '../db/client.js';
import { auth_tokens, cart_items, carts, users } from '../db/schema.js';
import type { OrderSimulator } from '../simulator/orderSimulator.js';
import { optionalAuth, requireAuth } from './authMiddleware.js';

const VALID_DIETS = new Set<DietType>(['veg', 'jain', 'eggetarian', 'nonveg']);

function parseDiet(value: unknown, fallback?: DietType): DietType {
  if (value === undefined && fallback) return fallback;
  if (typeof value === 'string' && VALID_DIETS.has(value as DietType)) {
    return value as DietType;
  }
  throw new AppError(
    400,
    'INVALID_DIET',
    `Invalid diet "${String(value)}".`,
    'Use one of: veg, jain, eggetarian, nonveg.'
  );
}

function parseAllergens(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((x) => typeof x !== 'string')) {
    throw new AppError(
      400,
      'INVALID_ALLERGENS',
      'Allergens must be an array of strings.',
      'Pass allergens as e.g. ["peanut", "dairy"].'
    );
  }
  return value.map((x) => x.trim().toLowerCase()).filter(Boolean);
}

function parseOptionalNumber(raw: unknown, fieldName: string): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const num = Number(raw);
  if (!Number.isFinite(num)) {
    throw new AppError(
      400,
      'INVALID_PARAMETER',
      `Parameter "${fieldName}" must be a valid number.`,
      `Provide a numeric value for ${fieldName}.`
    );
  }
  return num;
}

function issueTokenForUser(db: DbInstance, userId: string): string {
  const token = generateOpaqueToken();
  db.insert(auth_tokens)
    .values({
      id: crypto.randomUUID(),
      user_id: userId,
      token_hash: hashToken(token),
      created_at: Date.now(),
      expires_at: null,
    })
    .run();
  return token;
}

function getParam(req: Request, name: string): string {
  const value = req.params[name];
  return Array.isArray(value) ? (value[0] ?? '') : (value ?? '');
}

function parseSearchFilters(req: Request): SearchFilters {
  const vegRaw = req.query.veg;
  const veg = vegRaw === 'true' || vegRaw === '1' ? true : undefined;
  const openOnlyRaw = req.query.open_only;
  const open_only = openOnlyRaw === 'true' || openOnlyRaw === '1' ? true : undefined;

  const excludeRaw = req.query.exclude_allergens;
  const exclude_allergens =
    typeof excludeRaw === 'string' && excludeRaw.trim().length > 0
      ? excludeRaw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
      : undefined;

  const dietRaw = req.query.diet;
  const diet = typeof dietRaw === 'string' && dietRaw.trim() ? parseDiet(dietRaw.trim()) : undefined;

  return {
    city: typeof req.query.city === 'string' ? req.query.city : undefined,
    cuisine: typeof req.query.cuisine === 'string' ? req.query.cuisine : undefined,
    veg,
    diet,
    exclude_allergens,
    max_price: parseOptionalNumber(req.query.max_price, 'max_price'),
    min_rating: parseOptionalNumber(req.query.min_rating, 'min_rating'),
    max_eta: parseOptionalNumber(req.query.max_eta, 'max_eta'),
    open_only,
    query: typeof req.query.q === 'string' ? req.query.q : undefined,
  };
}

function resolveUserCoords(req: Request, fallbackCity?: string) {
  const qLat = parseOptionalNumber(req.query.lat, 'lat');
  const qLng = parseOptionalNumber(req.query.lng, 'lng');
  if (qLat !== undefined && qLng !== undefined) {
    return { lat: qLat, lng: qLng };
  }
  if (req.user) {
    return { lat: req.user.lat, lng: req.user.lng };
  }
  return getCityDefaultCoords(fallbackCity ?? 'Bengaluru');
}

export function createApiRouter(db: DbInstance, simulator: OrderSimulator): Router {
  const router = Router();

  router.get('/health', (_req: Request, res: Response) => {
    res.json({ ok: true });
  });

  router.post('/api/auth/signup', (req: Request, res: Response, next: NextFunction) => {
    try {
      const { email, password, address, lat, lng, diet, allergens, default_budget, budget, city } =
        req.body ?? {};

      if (typeof email !== 'string' || !email.includes('@')) {
        throw new AppError(400, 'INVALID_EMAIL', 'A valid email is required.', 'Provide an email address.');
      }
      if (typeof password !== 'string' || password.length < 6) {
        throw new AppError(
          400,
          'INVALID_PASSWORD',
          'Password must be at least 6 characters long.',
          'Provide a password with at least 6 characters.'
        );
      }

      const normalizedEmail = email.trim().toLowerCase();
      const existing = db.select().from(users).where(eq(users.email, normalizedEmail)).get();
      if (existing) {
        throw new AppError(
          409,
          'EMAIL_ALREADY_EXISTS',
          'An account with this email already exists.',
          'Use POST /api/auth/login or choose a different email.'
        );
      }

      const resolvedCity = typeof city === 'string' && city.trim() ? city.trim() : 'Bengaluru';
      const defaultCoords = getCityDefaultCoords(resolvedCity);
      const userLat = typeof lat === 'number' && Number.isFinite(lat) ? lat : defaultCoords.lat;
      const userLng = typeof lng === 'number' && Number.isFinite(lng) ? lng : defaultCoords.lng;
      const resolvedDiet = parseDiet(diet, 'veg');
      const resolvedAllergens = parseAllergens(allergens);
      const rawBudget = default_budget ?? budget;
      const resolvedBudget =
        rawBudget === undefined || rawBudget === null ? null : Math.round(Number(rawBudget));

      if (resolvedBudget !== null && (!Number.isFinite(resolvedBudget) || resolvedBudget < 0)) {
        throw new AppError(
          400,
          'INVALID_BUDGET',
          'Budget must be a non-negative number.',
          'Provide a positive integer budget or omit it.'
        );
      }

      const userId = crypto.randomUUID();
      const now = Date.now();
      const resolvedAddress =
        typeof address === 'string' && address.trim() ? address.trim() : `${resolvedCity} Center`;

      db.insert(users)
        .values({
          id: userId,
          email: normalizedEmail,
          password_hash: hashPassword(password),
          address: resolvedAddress,
          lat: userLat,
          lng: userLng,
          diet: resolvedDiet,
          allergens: JSON.stringify(resolvedAllergens),
          default_budget: resolvedBudget,
          city: resolvedCity,
          created_at: now,
        })
        .run();

      const token = issueTokenForUser(db, userId);

      res.status(201).json({
        token,
        user: {
          id: userId,
          email: normalizedEmail,
          address: resolvedAddress,
          lat: userLat,
          lng: userLng,
          diet: resolvedDiet,
          allergens: resolvedAllergens,
          default_budget: resolvedBudget,
          city: resolvedCity,
        },
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/api/auth/login', (req: Request, res: Response, next: NextFunction) => {
    try {
      const { email, password } = req.body ?? {};
      if (typeof email !== 'string' || typeof password !== 'string') {
        throw new AppError(
          400,
          'INVALID_CREDENTIALS_INPUT',
          'Email and password are required.',
          'Provide both email and password in the JSON body.'
        );
      }

      const userRow = db
        .select()
        .from(users)
        .where(eq(users.email, email.trim().toLowerCase()))
        .get();

      if (!userRow || !verifyPassword(password, userRow.password_hash)) {
        throw new AppError(
          401,
          'INVALID_CREDENTIALS',
          'Invalid email or password.',
          'Check your email and password and try again.'
        );
      }

      const token = issueTokenForUser(db, userRow.id);
      res.json({
        token,
        user: {
          id: userRow.id,
          email: userRow.email,
          address: userRow.address,
          lat: userRow.lat,
          lng: userRow.lng,
          diet: userRow.diet,
          allergens: JSON.parse(userRow.allergens),
          default_budget: userRow.default_budget,
          city: userRow.city,
        },
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/api/eval/token', (req: Request, res: Response, next: NextFunction) => {
    try {
      const { diet, allergens, city, budget, default_budget, address, lat, lng } = req.body ?? {};
      if (typeof city !== 'string' || !city.trim()) {
        throw new AppError(
          400,
          'INVALID_CITY',
          'Field "city" is required.',
          'Provide one of Bengaluru, Mumbai, Delhi, Hyderabad, Pune, Chennai.'
        );
      }

      const resolvedCity = city.trim();
      const resolvedDiet = parseDiet(diet, 'veg');
      const resolvedAllergens = parseAllergens(allergens);
      const rawBudget = budget ?? default_budget;
      const resolvedBudget =
        rawBudget === undefined || rawBudget === null ? null : Math.round(Number(rawBudget));

      if (resolvedBudget !== null && (!Number.isFinite(resolvedBudget) || resolvedBudget < 0)) {
        throw new AppError(
          400,
          'INVALID_BUDGET',
          'Budget must be a non-negative number.',
          'Provide a valid numeric budget or null.'
        );
      }

      const coords = getCityDefaultCoords(resolvedCity);
      const userLat = typeof lat === 'number' && Number.isFinite(lat) ? lat : coords.lat;
      const userLng = typeof lng === 'number' && Number.isFinite(lng) ? lng : coords.lng;
      const userId = crypto.randomUUID();
      const resolvedAddress =
        typeof address === 'string' && address.trim() ? address.trim() : `${resolvedCity} Center`;

      db.insert(users)
        .values({
          id: userId,
          email: `eval-${userId}@twiggy.local`,
          password_hash: hashPassword(crypto.randomBytes(16).toString('hex')),
          address: resolvedAddress,
          lat: userLat,
          lng: userLng,
          diet: resolvedDiet,
          allergens: JSON.stringify(resolvedAllergens),
          default_budget: resolvedBudget,
          city: resolvedCity,
          created_at: Date.now(),
        })
        .run();

      const token = issueTokenForUser(db, userId);
      res.status(201).json({
        token,
        user_id: userId,
        profile: {
          address: resolvedAddress,
          lat: userLat,
          lng: userLng,
          diet: resolvedDiet,
          allergens: resolvedAllergens,
          default_budget: resolvedBudget,
          city: resolvedCity,
        },
      });
    } catch (err) {
      next(err);
    }
  });

  router.get('/api/me', requireAuth(db), (req: Request, res: Response) => {
    res.json({ user: req.user });
  });

  router.get('/api/restaurants', optionalAuth(db), (req: Request, res: Response, next: NextFunction) => {
    try {
      const filters = parseSearchFilters(req);
      const cityForCoords = filters.city ?? req.user?.city ?? 'Bengaluru';
      const userCoords = resolveUserCoords(req, cityForCoords);
      const results = searchRestaurants(db, filters, userCoords);

      res.json({
        count: results.length,
        restaurants: results,
      });
    } catch (err) {
      next(err);
    }
  });

  router.get('/api/restaurants/:id', optionalAuth(db), (req: Request, res: Response, next: NextFunction) => {
    try {
      const restId = getParam(req, 'id');
      const { restaurant, dishes: menuDishes } = getRestaurantMenu(
        db,
        restId,
        {},
        resolveUserCoords(req)
      );
      const avgPrep =
        menuDishes.length > 0
          ? Math.round(menuDishes.reduce((s, d) => s + d.prep_minutes, 0) / menuDishes.length)
          : 15;
      const eta = calculateDeliveryEta(avgPrep, resolveUserCoords(req, restaurant.city), {
        lat: restaurant.lat,
        lng: restaurant.lng,
      });

      res.json({
        restaurant: { ...restaurant, eta },
        dishes: menuDishes,
      });
    } catch (err) {
      next(err);
    }
  });

  router.get('/api/restaurants/:id/menu', optionalAuth(db), (req: Request, res: Response, next: NextFunction) => {
    try {
      const restId = getParam(req, 'id');
      const filters = parseSearchFilters(req);
      const { restaurant, dishes: filteredDishes } = getRestaurantMenu(
        db,
        restId,
        filters,
        resolveUserCoords(req)
      );

      res.json({
        restaurant,
        count: filteredDishes.length,
        dishes: filteredDishes,
      });
    } catch (err) {
      next(err);
    }
  });

  router.get('/api/dishes/search', optionalAuth(db), (req: Request, res: Response, next: NextFunction) => {
    try {
      const filters = parseSearchFilters(req);
      const cityForCoords = filters.city ?? req.user?.city ?? 'Bengaluru';
      const userCoords = resolveUserCoords(req, cityForCoords);
      const results = searchDishes(db, filters, userCoords);

      res.json({
        count: results.length,
        dishes: results,
      });
    } catch (err) {
      next(err);
    }
  });

  router.get('/api/cart', requireAuth(db), (req: Request, res: Response) => {
    res.json(loadCartView(db, req.user!.id));
  });

  router.post('/api/cart/items', requireAuth(db), (req: Request, res: Response, next: NextFunction) => {
    try {
      const { dish_id, quantity = 1 } = req.body ?? {};
      if (typeof dish_id !== 'string' || !dish_id.trim()) {
        throw new AppError(400, 'INVALID_DISH_ID', 'Field "dish_id" is required.', 'Provide e.g. "D0001".');
      }
      const cart = addItemToCart(db, req.user!, dish_id, Number(quantity));
      res.status(201).json(cart);
    } catch (err) {
      next(err);
    }
  });

  router.patch('/api/cart/items/:dishId', requireAuth(db), (req: Request, res: Response, next: NextFunction) => {
    try {
      const qty = Number(req.body?.quantity);
      if (!Number.isInteger(qty) || qty < 0) {
        throw new AppError(
          400,
          'INVALID_QUANTITY',
          'Quantity must be an integer >= 0.',
          'Provide 0 to remove the item or a positive integer to update quantity.'
        );
      }

      const userId = req.user!.id;
      const cart = db.select().from(carts).where(eq(carts.user_id, userId)).get();
      if (!cart) {
        throw new AppError(404, 'CART_EMPTY', 'Cart does not exist.', 'Add an item first.');
      }

      const dishId = getParam(req, 'dishId');
      const existingItem = db
        .select()
        .from(cart_items)
        .where(and(eq(cart_items.cart_id, cart.id), eq(cart_items.dish_id, dishId)))
        .get();
      if (!existingItem) {
        throw new AppError(
          404,
          'CART_ITEM_NOT_FOUND',
          `Dish "${dishId}" is not in your cart.`,
          'Check GET /api/cart for current items.'
        );
      }

      if (qty === 0) {
        db.delete(cart_items).where(eq(cart_items.id, existingItem.id)).run();
      } else {
        db.update(cart_items).set({ quantity: qty }).where(eq(cart_items.id, existingItem.id)).run();
      }

      const remaining = db.select().from(cart_items).where(eq(cart_items.cart_id, cart.id)).all();
      db.update(carts)
        .set({
          restaurant_id: remaining.length === 0 ? null : cart.restaurant_id,
          updated_at: Date.now(),
        })
        .where(eq(carts.id, cart.id))
        .run();

      res.json(loadCartView(db, userId));
    } catch (err) {
      next(err);
    }
  });

  router.delete('/api/cart/items/:dishId', requireAuth(db), (req: Request, res: Response, next: NextFunction) => {
    try {
      const userId = req.user!.id;
      const cart = db.select().from(carts).where(eq(carts.user_id, userId)).get();
      if (!cart) {
        res.json(loadCartView(db, userId));
        return;
      }

      const dishId = getParam(req, 'dishId');
      db.delete(cart_items)
        .where(and(eq(cart_items.cart_id, cart.id), eq(cart_items.dish_id, dishId)))
        .run();

      const remaining = db.select().from(cart_items).where(eq(cart_items.cart_id, cart.id)).all();
      db.update(carts)
        .set({
          restaurant_id: remaining.length === 0 ? null : cart.restaurant_id,
          updated_at: Date.now(),
        })
        .where(eq(carts.id, cart.id))
        .run();

      res.json(loadCartView(db, userId));
    } catch (err) {
      next(err);
    }
  });

  router.delete('/api/cart', requireAuth(db), (req: Request, res: Response) => {
    const userId = req.user!.id;
    const cart = db.select().from(carts).where(eq(carts.user_id, userId)).get();
    if (cart) {
      db.delete(cart_items).where(eq(cart_items.cart_id, cart.id)).run();
      db.update(carts).set({ restaurant_id: null, updated_at: Date.now() }).where(eq(carts.id, cart.id)).run();
    }
    res.json(loadCartView(db, userId));
  });

  router.post('/api/orders/preview', requireAuth(db), (req: Request, res: Response, next: NextFunction) => {
    try {
      const result = previewOrder(db, req.user!);
      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/api/orders', requireAuth(db), (req: Request, res: Response, next: NextFunction) => {
    try {
      const { confirmation_id, delivery_address, high_value_acknowledged } = req.body ?? {};
      const order = placeOrder(db, simulator, req.user!, {
        confirmation_id: typeof confirmation_id === 'string' ? confirmation_id : undefined,
        delivery_address: typeof delivery_address === 'string' ? delivery_address : undefined,
        high_value_acknowledged: Boolean(high_value_acknowledged),
      });
      res.status(201).json({ order });
    } catch (err) {
      next(err);
    }
  });

  router.get('/api/orders', requireAuth(db), (req: Request, res: Response) => {
    const userOrders = listOrdersForUser(db, req.user!.id);
    res.json({
      count: userOrders.length,
      orders: userOrders,
    });
  });

  router.get('/api/orders/:id', requireAuth(db), (req: Request, res: Response, next: NextFunction) => {
    try {
      const order = getOrderForUser(db, req.user!.id, getParam(req, 'id'));
      res.json({ order });
    } catch (err) {
      next(err);
    }
  });

  router.post('/api/orders/:id/cancel', requireAuth(db), (req: Request, res: Response, next: NextFunction) => {
    try {
      const result = cancelOrderForUser(db, simulator, req.user!.id, getParam(req, 'id'));
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
