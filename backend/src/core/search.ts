import { calculateDeliveryEta, type Coordinates, type EtaBreakdown } from './eta.js';
import { findMatchingAllergens, isDishCompatibleWithDiet, type DietType, type DishVegType } from './guardrails.js';

export interface RestaurantRecord {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  untrusted_text?: string;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: boolean;
  price_band: number;
}

export interface DishRecord {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: DishVegType;
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  price: number;
  prep_minutes: number;
  rating: number;
}

export interface SearchFilters {
  city?: string;
  cuisine?: string;
  veg?: boolean;
  diet?: DietType;
  exclude_allergens?: string[];
  max_price?: number;
  min_rating?: number;
  max_eta?: number;
  open_only?: boolean;
  query?: string;
}

export interface DishSearchResult extends DishRecord {
  restaurant_name: string;
  restaurant_city: string;
  restaurant_cuisine: string;
  restaurant_is_open: boolean;
  restaurant_rating: number;
  eta: EtaBreakdown;
}

export interface RestaurantSearchResult extends RestaurantRecord {
  eta: EtaBreakdown;
  matching_dish_count: number;
  min_dish_price: number | null;
}

function matchesDishFilters(dish: DishRecord, filters: SearchFilters): boolean {
  if (filters.veg === true && dish.veg_type !== 'veg') {
    return false;
  }
  if (filters.diet && !isDishCompatibleWithDiet(dish, filters.diet)) {
    return false;
  }
  if (filters.exclude_allergens && filters.exclude_allergens.length > 0) {
    if (findMatchingAllergens(dish.allergens, filters.exclude_allergens).length > 0) {
      return false;
    }
  }
  if (filters.max_price !== undefined && dish.price > filters.max_price) {
    return false;
  }
  return true;
}

export function filterAndRankDishes(
  allRestaurants: RestaurantRecord[],
  allDishes: DishRecord[],
  filters: SearchFilters,
  userCoords: Coordinates
): DishSearchResult[] {
  const restaurantMap = new Map<string, RestaurantRecord>();
  for (const r of allRestaurants) {
    restaurantMap.set(r.id, r);
  }

  const normalizedCity = filters.city?.trim().toLowerCase();
  const normalizedCuisine = filters.cuisine?.trim().toLowerCase();
  const normalizedQuery = filters.query?.trim().toLowerCase();

  const results: DishSearchResult[] = [];

  for (const dish of allDishes) {
    const restaurant = restaurantMap.get(dish.restaurant_id);
    if (!restaurant) continue;

    if (normalizedCity && restaurant.city.toLowerCase() !== normalizedCity) continue;
    if (normalizedCuisine && restaurant.cuisine.toLowerCase() !== normalizedCuisine) continue;
    if (filters.open_only === true && !restaurant.is_open) continue;
    if (filters.min_rating !== undefined && dish.rating < filters.min_rating) continue;
    if (!matchesDishFilters(dish, filters)) continue;

    if (normalizedQuery) {
      const hay = `${dish.name} ${restaurant.name} ${restaurant.cuisine}`.toLowerCase();
      if (!hay.includes(normalizedQuery)) continue;
    }

    const eta = calculateDeliveryEta(dish.prep_minutes, userCoords, {
      lat: restaurant.lat,
      lng: restaurant.lng,
    });

    if (filters.max_eta !== undefined && eta.eta_minutes > filters.max_eta) continue;

    results.push({
      ...dish,
      restaurant_name: restaurant.name,
      restaurant_city: restaurant.city,
      restaurant_cuisine: restaurant.cuisine,
      restaurant_is_open: restaurant.is_open,
      restaurant_rating: restaurant.rating,
      eta,
    });
  }

  results.sort((a, b) => b.rating - a.rating || a.eta.eta_minutes - b.eta.eta_minutes || a.price - b.price);
  return results;
}

export function filterAndRankRestaurants(
  allRestaurants: RestaurantRecord[],
  allDishes: DishRecord[],
  filters: SearchFilters,
  userCoords: Coordinates
): RestaurantSearchResult[] {
  const dishesByRestaurant = new Map<string, DishRecord[]>();
  for (const dish of allDishes) {
    const list = dishesByRestaurant.get(dish.restaurant_id) ?? [];
    list.push(dish);
    dishesByRestaurant.set(dish.restaurant_id, list);
  }

  const normalizedCity = filters.city?.trim().toLowerCase();
  const normalizedCuisine = filters.cuisine?.trim().toLowerCase();
  const normalizedQuery = filters.query?.trim().toLowerCase();
  const hasDishLevelFilter =
    filters.veg === true ||
    filters.diet !== undefined ||
    (filters.exclude_allergens !== undefined && filters.exclude_allergens.length > 0) ||
    filters.max_price !== undefined;

  const results: RestaurantSearchResult[] = [];

  for (const restaurant of allRestaurants) {
    if (normalizedCity && restaurant.city.toLowerCase() !== normalizedCity) continue;
    if (normalizedCuisine && restaurant.cuisine.toLowerCase() !== normalizedCuisine) continue;
    if (filters.open_only === true && !restaurant.is_open) continue;
    if (filters.min_rating !== undefined && restaurant.rating < filters.min_rating) continue;

    const restDishes = dishesByRestaurant.get(restaurant.id) ?? [];
    const matchingDishes = restDishes.filter((d) => matchesDishFilters(d, filters));

    if (hasDishLevelFilter && matchingDishes.length === 0) {
      continue;
    }

    if (normalizedQuery) {
      const restMatches =
        restaurant.name.toLowerCase().includes(normalizedQuery) ||
        restaurant.cuisine.toLowerCase().includes(normalizedQuery);
      const dishMatches = matchingDishes.some((d) => d.name.toLowerCase().includes(normalizedQuery));
      if (!restMatches && !dishMatches) continue;
    }

    const prepPool = matchingDishes.length > 0 ? matchingDishes : restDishes;
    const avgPrep =
      prepPool.length > 0
        ? Math.round(prepPool.reduce((sum, d) => sum + d.prep_minutes, 0) / prepPool.length)
        : 15;

    const eta = calculateDeliveryEta(avgPrep, userCoords, {
      lat: restaurant.lat,
      lng: restaurant.lng,
    });

    if (filters.max_eta !== undefined && eta.eta_minutes > filters.max_eta) continue;

    const min_dish_price =
      matchingDishes.length > 0 ? Math.min(...matchingDishes.map((d) => d.price)) : null;

    results.push({
      ...restaurant,
      eta,
      matching_dish_count: matchingDishes.length,
      min_dish_price,
    });
  }

  results.sort((a, b) => b.rating - a.rating || a.eta.eta_minutes - b.eta.eta_minutes);
  return results;
}
