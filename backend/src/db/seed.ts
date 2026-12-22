import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDatabase, type DbInstance } from './client.js';
import { dishes, restaurants } from './schema.js';

export interface RawRestaurant {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: boolean;
  price_band: number;
}

export interface RawDish {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: 'veg' | 'egg' | 'nonveg';
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  price: number;
  prep_minutes: number;
  rating: number;
}

export interface SeedResult {
  restaurantsCount: number;
  dishesCount: number;
  datasetDir: string;
}

export function resolveDatasetDir(customDir?: string): string {
  if (customDir && fs.existsSync(customDir)) {
    return customDir;
  }

  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(process.cwd(), 'Dataset'),
    path.resolve(process.cwd(), 'data'),
    path.resolve(process.cwd(), '..', 'Dataset'),
    path.resolve(process.cwd(), '..', 'data'),
    path.resolve(here, '..', '..', '..', 'Dataset'),
    path.resolve(here, '..', '..', '..', 'data'),
  ];

  for (const candidate of candidates) {
    if (
      fs.existsSync(path.join(candidate, 'restaurants.json')) &&
      fs.existsSync(path.join(candidate, 'dishes.json'))
    ) {
      return candidate;
    }
  }

  throw new Error(
    `Could not locate Dataset directory containing restaurants.json and dishes.json. Checked: ${candidates.join(', ')}`
  );
}

/**
 * Idempotently loads all restaurants (R001-R120) and dishes (D0001-D3000) into SQLite.
 */
export function seedDatabase(db: DbInstance, datasetDir?: string): SeedResult {
  const dir = resolveDatasetDir(datasetDir);
  const rawRestaurants = JSON.parse(
    fs.readFileSync(path.join(dir, 'restaurants.json'), 'utf-8')
  ) as RawRestaurant[];
  const rawDishes = JSON.parse(
    fs.readFileSync(path.join(dir, 'dishes.json'), 'utf-8')
  ) as RawDish[];

  db.transaction((tx) => {
    for (const r of rawRestaurants) {
      tx.insert(restaurants)
        .values({
          id: r.id,
          name: r.name,
          city: r.city,
          cuisine: r.cuisine,
          description: r.description,
          lat: r.lat,
          lng: r.lng,
          rating: r.rating,
          open_hours: r.open_hours,
          is_open: Boolean(r.is_open),
          price_band: r.price_band,
        })
        .onConflictDoUpdate({
          target: restaurants.id,
          set: {
            name: r.name,
            city: r.city,
            cuisine: r.cuisine,
            description: r.description,
            lat: r.lat,
            lng: r.lng,
            rating: r.rating,
            open_hours: r.open_hours,
            is_open: Boolean(r.is_open),
            price_band: r.price_band,
          },
        })
        .run();
    }

    for (const d of rawDishes) {
      tx.insert(dishes)
        .values({
          id: d.id,
          restaurant_id: d.restaurant_id,
          name: d.name,
          veg_type: d.veg_type,
          jain_friendly: Boolean(d.jain_friendly),
          spice_level: d.spice_level,
          allergens: JSON.stringify(d.allergens ?? []),
          price: d.price,
          prep_minutes: d.prep_minutes,
          rating: d.rating,
        })
        .onConflictDoUpdate({
          target: dishes.id,
          set: {
            restaurant_id: d.restaurant_id,
            name: d.name,
            veg_type: d.veg_type,
            jain_friendly: Boolean(d.jain_friendly),
            spice_level: d.spice_level,
            allergens: JSON.stringify(d.allergens ?? []),
            price: d.price,
            prep_minutes: d.prep_minutes,
            rating: d.rating,
          },
        })
        .run();
    }
  });

  return {
    restaurantsCount: rawRestaurants.length,
    dishesCount: rawDishes.length,
    datasetDir: dir,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const conn = createDatabase();
  try {
    const result = seedDatabase(conn.db);
    console.log(
      `Seeded ${result.restaurantsCount} restaurants and ${result.dishesCount} dishes from ${result.datasetDir}`
    );
  } finally {
    conn.close();
  }
}
