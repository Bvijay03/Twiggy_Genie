import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { calculateDeliveryEta, haversineKm } from '../src/core/eta.js';
import { filterAndRankDishes, filterAndRankRestaurants } from '../src/core/search.js';
import { createDatabase, type DatabaseConnection } from '../src/db/client.js';
import { dishes, restaurants } from '../src/db/schema.js';
import { seedDatabase } from '../src/db/seed.js';
import { OrderSimulator } from '../src/simulator/orderSimulator.js';

describe('Dataset seed, ETA, and search filters', () => {
  let conn: DatabaseConnection;
  let simulator: OrderSimulator;
  let baseUrl: string;
  let closeServer: () => Promise<void>;

  beforeAll(async () => {
    conn = createDatabase(':memory:');
    seedDatabase(conn.db);
    // Run a second time to verify idempotency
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

  it('seeds idempotently with exact dataset counts and preserved IDs', () => {
    const allRestaurants = conn.db.select().from(restaurants).all();
    const allDishes = conn.db.select().from(dishes).all();
    expect(allRestaurants).toHaveLength(120);
    expect(allDishes).toHaveLength(3000);
    expect(allRestaurants.some((r) => r.id === 'R001')).toBe(true);
    expect(allDishes.some((d) => d.id === 'D0001')).toBe(true);
  });

  it('computes haversine distance and documented delivery ETA accurately', () => {
    const samePoint = calculateDeliveryEta(12, { lat: 12.97, lng: 77.59 }, { lat: 12.97, lng: 77.59 });
    expect(samePoint.distance_km).toBe(0);
    expect(samePoint.travel_minutes).toBe(5);
    expect(samePoint.eta_minutes).toBe(17);

    // Bengaluru to Mumbai is ~840 km
    const blrToBom = haversineKm({ lat: 12.9716, lng: 77.5946 }, { lat: 19.076, lng: 72.8777 });
    expect(blrToBom).toBeGreaterThan(830);
    expect(blrToBom).toBeLessThan(860);

    // ~5 km at 25 km/h = 12 min + 5 buffer = 17 min travel + 10 prep = 27 min ETA
    const nearEta = calculateDeliveryEta(10, { lat: 12.9716, lng: 77.5946 }, { lat: 13.0165, lng: 77.5946 });
    expect(nearEta.distance_km).toBeGreaterThan(4.9);
    expect(nearEta.distance_km).toBeLessThan(5.1);
    expect(nearEta.travel_minutes).toBe(17);
    expect(nearEta.eta_minutes).toBe(27);
  });

  it('filters dishes and restaurants by cuisine, veg, max_price, min_rating, and max_eta', () => {
    const restRows = conn.db
      .select()
      .from(restaurants)
      .all()
      .map((r) => ({ ...r, is_open: Boolean(r.is_open) }));
    const dishRows = conn.db
      .select()
      .from(dishes)
      .all()
      .map((d) => ({
        ...d,
        jain_friendly: Boolean(d.jain_friendly),
        allergens: JSON.parse(d.allergens) as string[],
      }));

    const userCoords = { lat: 12.96801, lng: 77.5871 };
    const matchedDishes = filterAndRankDishes(
      restRows,
      dishRows,
      {
        city: 'Bengaluru',
        cuisine: 'South Indian',
        veg: true,
        max_price: 300,
        min_rating: 4.0,
        max_eta: 45,
      },
      userCoords
    );

    expect(matchedDishes.length).toBeGreaterThan(0);
    for (const d of matchedDishes) {
      expect(d.restaurant_city).toBe('Bengaluru');
      expect(d.restaurant_cuisine).toBe('South Indian');
      expect(d.veg_type).toBe('veg');
      expect(d.price).toBeLessThanOrEqual(300);
      expect(d.rating).toBeGreaterThanOrEqual(4.0);
      expect(d.eta.eta_minutes).toBeLessThanOrEqual(45);
    }

    const matchedRestaurants = filterAndRankRestaurants(
      restRows,
      dishRows,
      {
        city: 'Bengaluru',
        cuisine: 'South Indian',
        veg: true,
        max_price: 300,
        min_rating: 4.0,
      },
      userCoords
    );
    expect(matchedRestaurants.length).toBeGreaterThan(0);
    for (const r of matchedRestaurants) {
      expect(r.city).toBe('Bengaluru');
      expect(r.cuisine).toBe('South Indian');
      expect(r.rating).toBeGreaterThanOrEqual(4.0);
      expect(r.matching_dish_count).toBeGreaterThan(0);
      expect(r.min_dish_price).not.toBeNull();
      expect(r.min_dish_price!).toBeLessThanOrEqual(300);
    }
  });

  it('serves filtered search over HTTP API with ETA breakdown', async () => {
    const res = await fetch(
      `${baseUrl}/api/dishes/search?city=Bengaluru&cuisine=South%20Indian&veg=true&max_price=280&min_rating=4.2`
    );
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      count: number;
      dishes: Array<{
        veg_type: string;
        price: number;
        rating: number;
        restaurant_cuisine: string;
        eta: { eta_minutes: number; prep_minutes: number; travel_minutes: number; distance_km: number };
      }>;
    };
    expect(data.count).toBeGreaterThan(0);
    for (const d of data.dishes) {
      expect(d.veg_type).toBe('veg');
      expect(d.price).toBeLessThanOrEqual(280);
      expect(d.rating).toBeGreaterThanOrEqual(4.2);
      expect(d.restaurant_cuisine).toBe('South Indian');
      expect(d.eta.eta_minutes).toBe(d.eta.prep_minutes + d.eta.travel_minutes);
    }
  });
});
