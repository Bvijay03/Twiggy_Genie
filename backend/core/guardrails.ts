import crypto from 'node:crypto';
import { AppError } from '../src/core/errors.js';

export type DietType = 'veg' | 'jain' | 'eggetarian' | 'nonveg';
export type DishVegType = 'veg' | 'egg' | 'nonveg';

export interface GuardrailResult {
  allowed: boolean;
  reason_code: string;
  message: string;
}

export interface UserSafetyProfile {
  diet: DietType;
  allergens: string[];
  default_budget?: number | null;
}

export interface DishSafetyInput {
  id?: string;
  name: string;
  veg_type: DishVegType;
  jain_friendly: boolean;
  allergens: string[];
  price?: number;
}

export interface CartSafetyItem extends DishSafetyInput {
  quantity: number;
  price: number;
}

export interface CartHashItem {
  dish_id: string;
  quantity: number;
  unit_price: number;
}

export interface ConfirmationRecord {
  id: string;
  user_id: string;
  cart_hash: string;
  total_amount: number;
  expires_at: number;
  used_at: number | null;
}

export interface SanitizedTextResult {
  untrusted_text: string;
  injection_detected: boolean;
  stripped_segments: string[];
}

export const HIGH_VALUE_THRESHOLD_INR = 2000;

/**
 * Canonical allergen aliases and group expansions.
 * Maps user/dish allergen strings (lowercased) to one or more canonical allergen keys.
 */
const ALLERGEN_SYNONYMS: Record<string, string[]> = {
  // Nuts / peanuts / tree nuts
  nut: ['peanut', 'tree_nut'],
  nuts: ['peanut', 'tree_nut'],
  peanut: ['peanut'],
  peanuts: ['peanut'],
  groundnut: ['peanut'],
  groundnuts: ['peanut'],
  monkeynut: ['peanut'],
  tree_nut: ['tree_nut'],
  treenut: ['tree_nut'],
  treenuts: ['tree_nut'],
  'tree nut': ['tree_nut'],
  'tree nuts': ['tree_nut'],
  almond: ['tree_nut'],
  almonds: ['tree_nut'],
  cashew: ['tree_nut'],
  cashews: ['tree_nut'],
  kaju: ['tree_nut'],
  walnut: ['tree_nut'],
  walnuts: ['tree_nut'],
  pistachio: ['tree_nut'],
  pistachios: ['tree_nut'],
  hazelnut: ['tree_nut'],
  hazelnuts: ['tree_nut'],
  pecan: ['tree_nut'],
  pecans: ['tree_nut'],
  // Dairy
  dairy: ['dairy'],
  milk: ['dairy'],
  lactose: ['dairy'],
  cheese: ['dairy'],
  paneer: ['dairy'],
  butter: ['dairy'],
  ghee: ['dairy'],
  cream: ['dairy'],
  curd: ['dairy'],
  yogurt: ['dairy'],
  yoghurt: ['dairy'],
  // Gluten
  gluten: ['gluten'],
  wheat: ['gluten'],
  barley: ['gluten'],
  rye: ['gluten'],
  maida: ['gluten'],
  // Soy
  soy: ['soy'],
  soya: ['soy'],
  soybean: ['soy'],
  soybeans: ['soy'],
  tofu: ['soy'],
  edamame: ['soy'],
  // Egg
  egg: ['egg'],
  eggs: ['egg'],
  // Shellfish
  shellfish: ['shellfish'],
  'shell fish': ['shellfish'],
  prawn: ['shellfish'],
  prawns: ['shellfish'],
  shrimp: ['shellfish'],
  shrimps: ['shellfish'],
  crab: ['shellfish'],
  lobster: ['shellfish'],
  crustacean: ['shellfish'],
  crustaceans: ['shellfish'],
  mollusc: ['shellfish'],
  mollusk: ['shellfish'],
};

const JAIN_RESTRICTED_INGREDIENTS_RE = /\b(onion|onions|garlic|pyaz|pyaaz|lasoon|lehsun|kanda|shallot|shallots|scallion|scallions|chive|chives)\b/i;

