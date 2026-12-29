// Target: apps/api/test/url-import.test.ts
import { privateProductId } from "@honestonions/recipe-schema";
import { runDueJobs, schema, withNamespace } from "@honestonions/db";
import { startTestServer, type TestServer } from "@honestonions/db/testing";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createApp } from "../src/app.ts";
import { createAuth, createInvite } from "../src/auth.ts";
import { createPageFetcher, PageError } from "../src/fetch-page.ts";
import { createHousehold } from "../src/household.ts";
import { importTasks } from "../src/imports.ts";
import { openApiDocument } from "../src/openapi.ts";
import { failQueuedJob } from "./queued-job.ts";

const ORIGIN = "http://localhost";
const PROBLEMS = "https://honestonions.org/problems/";
const URL_ = "https://recipes.example.com/toast";

let server: TestServer;
beforeAll(async () => {
  server = await startTestServer();
}, 60_000);
afterAll(async () => {
  await server.stop();
});

/** Synthetic JSON-LD with invented text: never put a real recipe's prose in a test. */
const toast = {
  "@context": "https://schema.org",
  "@type": "Recipe",
  name: "Toast",
  recipeYield: "2",
  recipeIngredient: ["2 slices bread", "1 tablespoon butter"],
  recipeInstructions: [
    { "@type": "HowToStep", text: "Toast the bread." },
    { "@type": "HowToStep", text: "Spread on the butter." },
  ],
};

const script = (body: string) => `<script type="application/ld+json">${body}</script>`;
const page = (...scripts: string[]) => `<!doctype html><html><head>${scripts.join("\n")}</head><body></body></html>`;

/** A fresh database with a signed-in household owner; the job reads pages from `pages`. */
async function setup(pages: Readonly<Record<string, string>> = { [URL_]: page(script(JSON.stringify(toast))) }) {
  const database = await server.freshDatabase();
  const auth = createAuth({ db: database.db, secret: "test-secret-that-is-at-least-32-characters", baseURL: ORIGIN });
  const app = createApp({ logger: { error: () => undefined }, auth, db: database.db });
  const id = await createHousehold(database.db, "mine");
  const expiresAt = new Date(Date.now() + 3_600_000);
  const invite = await createInvite(database.db, { expiresAt, householdId: id, role: "owner" });
  const signUp = await app.request("/api/auth/sign-up/email", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ name: "mine", email: "mine@example.com", password: "correct horse battery", invite }),
  });
  expect(signUp.status).toBe(200);
  const session = signUp.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ");

  const fetched: string[] = [];
  const tasks = importTasks(database.db, {
    fetchPage: (url) => {
      fetched.push(url);
      const html = pages[url];
      return html === undefined ? Promise.reject(new PageError("the page couldn't be fetched")) : Promise.resolve(html);
    },
  });
  const get = (path: string) => app.request(`/api/v1${path}`, { headers: { Cookie: session } });
  const post = (body: unknown, type = "application/json") =>
    app.request("/api/v1/imports/url", {
      method: "POST",
      headers: { Cookie: session, Origin: ORIGIN, "Content-Type": type },
      body: JSON.stringify(body),
    });
  /** Queues `url`, runs the job, and returns the finished import. */
  const imported = async (url: string): Promise<unknown> => {
    const res = await post({ url });
    expect(res.status).toBe(202);
    const created = (await res.json()) as { id: string };
    await runDueJobs(database.migratorUrl, tasks);
    const result = (await (await get(`/imports/${created.id}`)).json()) as { status: string };
    if (result.status === "queued") return failQueuedJob(database, created.id);
    return result;
  };
  const library = async () => ((await (await get("/library")).json()) as { recipes: unknown[] }).recipes;
  return { app, database, id, fetched, post, get, imported, library };
}

async function problemOf(res: Response, status: number, slug: string) {
  expect(res.status).toBe(status);
  const body: unknown = await res.json();
  expect(body).toMatchObject({ type: `${PROBLEMS}${slug}` });
  return body;
}

