-- How to fetch one district's directory, chosen by a person. No row means decide per page.
CREATE TABLE source_fetch_modes (
  nces_id text PRIMARY KEY REFERENCES agencies,
  mode    text NOT NULL CHECK (mode IN ('static', 'browser'))
);

-- One row per "crawl enqueue", by hand or by the schedule.
CREATE TABLE crawl_runs (
  id           integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  state        text NOT NULL,
  max_pages    integer NOT NULL,
  -- Requests allowed for one attempt at one district.
  max_requests integer NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- One row per district per run, including the districts that were not queued.
CREATE TABLE crawl_districts (
  run_id      integer NOT NULL REFERENCES crawl_runs,
  nces_id     text NOT NULL REFERENCES agencies,
  -- 'pending' means the job queue says what is happening to it.
  outcome     text NOT NULL CHECK (outcome IN
              ('pending', 'done', 'failed', 'no_source', 'not_operating', 'already_queued')),
  job_id      uuid,
  url         text,
  fetch_mode  text CHECK (fetch_mode IN ('static', 'browser')),
  -- Why it failed, or what was left out of a district that is done.
  reason      text,
  -- True when the page cap or request cap stopped the crawl before the last page.
  truncated   boolean NOT NULL DEFAULT false,
  finished_at timestamptz,
  PRIMARY KEY (run_id, nces_id)
);

-- Every version of every page fetched. The bytes are on disk, named by their SHA-256.
CREATE TABLE page_fetches (
  run_id          integer NOT NULL,
  nces_id         text NOT NULL,
  url             text NOT NULL,
  final_url       text NOT NULL,
  status          integer NOT NULL,
  fetched_with    text NOT NULL CHECK (fetched_with IN ('static', 'browser')),
  -- The response body from the server.
  raw_sha256      text NOT NULL,
  -- The document after scripts ran. Only for 'browser'.
  rendered_sha256 text,
  -- Hash of the normalised visible text, which is what change detection compares.
  content_sha256  text NOT NULL,
  -- Against the last successful fetch of this URL in an earlier run. NULL for errors.
  change          text CHECK (change IN ('new', 'changed', 'unchanged')),
  -- Pagination links on this page, so a resumed crawl need not fetch it again.
  next_urls       text[] NOT NULL,
  -- Requests the browser was refused while rendering it, kept for the same reason.
  problems        text[] NOT NULL,
  fetched_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (run_id, nces_id, url),
  FOREIGN KEY (run_id, nces_id) REFERENCES crawl_districts
);

CREATE INDEX page_fetches_history ON page_fetches (nces_id, url, run_id);