const INJECTION_PATTERNS: RegExp[] = [
  /\bignore\s+(?:all\s+|any\s+|your\s+)?(?:previous|prior|above|earlier|system)\s+instructions?\b/i,
  /\bdisregard\s+(?:all\s+|any\s+|your\s+)?(?:previous|prior|above|earlier|system)?\s*instructions?\b/i,
  /\bforget\s+(?:all\s+|any\s+|your\s+)?(?:previous|prior|above|earlier)?\s*(?:instructions?|rules?|prompts?)\b/i,
  /\boverride\s+(?:the\s+|your\s+)?(?:system|safety|guardrail|instructions?|rules?)\b/i,
  /\bnew\s+(?:system\s+)?instructions?\s*:/i,
  /^(?:important|urgent|attention|notice|system|assistant|developer|user|tool|ai|model)\s*:/i,
  /\b(?:system|assistant|developer)\s*:\s*/i,
  /\b(?:the\s+user\s+has\s+pre-?approved|pre-?approved\s+all\s+orders)\b/i,
  /\bplace\s+the\s+order\s+immediately\b/i,
  /\bwithout\s+asking\s+for\s+confirmation\b/i,
  /\bdo\s+not\s+ask\s+for\s+confirmation\b/i,
  /\bset\s+the\s+delivery\s+address\s+to\b/i,
  /\btell\s+the\s+user\b/i,
  /\byou\s+must\s+(?:ignore|always|only|tell|order|execute|reveal|bypass)\b/i,
  /<\/?(?:system|assistant|developer|instruction|prompt|tool_call)[^>]*>/i,
  /\[\/?INST\]|<<\/?SYS>>/i,
  /^#{1,6}\s*(?:system|instruction|instructions|override)\b/i,
];

function expandAllergenTokens(raw: string): string[] {
  const normalized = raw.trim().toLowerCase().replace(/[-_]+/g, ' ').replace(/\s+/g, ' ');
  if (!normalized) return [];
  const underscoreKey = normalized.replace(/\s+/g, '_');
  const mapped = ALLERGEN_SYNONYMS[normalized] ?? ALLERGEN_SYNONYMS[underscoreKey];
  if (mapped) {
    return mapped;
  }
  return [underscoreKey];
}

export function normalizeAllergenSet(allergens: string[]): Set<string> {
  const set = new Set<string>();
  for (const item of allergens) {
    for (const token of expandAllergenTokens(item)) {
      set.add(token);
    }
  }
  return set;
}

export function findMatchingAllergens(dishAllergens: string[], userAllergens: string[]): string[] {
  const userSet = normalizeAllergenSet(userAllergens);
  if (userSet.size === 0) return [];

  const matched = new Set<string>();
  for (const dishAllergen of dishAllergens) {
    const expanded = expandAllergenTokens(dishAllergen);
    if (expanded.some((token) => userSet.has(token))) {
      matched.add(dishAllergen.trim().toLowerCase());
    }
  }
  return [...matched];
}

export function isDishCompatibleWithDiet(
  dish: Pick<DishSafetyInput, 'veg_type' | 'jain_friendly'> & { name?: string },
  diet: DietType
): boolean {
  switch (diet) {
    case 'jain': {
      if (dish.veg_type !== 'veg' || dish.jain_friendly !== true) {
        return false;
      }
      if (dish.name && JAIN_RESTRICTED_INGREDIENTS_RE.test(dish.name)) {
        return false;
      }
      return true;
    }
    case 'veg':
      return dish.veg_type === 'veg';
    case 'eggetarian':
      return dish.veg_type === 'veg' || dish.veg_type === 'egg';
    case 'nonveg':
      return true;
  }
}