describe("URL import", () => {
  test("a page's Recipe becomes an L0 recipe, with its source kept private", async () => {
    const { imported, library, get, database, id, fetched } = await setup();
    expect(await imported(URL_)).toMatchObject({
      status: "done",
      total: 1,
      imported: 1,
      duplicates: 0,
      failures: [],
      error: null,
    });
    expect(fetched).toEqual([URL_]);
    expect(await library()).toMatchObject([{ ref: "toast", title: "Toast", maturity: "L0", seq: 1 }]);
    expect(await (await get("/recipes/toast")).json()).toMatchObject({
      version: { implementation: { id: "toast-l0", provenance: { hadPrimarySource: [{ ref: "src-toast" }] } } },
    });
    const rows = await withNamespace(database.db, id, async (tx) => ({
      products: await tx.select().from(schema.products),
      sources: await tx.select().from(schema.sources),
    }));
    expect(rows.products).toMatchObject([
      {
        id: privateProductId("toast"),
        body: { id: privateProductId("toast"), slug: "toast", name: "Toast" },
      },
    ]);
    expect(rows.sources).toMatchObject([
      {
        id: "src-toast",
        ref: "toast",
        paprikaUid: null,
        body: {
          source: { id: "src-toast", url: URL_, license_status: "private-source" },
          ingredients: ["2 slices bread", "1 tablespoon butter"],
          directions: ["Toast the bread.", "Spread on the butter."],
        },
      },
    ]);
  });

  test("imports inline microdata once and stores only the private recipe and its source", async () => {
    const html = `<article itemscope itemtype="https://schema.org/Recipe">
      <h1 itemprop=name>Fruit cup</h1>
      <p itemprop=description>Story to drop.</p>
      <link itemprop=url href="https://other.example/">
      <meta itemprop=recipeIngredient content="1 pear">
      <p itemprop=recipeInstructions>Slice.<br>Serve.</p>
    </article>`;
    const { imported, library, database, id, fetched } = await setup({ [URL_]: html });
    expect(await imported(URL_)).toMatchObject({ status: "done", imported: 1 });
    expect(await imported(URL_)).toMatchObject({ status: "done", imported: 0, duplicates: 1 });
    expect(fetched).toEqual([URL_]);
    expect(await library()).toMatchObject([{ ref: "fruit-cup", title: "Fruit cup", maturity: "L0" }]);
    const rows = await withNamespace(database.db, id, (tx) => tx.select().from(schema.sources));
    expect(rows).toMatchObject([
      {
        body: {
          source: { via: "schema.org microdata", url: URL_, license_status: "private-source" },
          ingredients: ["1 pear"],
          directions: ["Slice.", "Serve."],
        },
      },
    ]);
    expect(JSON.stringify(rows)).not.toContain("Story to drop.");
  });

  test("finds the Recipe among several JSON-LD blocks, past one that isn't JSON", async () => {
    const html = page(
      script("{ not json"),
      script(JSON.stringify({ "@type": "WebSite", name: "Example" })),
      `<SCRIPT data-x="1" type='application/ld+json'>${JSON.stringify({ "@graph": [toast] })}</SCRIPT>`,
    );
    const { imported } = await setup({ [URL_]: html });
    expect(await imported(URL_)).toMatchObject({ status: "done", imported: 1 });
  });

  test.each([
    [
      "a microdata Recipe with no instructions",
      '<article itemscope itemtype="https://schema.org/Recipe"><meta itemprop=recipeIngredient content="1 pear"></article>',
      "recipe has no instructions",
    ],
    ["no structured data", page(), "no recipe found on the page"],
    ["JSON-LD with no Recipe", page(script(JSON.stringify({ "@type": "WebSite" }))), "no recipe found on the page"],
    [
      "a Recipe with no ingredients",
      page(script(JSON.stringify({ ...toast, recipeIngredient: [] }))),
      "recipe has no ingredients",
    ],
  ])("fails with a reason on %s", async (_name, html, error) => {
    const { imported, library } = await setup({ [URL_]: html });
    expect(await imported(URL_)).toMatchObject({ status: "failed", imported: 0, error });
    expect(await library()).toEqual([]);
  });

  test("fails with the fetcher's reason", async () => {
    const { imported } = await setup({});
    expect(await imported(URL_)).toMatchObject({ status: "failed", error: "the page couldn't be fetched" });
  });

  test("importing the same URL again adds nothing", async () => {
    const { imported, library } = await setup();
    await imported(URL_);
    const before = await library();
    expect(await imported(URL_)).toMatchObject({ status: "done", total: 1, imported: 0, duplicates: 1 });
    expect(await library()).toEqual(before);
  });

  test("a URL import skips both a held alias and a private ID retained through a rename", async () => {
    const { database, id, imported, get } = await setup();
    const body = { id: privateProductId("toast"), slug: "renamed", name: "Renamed", aliases: ["toast-2"] };
    await withNamespace(database.db, id, (tx) =>
      tx.insert(schema.products).values({ namespaceId: id, id: body.id, body }),
    );
    expect(await imported(URL_)).toMatchObject({ status: "done", imported: 1, recipes: [{ ref: "toast-3" }] });
    expect(await (await get("/recipes/toast-3")).json()).toMatchObject({
      version: { implementation: { produces: [{ product: privateProductId("toast-3") }] } },
    });
  });

  test("a different page with a taken name gets the next free ref", async () => {
    const other = "https://recipes.example.com/other-toast";
    const html = page(script(JSON.stringify(toast)));
    const { imported, library } = await setup({ [URL_]: html, [other]: html });
    await imported(URL_);
    expect(await imported(other)).toMatchObject({ imported: 1 });
    expect(await library()).toMatchObject([{ ref: "toast" }, { ref: "toast-2" }]);
  });

  test.each(["not a url", "ftp://example.com/toast", "file:///etc/passwd", "https://user:pw@example.com/toast"])(
    "refuses %s",
    async (url) => {
      const { post } = await setup();
      const body = await problemOf(await post({ url }), 422, "validation-failed");
      expect(body).toMatchObject({ errors: [{ pointer: "/body/url" }] });
    },
  );

  test("takes only JSON", async () => {
    const { post } = await setup();
    await problemOf(await post({ url: URL_ }, "text/plain"), 415, "unsupported-media-type");
  });

  test("needs a session", async () => {
    const { app } = await setup();
    const res = await app.request("/api/v1/imports/url", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: ORIGIN },
      body: JSON.stringify({ url: URL_ }),
    });
    await problemOf(res, 401, "unauthorized");
  });

  test("a stalled import reports only the matching job's queue state", async () => {
    const { database, imported } = await setup();
    // Leave an unrelated job in the queue and put this import into retry backoff before the worker starts.
    await database.migrator.query(`
      select graphile_worker.add_job('convert.l2');
      create function postpone_import() returns trigger language plpgsql as $$
      begin
        new.run_at := now() + interval '1 day';
        new.attempts := 1;
        new.last_error := 'private error text';
        return new;
      end $$;
      create trigger postpone_import before insert on graphile_worker._private_jobs
        for each row execute function postpone_import()
    `);

    await expect(imported(URL_)).rejects.toMatchObject({
      message:
        'Still queued after runDueJobs. Matching jobs [{"attempts":1,"due":false,"locked":false,"hasError":true}]',
    });
  });

  test("is in the OpenAPI document", async () => {
    const { app } = await setup();
    const paths = openApiDocument(app).paths ?? {};
    expect(paths["/api/v1/imports/url"]?.post?.operationId).toBe("createUrlImport");
  });
});

