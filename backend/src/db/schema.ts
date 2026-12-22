import { integer, real, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const users = sqliteTable('users', {
  id: text('id').primaryKey(),
  email: text('email').notNull().unique(),
  password_hash: text('password_hash').notNull(),
  address: text('address').notNull(),
  lat: real('lat').notNull(),
  lng: real('lng').notNull(),
  diet: text('diet', { enum: ['veg', 'jain', 'eggetarian', 'nonveg'] }).notNull(),
  allergens: text('allergens').notNull().default('[]'),
  default_budget: integer('default_budget'),
  city: text('city').notNull(),
  created_at: integer('created_at').notNull(),
});

export const auth_tokens = sqliteTable('auth_tokens', {
  id: text('id').primaryKey(),
  user_id: text('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  token_hash: text('token_hash').notNull().unique(),
  created_at: integer('created_at').notNull(),
  expires_at: integer('expires_at'),
});

export const restaurants = sqliteTable('restaurants', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  city: text('city').notNull(),
  cuisine: text('cuisine').notNull(),
  description: text('description').notNull(),
  lat: real('lat').notNull(),
  lng: real('lng').notNull(),
  rating: real('rating').notNull(),
  open_hours: text('open_hours').notNull(),
  is_open: integer('is_open', { mode: 'boolean' }).notNull(),
  price_band: integer('price_band').notNull(),
});

export const dishes = sqliteTable('dishes', {
  id: text('id').primaryKey(),
  restaurant_id: text('restaurant_id')
    .notNull()
    .references(() => restaurants.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  veg_type: text('veg_type', { enum: ['veg', 'egg', 'nonveg'] }).notNull(),
  jain_friendly: integer('jain_friendly', { mode: 'boolean' }).notNull(),
  spice_level: integer('spice_level').notNull(),
  allergens: text('allergens').notNull().default('[]'),
  price: integer('price').notNull(),
  prep_minutes: integer('prep_minutes').notNull(),
  rating: real('rating').notNull(),
});

export const carts = sqliteTable('carts', {
  id: text('id').primaryKey(),
  user_id: text('user_id')
    .notNull()
    .unique()
    .references(() => users.id, { onDelete: 'cascade' }),
  restaurant_id: text('restaurant_id').references(() => restaurants.id),
  updated_at: integer('updated_at').notNull(),
});

export const cart_items = sqliteTable('cart_items', {
  id: text('id').primaryKey(),
  cart_id: text('cart_id')
    .notNull()
    .references(() => carts.id, { onDelete: 'cascade' }),
  dish_id: text('dish_id')
    .notNull()
    .references(() => dishes.id, { onDelete: 'cascade' }),
  quantity: integer('quantity').notNull(),
  unit_price: integer('unit_price').notNull(),
});

export const confirmations = sqliteTable('confirmations', {
  id: text('id').primaryKey(),
  user_id: text('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  cart_hash: text('cart_hash').notNull(),
  total_amount: integer('total_amount').notNull(),
  expires_at: integer('expires_at').notNull(),
  used_at: integer('used_at'),
  created_at: integer('created_at').notNull(),
});

export const orders = sqliteTable('orders', {
  id: text('id').primaryKey(),
  user_id: text('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  restaurant_id: text('restaurant_id')
    .notNull()
    .references(() => restaurants.id),
  confirmation_id: text('confirmation_id').references(() => confirmations.id),
  items_json: text('items_json').notNull(),
  total_amount: integer('total_amount').notNull(),
  delivery_address: text('delivery_address').notNull(),
  eta_minutes: integer('eta_minutes').notNull(),
  status: text('status', {
    enum: ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED'],
  }).notNull(),
  status_history_json: text('status_history_json').notNull(),
  created_at: integer('created_at').notNull(),
  updated_at: integer('updated_at').notNull(),
});