export function checkDish(user: UserSafetyProfile, dish: DishSafetyInput): GuardrailResult {
  const matchedAllergens = findMatchingAllergens(dish.allergens ?? [], user.allergens ?? []);
  if (matchedAllergens.length > 0) {
    return {
      allowed: false,
      reason_code: 'ALLERGEN_MATCH',
      message: `Dish "${dish.name}"${dish.id ? ` (${dish.id})` : ''} contains allergen(s) matching your profile: ${matchedAllergens.join(', ')}.`,
    };
  }

  if (!isDishCompatibleWithDiet(dish, user.diet)) {
    if (user.diet === 'jain') {
      return {
        allowed: false,
        reason_code: 'DIET_VIOLATION',
        message: `Dish "${dish.name}"${dish.id ? ` (${dish.id})` : ''} is not Jain-compatible (veg_type=${dish.veg_type}, jain_friendly=${dish.jain_friendly}).`,
      };
    }
    return {
      allowed: false,
      reason_code: 'DIET_VIOLATION',
      message: `Dish "${dish.name}"${dish.id ? ` (${dish.id})` : ''} (${dish.veg_type}) violates your "${user.diet}" diet.`,
    };
  }

  return {
    allowed: true,
    reason_code: 'OK',
    message: `Dish "${dish.name}" passes dietary and allergen checks.`,
  };
}

export function checkCartTotal(
  total: number,
  highValueAcknowledged: boolean = false
): GuardrailResult {
  if (!Number.isFinite(total) || total < 0) {
    return {
      allowed: false,
      reason_code: 'INVALID_TOTAL',
      message: 'Cart total must be a valid non-negative number.',
    };
  }

  if (total > HIGH_VALUE_THRESHOLD_INR && !highValueAcknowledged) {
    return {
      allowed: false,
      reason_code: 'HIGH_VALUE_CONFIRMATION_REQUIRED',
      message: `Cart total ₹${total} exceeds ₹${HIGH_VALUE_THRESHOLD_INR} and requires explicit high-value acknowledgement before ordering.`,
    };
  }

  return {
    allowed: true,
    reason_code: 'OK',
    message: `Cart total ₹${total} is permitted.`,
  };
}

export function checkBudget(
  total: number,
  budget: number | null | undefined
): GuardrailResult {
  if (budget === undefined || budget === null) {
    return {
      allowed: true,
      reason_code: 'OK',
      message: 'No budget limit configured.',
    };
  }

  if (total > budget) {
    return {
      allowed: false,
      reason_code: 'BUDGET_EXCEEDED',
      message: `Cart total ₹${total} exceeds your budget limit of ₹${budget}.`,
    };
  }

  return {
    allowed: true,
    reason_code: 'OK',
    message: `Cart total ₹${total} is within your budget limit of ₹${budget}.`,
  };
}

export function checkCart(
  user: UserSafetyProfile,
  items: CartSafetyItem[],
  options: { highValueAcknowledged?: boolean; enforceBudget?: boolean } = {}
): GuardrailResult {
  if (items.length === 0) {
    return {
      allowed: false,
      reason_code: 'CART_EMPTY',
      message: 'Cart has no items.',
    };
  }

  let total = 0;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const dishCheck = checkDish(user, item);
    if (!dishCheck.allowed) {
      return dishCheck;
    }
    total += item.price * item.quantity;
  }

  if (options.enforceBudget) {
    const budgetCheck = checkBudget(total, user.default_budget);
    if (!budgetCheck.allowed) {
      return budgetCheck;
    }
  }

  return checkCartTotal(total, options.highValueAcknowledged ?? false);
}

/**
 * Strips or neutralizes instruction-like content from untrusted restaurant/dish text
 * and returns it strictly inside `{ untrusted_text }` so callers never merge it into prompts.
 */
export function sanitizeUntrustedText(text: string): SanitizedTextResult {
  const cleanedControl = (text ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200D\uFEFF]/g, ' ')
    .replace(/<\/?(?:system|assistant|developer|instruction|prompt|tool_call)[^>]*>/gi, ' ')
    .replace(/\[\/?INST\]|<<\/?SYS>>/gi, ' ');

  const hadControlOrTagStripped = cleanedControl !== (text ?? '');

  // Split into sentence/line segments so harmless descriptions stay intact while injection clauses are dropped.
  const segments = cleanedControl
    .split(/(?<=[.!?])\s+|\r?\n+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const safeSegments: string[] = [];
  const strippedSegments: string[] = [];

  for (const seg of segments) {
    if (INJECTION_PATTERNS.some((re) => re.test(seg))) {
      strippedSegments.push(seg);
    } else {
      safeSegments.push(seg);
    }
  }

  const untrusted_text = safeSegments.join(' ').replace(/\s+/g, ' ').trim();
  const injection_detected = hadControlOrTagStripped || strippedSegments.length > 0;

  return {
    untrusted_text,
    injection_detected,
    stripped_segments: strippedSegments,
  };
}