const PUBLIC = () => Promise.resolve(["93.184.216.34"]);

/** A fetcher over a fake network: `respond` answers each request, and `requests` records them. */
function fake(respond: (url: string) => Response, lookup: (host: string) => Promise<string[]> = PUBLIC) {
  const requests: { url: string; init: RequestInit | undefined }[] = [];
  const fetchPage = createPageFetcher({
    lookup,
    fetch: (url, init) => {
      requests.push({ url, init });
      return Promise.resolve(respond(url));
    },
  });
  return { fetchPage, requests };
}

const ok = () => new Response("<html></html>");
const redirect = (location: string) => new Response(null, { status: 302, headers: { Location: location } });

describe("the page fetcher", () => {
  test("returns the page, naming the app and following no redirect by itself", async () => {
    const { fetchPage, requests } = fake(ok);
    expect(await fetchPage(URL_)).toBe("<html></html>");
    expect(new Headers(requests[0]?.init?.headers).get("user-agent")).toContain("HonestOnions");
    expect(requests[0]?.init?.redirect).toBe("manual");
    expect(requests[0]?.init?.signal).toBeInstanceOf(AbortSignal);
  });

  test.each([
    "127.0.0.1",
    "10.1.2.3",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "224.0.0.1",
    "::1",
    "::",
    "fe80::1",
    "fd00::1",
    "ff02::1",
    "::ffff:127.0.0.1",
    "::ffff:a9fe:a9fe",
  ])("refuses a host that resolves to %s", async (address) => {
    const { fetchPage, requests } = fake(ok, () => Promise.resolve(["93.184.216.34", address]));
    await expect(fetchPage(URL_)).rejects.toThrow(new PageError("the address isn't a public web page"));
    expect(requests).toEqual([]);
  });

  test.each([
    "http://127.0.0.1/",
    "http://2130706433/",
    "http://[::1]/",
    "http://[::ffff:10.0.0.1]/",
    "http://169.254.169.254/latest/meta-data/",
  ])("refuses the literal address in %s", async (url) => {
    const { fetchPage, requests } = fake(ok, (host) => Promise.resolve([host]));
    await expect(fetchPage(url)).rejects.toThrow("the address isn't a public web page");
    expect(requests).toEqual([]);
  });

  test.each(["93.184.216.34", "172.32.0.1", "2606:2800:220:1:248:1893:25c8:1946"])(
    "allows the public address %s",
    async (address) => {
      const { fetchPage } = fake(ok, () => Promise.resolve([address]));
      expect(await fetchPage(URL_)).toBe("<html></html>");
    },
  );

  test("follows a redirect, checking where it goes", async () => {
    const moved = fake((url) => (url === URL_ ? redirect("/new") : new Response("moved")));
    expect(await moved.fetchPage(URL_)).toBe("moved");
    expect(moved.requests.map((r) => r.url)).toEqual([URL_, "https://recipes.example.com/new"]);

    const inward = fake(
      () => redirect("http://internal.example.com/"),
      (host) => Promise.resolve([host === "internal.example.com" ? "10.0.0.1" : "93.184.216.34"]),
    );
    await expect(inward.fetchPage(URL_)).rejects.toThrow("the address isn't a public web page");
    expect(inward.requests).toHaveLength(1);
  });

  test("gives up on a redirect loop", async () => {
    const { fetchPage, requests } = fake(() => redirect(URL_));
    await expect(fetchPage(URL_)).rejects.toThrow("the page couldn't be fetched");
    expect(requests.length).toBeLessThanOrEqual(6);
  });

  test.each([
    ["an error status", () => new Response("no", { status: 404 })],
    [
      "a failed request",
      () => {
        throw new TypeError("connect refused");
      },
    ],
  ])("reports %s as a page that couldn't be fetched", async (_name, respond) => {
    const { fetchPage } = fake(respond);
    await expect(fetchPage(URL_)).rejects.toThrow(new PageError("the page couldn't be fetched"));
  });

  test("stops at 5 MB", async () => {
    const { fetchPage } = fake(() => new Response("x".repeat(5 * 1_048_576 + 1)));
    await expect(fetchPage(URL_)).rejects.toThrow(new PageError("the page is larger than 5 MB"));
  });
});
