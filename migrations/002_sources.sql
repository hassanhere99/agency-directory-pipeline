-- What happened the last time discovery ran for a district. No row means it never ran.
CREATE TABLE discovery_outcomes (
  nces_id    text PRIMARY KEY REFERENCES agencies,
  outcome    text NOT NULL
             CHECK (outcome IN ('found', 'nothing_found', 'blocked_by_robots', 'error')),
  message    text,
  -- The home page after redirects.
  home_url   text,
  requests   integer NOT NULL,
  checked_at timestamptz NOT NULL DEFAULT now()
);

-- Pages that may be the staff directory. Replaced each time the home page is read.
CREATE TABLE source_candidates (
  nces_id       text NOT NULL REFERENCES agencies,
  -- 1 is the best.
  rank          integer NOT NULL,
  url           text NOT NULL,
  score         integer NOT NULL,
  reasons       text[] NOT NULL,
  -- Set when the page is on a host other than the district's site.
  external_host text,
  PRIMARY KEY (nces_id, rank)
);

-- The URL a person chose. Discovery never writes to this table.
CREATE TABLE source_confirmations (
  nces_id      text PRIMARY KEY REFERENCES agencies,
  url          text NOT NULL,
  confirmed_at timestamptz NOT NULL DEFAULT now()
);
