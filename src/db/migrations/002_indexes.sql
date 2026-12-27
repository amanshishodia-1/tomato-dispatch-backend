CREATE INDEX IF NOT EXISTS idx_offers_order_id_status
  ON offers(order_id, status);

CREATE INDEX IF NOT EXISTS idx_offers_rider_id_status_expires_at
  ON offers(rider_id, status, expires_at);

CREATE INDEX IF NOT EXISTS idx_orders_rider_id_status
  ON orders(rider_id, status);

CREATE INDEX IF NOT EXISTS idx_orders_status_rider_id_ready_at
  ON orders(status, rider_id, ready_at);

CREATE INDEX IF NOT EXISTS idx_orders_customer_id_created_at_desc
  ON orders(customer_id, created_at DESC);
