-- One row per school district (NCES "local education agency").
CREATE TABLE agencies (
  -- Seven digits. Text, because leading zeros are part of the id.
  nces_id     text PRIMARY KEY CHECK (nces_id ~ '^[0-9]{7}$'),
  name        text NOT NULL,
  state       text NOT NULL CHECK (state ~ '^[A-Z]{2}$'),
  -- Normalised URL, NULL when the source value is empty or unusable.
  website_url text,
  -- The source value as downloaded, so the normaliser can be checked or re-run.
  website_raw text,
  -- Source text for operating status and agency type, stored as is.
  status      text,
  agency_type text,
  school_year text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
