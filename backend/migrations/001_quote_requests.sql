CREATE TABLE IF NOT EXISTS quote_requests (
  id BIGSERIAL PRIMARY KEY,
  tracking_code_hash CHAR(64) NOT NULL UNIQUE,
  phone VARCHAR(16) NOT NULL,
  origin_text VARCHAR(100) NOT NULL,
  origin_code VARCHAR(3),
  destination_text VARCHAR(100) NOT NULL,
  destination_code VARCHAR(3),
  depart_date DATE NOT NULL,
  return_date DATE,
  passengers SMALLINT NOT NULL CHECK (passengers BETWEEN 1 AND 9),
  trip_type VARCHAR(12) NOT NULL CHECK (trip_type IN ('one', 'round')),
  route_type VARCHAR(16) NOT NULL CHECK (route_type IN ('domestic', 'international')),
  status VARCHAR(16) NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'in_review', 'answered', 'cancelled')),
  admin_reply TEXT,
  approved_price_toman BIGINT CHECK (approved_price_toman IS NULL OR approved_price_toman >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  responded_at TIMESTAMPTZ,
  CHECK ((trip_type = 'one' AND return_date IS NULL) OR
         (trip_type = 'round' AND return_date IS NOT NULL AND return_date > depart_date)),
  CHECK ((status = 'answered' AND responded_at IS NOT NULL) OR status <> 'answered')
);

CREATE INDEX IF NOT EXISTS quote_requests_phone_created_idx
  ON quote_requests (phone, created_at DESC);
CREATE INDEX IF NOT EXISTS quote_requests_status_created_idx
  ON quote_requests (status, created_at DESC);
