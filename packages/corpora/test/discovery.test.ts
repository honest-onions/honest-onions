import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { simulateDiscovery, type HostPolicy } from "../src/index.ts";
import { parseRobots } from "../src/robots.ts";

// Refuse even loading a transport or the live fetcher in this simulation.
const offline = vi.hoisted(() => () => {
  throw new Error("Discovery must stay offline");
});
vi.mock("node:dns", offline);
vi.mock("node:dns/promises", offline);
vi.mock("node:http", offline);
vi.mock("node:https", offline);
vi.mock("node:net", offline);
vi.mock("node:timers", offline);
vi.mock("node:timers/promises", offline);
vi.mock("../src/polite.ts", offline);

const unexpected = vi.fn(offline);
beforeEach(() => {
  for (const name of ["fetch", "setTimeout", "setInterval", "setImmediate", "queueMicrotask"]) {
    vi.stubGlobal(name, unexpected);
  }
});
afterEach(() => {
  vi.unstubAllGlobals();
  expect(unexpected).not.toHaveBeenCalled();
});

const budget = { limit: 1, windowMs: 10 };
const hosts = new Map<string, HostPolicy>([
  ["a.example", { optedOut: false, budget }],
  ["b.example", { optedOut: false, budget }],
  ["out.example", { optedOut: true }],
  ["unknown.example", { budget }],
  ["uncapped.example", { optedOut: false }],
]);
const eligible = { status: "eligible", reason: "allowed-within-budget" };

describe("offline discovery eligibility", () => {
  it("honors explicit refusals before missing policy and spends nothing on a blocked path", () => {
    const robots = parseRobots("User-agent: *\nDisallow: /blocked", "HonestOnions");
    const candidates = [
      { url: "https://out.example/page", atMs: 0, robotsAllowed: true },
      { url: "https://out.example/other", atMs: 0 },
      { url: "https://a.example/blocked", atMs: 1, robotsAllowed: robots.allows("/blocked") },
      { url: "https://a.example/open", atMs: 1, robotsAllowed: robots.allows("/open") },
    ];
    expect(simulateDiscovery(candidates, hosts)).toEqual([
      { status: "skip", reason: "opt-out" },
      { status: "skip", reason: "opt-out" },
      { status: "skip", reason: "robots-blocked" },
      eligible,
    ]);
  });

  it("honors a host refusal over stale permission regardless of hostname spelling or policy order", () => {
    const entries: [string, HostPolicy][] = [...hosts, ["A.Example.", { optedOut: true }]];
    const candidates = [
      { url: "https://a.example/old", atMs: 0, robotsAllowed: true },
      { url: "http://A.example.:8080/new", atMs: 0 },
      { url: "https://b.example./open", atMs: 0, robotsAllowed: true },
      { url: "https://b.example/open", atMs: 0, robotsAllowed: true },
    ];
    for (const policies of [new Map(entries), new Map(entries.toReversed())]) {
      expect(simulateDiscovery(candidates, policies)).toEqual([
        { status: "skip", reason: "opt-out" },
        { status: "skip", reason: "opt-out" },
        { status: "postpone", reason: "unknown-opt-out" },
        eligible,
      ]);
    }
  });

  it("keeps independent host windows, including at the exact reset time", () => {
    const candidates = [
      { url: "https://A.example/first", atMs: 5, robotsAllowed: true },
      { url: "http://a.example:8080/other", atMs: 6, robotsAllowed: true },
      { url: "https://b.example/first", atMs: 6, robotsAllowed: true },
      { url: "https://a.example/other", atMs: 14, robotsAllowed: true },
      { url: "https://a.example/other", atMs: 15, robotsAllowed: true },
      { url: "https://b.example/other", atMs: 15, robotsAllowed: true },
    ];
    const exhausted = { status: "postpone", reason: "budget-exhausted", retryAtMs: 15 };
    const expected = [eligible, exhausted, eligible, exhausted, eligible, { ...exhausted, retryAtMs: 16 }];
    expect(simulateDiscovery(candidates, hosts)).toEqual(expected);
    expect(simulateDiscovery(candidates, hosts)).toEqual(expected);
  });

  it("spends exactly the supplied number of slots for simultaneous candidates", () => {
    const policies = new Map([["a.example", { optedOut: false, budget: { limit: 2, windowMs: 30 } }]]);
    const candidates = ["/one", "/two", "/three"].map((path) => ({
      url: `https://a.example${path}`,
      atMs: 7,
      robotsAllowed: true,
    }));
    expect(simulateDiscovery(candidates, policies)).toEqual([
      eligible,
      eligible,
      { status: "postpone", reason: "budget-exhausted", retryAtMs: 37 },
    ]);
  });

  it("postpones missing answers without inventing a retry time or spending a slot", () => {
    const candidates = [
      { url: "https://absent.example/", atMs: 0 },
      { url: "https://unknown.example/", atMs: 0, robotsAllowed: true },
      { url: "https://uncapped.example/", atMs: 0, robotsAllowed: true },
      { url: "https://a.example/", atMs: 0 },
      { url: "https://a.example/", atMs: 0, robotsAllowed: true },
    ];
    const decisions = simulateDiscovery(candidates, hosts);
    expect(decisions).toEqual([
      { status: "postpone", reason: "unknown-opt-out" },
      { status: "postpone", reason: "unknown-opt-out" },
      { status: "postpone", reason: "unknown-budget" },
      { status: "postpone", reason: "unknown-robots" },
      eligible,
    ]);
    expect(simulateDiscovery(candidates, hosts)).toEqual(decisions);
  });

  it.each(["bad url", "ftp://a.example/"])("skips non-web candidate %s", (url) => {
    expect(simulateDiscovery([{ url, atMs: 0 }], hosts)).toEqual([{ status: "skip", reason: "invalid-url" }]);
  });

  it.each([
    "https://user@a.example/page",
    "https://:synthetic@a.example/page",
    "https://@a.example/page",
    "https:a.example/page",
    "https:///a.example/page",
    "https://a.exa\nmple/page",
    "https://a.example\\page",
  ])("skips %j before spending a slot on the host", (url) => {
    const candidate = { url, atMs: 0, robotsAllowed: true };
    const page = { ...candidate, url: "HTTPS://a.example:8443/@author?q=lime%20tart" };
    expect(simulateDiscovery([candidate, page], hosts)).toEqual([{ status: "skip", reason: "invalid-url" }, eligible]);
  });

  it("rejects a backwards fake clock and malformed budgets", () => {
    const page = { url: "https://a.example/", atMs: 1, robotsAllowed: true };
    expect(() => simulateDiscovery([page, { ...page, atMs: 0 }], hosts)).toThrow(RangeError);
    const invalid = new Map([["a.example", { optedOut: false, budget: { limit: 1, windowMs: 0 } }]]);
    expect(() => simulateDiscovery([page], invalid)).toThrow(RangeError);
  });
});
