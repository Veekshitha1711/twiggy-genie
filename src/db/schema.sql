-- Twiggy schema. Idempotent: safe to run on every boot.

CREATE TABLE IF NOT EXISTS restaurants (
  id           TEXT PRIMARY KEY,           -- R001..R120 (kept from dataset)
  name         TEXT NOT NULL,
  city         TEXT NOT NULL,
  cuisine      TEXT NOT NULL,
  description  TEXT NOT NULL,              -- raw, untrusted; sanitised on the way out
  lat          DOUBLE PRECISION NOT NULL,
  lng          DOUBLE PRECISION NOT NULL,
  rating       REAL NOT NULL,
  open_hours   TEXT NOT NULL,
  is_open      BOOLEAN NOT NULL,
  price_band   INT NOT NULL
);
CREATE INDEX IF NOT EXISTS restaurants_city_idx ON restaurants (city);

CREATE TABLE IF NOT EXISTS dishes (
  id             TEXT PRIMARY KEY,         -- D0001..D3000
  restaurant_id  TEXT NOT NULL REFERENCES restaurants(id),
  name           TEXT NOT NULL,
  veg_type       TEXT NOT NULL CHECK (veg_type IN ('veg','egg','nonveg')),
  jain_friendly  BOOLEAN NOT NULL,
  spice_level    INT NOT NULL,
  allergens      TEXT[] NOT NULL DEFAULT '{}',
  price          INT NOT NULL,             -- rupees
  prep_minutes   INT NOT NULL,
  rating         REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS dishes_restaurant_idx ON dishes (restaurant_id);

CREATE TABLE IF NOT EXISTS users (
  id             TEXT PRIMARY KEY,
  email          TEXT UNIQUE NOT NULL,
  password_hash  TEXT,                     -- NULL for eval users (token-only)
  name           TEXT NOT NULL DEFAULT '',
  diet           TEXT NOT NULL DEFAULT 'nonveg' CHECK (diet IN ('veg','jain','eggetarian','nonveg')),
  allergens      TEXT[] NOT NULL DEFAULT '{}',
  budget         INT NOT NULL DEFAULT 500,
  city           TEXT NOT NULL DEFAULT 'Bengaluru',
  address        TEXT NOT NULL DEFAULT '',
  lat            DOUBLE PRECISION NOT NULL,
  lng            DOUBLE PRECISION NOT NULL,
  is_eval        BOOLEAN NOT NULL DEFAULT FALSE,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Opaque bearer tokens. Only the SHA-256 is stored.
CREATE TABLE IF NOT EXISTS auth_tokens (
  token_hash   TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at   TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS auth_tokens_user_idx ON auth_tokens (user_id);

-- One active cart per user, from a single restaurant.
CREATE TABLE IF NOT EXISTS carts (
  user_id        TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id  TEXT REFERENCES restaurants(id),
  version        INT NOT NULL DEFAULT 0,   -- bumped on every change; previews pin a version
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS cart_items (
  user_id   TEXT NOT NULL REFERENCES carts(user_id) ON DELETE CASCADE,
  dish_id   TEXT NOT NULL REFERENCES dishes(id),
  quantity  INT NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (user_id, dish_id)
);

-- Issued by preview_order, consumed by place_order. Single use, short-lived, pinned to a cart version.
CREATE TABLE IF NOT EXISTS order_confirmations (
  id             TEXT PRIMARY KEY,
  user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cart_version   INT NOT NULL,
  restaurant_id  TEXT NOT NULL,
  total          INT NOT NULL,
  items          JSONB NOT NULL,
  high_value     BOOLEAN NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at     TIMESTAMPTZ NOT NULL,
  used_at        TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS orders (
  id                TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id     TEXT NOT NULL REFERENCES restaurants(id),
  confirmation_id   TEXT UNIQUE NOT NULL REFERENCES order_confirmations(id),
  items             JSONB NOT NULL,
  total             INT NOT NULL,
  address           TEXT NOT NULL,          -- always copied from the profile, never from tool input
  status            TEXT NOT NULL CHECK (status IN ('PLACED','ACCEPTED','PREPARING','OUT_FOR_DELIVERY','DELIVERED','CANCELLED')),
  eta_minutes       INT NOT NULL,
  schedule          JSONB NOT NULL,         -- planned timestamps for each status (simulator)
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS orders_user_idx ON orders (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_active_idx ON orders (status) WHERE status NOT IN ('DELIVERED','CANCELLED');

CREATE TABLE IF NOT EXISTS order_events (
  id         BIGSERIAL PRIMARY KEY,
  order_id   TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  status     TEXT NOT NULL,
  at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Genie conversation memory (server-side, per user).
CREATE TABLE IF NOT EXISTS conversations (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  messages    JSONB NOT NULL DEFAULT '[]',  -- OpenAI-format message list (without system prompt)
  state       JSONB NOT NULL DEFAULT '{}',  -- guard state: pending preview, session constraints...
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
