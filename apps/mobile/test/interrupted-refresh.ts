import { FakeServer, fixture } from "../src/fakes.ts";
import { Library } from "../src/library.ts";
import { openDevice } from "./sqlite-driver.ts";

// This child process exits mid-refresh, without closing the connection.
const file = process.argv[2];
if (!file) throw new Error("Missing test database");
const { device } = openDevice(file);
const home = { account: "alex", household: "home" };
const server = new FakeServer();
const recipes = fixture("Home");
server.publish(home, recipes.initial);
if (!(await new Library(device, home, server.fetch).refresh())) throw new Error("Initial refresh failed");

server.publish(home, recipes.updated);
server.batchSize = 1;
let calls = 0;
await new Library(device, home, (scope, request) => {
  if (++calls === 2) process.exit(0);
  return server.fetch(scope, request);
}).refresh();
throw new Error("Expected a second page");
