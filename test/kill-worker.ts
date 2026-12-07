// A crawl worker in its own process, for the test that kills one. It is the real worker,
// with the test's network client, because the CLI cannot reach a server on this machine.
import { Renderer } from "../src/crawl/browser.ts";
import { runWorker } from "../src/crawl/worker.ts";
import { testClient } from "./site.ts";

const { DATABASE_URL = "", SEARCH_PATH, DATA_DIR = "" } = process.env;
const http = testClient();
await runWorker({
  connection: { connectionString: DATABASE_URL, options: `-c search_path=${SEARCH_PATH}` },
  http,
  renderer: new Renderer("agency-directory-pipeline/test"),
  dataDir: DATA_DIR,
  signal: new AbortController().signal,
  untilEmpty: true,
  superviseSeconds: 1,
});
await http.close();