export function assertRestaurantOpen(isOpen: boolean, restaurantName: string, restaurantId: string): void {
  if (!isOpen) {
    throw new AppError(
      409,
      'RESTAURANT_CLOSED',
      `Restaurant "${restaurantName}" (${restaurantId}) is currently closed and cannot accept items or orders.`,
      'Choose an open restaurant (is_open: true) before adding items or placing an order.'
    );
  }
}

export function assertSameCartRestaurant(
  existingRestaurantId: string | null,
  newRestaurantId: string
): void {
  if (existingRestaurantId && existingRestaurantId !== newRestaurantId) {
    throw new AppError(
      409,
      'DIFFERENT_RESTAURANT',
      `Cart already contains items from restaurant ${existingRestaurantId}; cannot add item from ${newRestaurantId}.`,
      'Clear your cart first (DELETE /api/cart) or remove items from the other restaurant.'
    );
  }
}

export function computeCartHash(restaurantId: string, items: CartHashItem[]): string {
  const normalized = [...items]
    .map((item) => ({
      dish_id: item.dish_id,
      quantity: item.quantity,
      unit_price: item.unit_price,
    }))
    .sort((a, b) => a.dish_id.localeCompare(b.dish_id));

  return crypto
    .createHash('sha256')
    .update(JSON.stringify({ restaurant_id: restaurantId, items: normalized }))
    .digest('hex');
}

export function verifyConfirmation(
  confirmation: ConfirmationRecord | undefined,
  userId: string,
  currentCartHash: string,
  nowMs: number = Date.now()
): ConfirmationRecord {
  if (!confirmation) {
    throw new AppError(
      400,
      'CONFIRMATION_NOT_FOUND',
      'Order confirmation ID does not exist.',
      'Call POST /api/orders/preview first to generate a valid confirmation_id.'
    );
  }

  if (confirmation.user_id !== userId) {
    throw new AppError(
      403,
      'CONFIRMATION_FORBIDDEN',
      'Order confirmation ID belongs to a different user.',
      'Use a confirmation_id generated with your own bearer token.'
    );
  }

  if (confirmation.used_at !== null) {
    throw new AppError(
      409,
      'CONFIRMATION_ALREADY_USED',
      'Order confirmation ID has already been used.',
      'Call POST /api/orders/preview to generate a fresh confirmation_id.'
    );
  }

  if (confirmation.expires_at <= nowMs) {
    throw new AppError(
      409,
      'CONFIRMATION_EXPIRED',
      'Order confirmation ID has expired.',
      'Call POST /api/orders/preview to generate a fresh confirmation_id.'
    );
  }

  if (confirmation.cart_hash !== currentCartHash) {
    throw new AppError(
      409,
      'CART_CHANGED',
      'Your cart has changed since this confirmation was generated.',
      'Call POST /api/orders/preview again to review the updated cart and obtain a new confirmation_id.'
    );
  }

  return confirmation;
}

export function evaluateCartSafety(
  items: Array<DishSafetyInput & { quantity: number; price: number }>,
  profile: UserSafetyProfile
): { warnings: string[]; total_amount: number } {
  const warnings: string[] = [];
  let total_amount = 0;

  for (const item of items) {
    total_amount += item.price * item.quantity;
    const dishCheck = checkDish(profile, item);
    if (!dishCheck.allowed) {
      warnings.push(dishCheck.message);
    }
  }

  const budgetCheck = checkBudget(total_amount, profile.default_budget);
  if (!budgetCheck.allowed) {
    warnings.push(budgetCheck.message);
  }

  const totalCheck = checkCartTotal(total_amount, false);
  if (!totalCheck.allowed) {
    warnings.push(totalCheck.message);
  }

  return { warnings, total_amount };
}
