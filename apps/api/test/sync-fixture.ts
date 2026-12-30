import type { TestDatabase } from "@honestonions/db/testing";
import { localReferenceId, FORMAT, Version, versionId } from "@honestonions/recipe-schema";
import { expect } from "vitest";
import { createApp } from "../src/app.ts";
import { createAuth, createInvite } from "../src/auth.ts";
import { createHousehold } from "../src/household.ts";

export { startTestServer, type TestServer } from "@honestonions/db/testing";

const ORIGIN = "http://localhost";

/** A Version, distinct by `message`, and its content id. */
export function version(
  message: string,
  parents: string[] = [],
  lock: Record<string, string> = {},
  implementation: Partial<Version["implementation"]> = {},
) {
  const body = Version.parse({
    format: FORMAT,
    implementation: {
      id: "t",
      params: {},
      produces: [{ port: "out", product: localReferenceId("p", "p") }],
      nodes: [{ id: "water", kind: "input", product: localReferenceId("p", "water"), qty: "1 g" }],
      outputs: { out: { from: "water" } },
      ...implementation,
    },
    parents,
    lock,
    meta: { message },
  });
  return { id: versionId(body), body };
}

/** A saved soup with a parent and a child Version reachable only through its Lock. */
export function soupHistory() {
  const child = version("child", [], {}, { id: "stock" });
  const one = version("one");
  const two = version(
    "two",
    [one.id],
    { use: child.id },
    {
      nodes: [
        {
          id: "use",
          kind: "use",
          product: localReferenceId("p", "p"),
          qty: "1 g",
          measured: "after",
          select: { implementation: "stock" },
        },
      ],
      outputs: { out: { from: "use" } },
    },
  );
  return { child, one, two };
}

/** Two signed-in owners with separate, empty libraries. */
export async function syncHouseholds(database: TestDatabase) {
  const openApp = () => {
    const auth = createAuth({ db: database.db, secret: "test-secret-that-is-at-least-32-characters", baseURL: ORIGIN });
    return createApp({ logger: { error: () => undefined }, auth, db: database.db });
  };
  const app = openApp();
  const signUp = async (name: string, household?: string) => {
    const id = household ?? (await createHousehold(database.db, name));
    const expiresAt = new Date(Date.now() + 3_600_000);
    const invite = await createInvite(database.db, { expiresAt, householdId: id, role: household ? "cook" : "owner" });
    const res = await app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: ORIGIN },
      body: JSON.stringify({ name, email: `${name}@example.com`, password: "correct horse battery", invite }),
    });
    expect(res.status).toBe(200);
    const session = res.headers
      .getSetCookie()
      .map((cookie) => cookie.split(";")[0])
      .join("; ");
    const { user } = (await res.json()) as { user: { id: string } };
    return { session, scope: { account: user.id, household: id } };
  };
  return { app, openApp, mine: await signUp("mine"), theirs: await signUp("theirs"), signUp };
}
