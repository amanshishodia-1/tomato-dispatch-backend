CREATE TABLE actors (
  id uuid PRIMARY KEY,
  role text NOT NULL CHECK (role IN ('customer', 'restaurant', 'rider', 'admin')),
  name text NOT NULL,
  capacity int NOT NULL DEFAULT 2,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE orders (
  id uuid PRIMARY KEY,
  customer_id uuid NOT NULL REFERENCES actors(id),
  restaurant_id uuid NOT NULL REFERENCES actors(id),
  rider_id uuid NULL REFERENCES actors(id),
  status text NOT NULL CHECK (
    status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')
  ),
  total numeric NOT NULL,
  pickup_lat float8 NOT NULL,
  pickup_lng float8 NOT NULL,
  dropoff_lat float8 NOT NULL,
  dropoff_lng float8 NOT NULL,
  payment_status text NOT NULL DEFAULT 'PENDING',
  idempotency_key text,
  request_hash text,
  version int NOT NULL DEFAULT 0,
  placed_at timestamptz NULL,
  accepted_at timestamptz NULL,
  ready_at timestamptz NULL,
  picked_up_at timestamptz NULL,
  delivered_at timestamptz NULL,
  cancelled_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (customer_id, idempotency_key)
);

CREATE TABLE offers (
  id uuid PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES orders(id),
  rider_id uuid NOT NULL REFERENCES actors(id),
  status text NOT NULL CHECK (status IN ('PENDING', 'ACCEPTED', 'EXPIRED', 'REJECTED')),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  responded_at timestamptz NULL
);

CREATE UNIQUE INDEX one_live_offer_per_order
  ON offers(order_id)
  WHERE status IN ('PENDING', 'ACCEPTED');

CREATE TABLE payment_events (
  id text PRIMARY KEY,
  type text NOT NULL,
  order_id uuid NOT NULL,
  amount numeric,
  processed_at timestamptz NOT NULL DEFAULT now()
);
