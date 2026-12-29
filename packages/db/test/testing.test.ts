import { once } from "node:events";
import { createServer } from "node:net";
import EmbeddedPostgres from "embedded-postgres";
import { Client } from "pg";
import { afterEach, expect, test, vi } from "vitest";
import { startTestServer } from "../src/testing.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

test("a competing listener taking the chosen port gets no admin connections and Postgres starts elsewhere", async () => {
  const connections = vi.fn();
  const listener = createServer((socket) => {
    connections();
    socket.destroy();
  });
  const intercept = vi.spyOn(EmbeddedPostgres.prototype, "start").mockImplementationOnce(async function (
    this: EmbeddedPostgres,
  ) {
    listener.listen(this.getPgClient().port, "127.0.0.1");
    await once(listener, "listening");
    intercept.mockRestore();
    await this.start();
  });

  try {
    const server = await startTestServer();
    try {
      expect(listener.listening).toBe(true);
      const { app } = await server.freshDatabase();
      expect((await app.query("select 1 as n")).rows).toEqual([{ n: 1 }]);
    } finally {
      await server.stop();
    }
    expect(connections).not.toHaveBeenCalled();
  } finally {
    listener.close();
  }
});

test("an early Postgres exit reports the startup error without retrying, draining or stopping a dead child", async () => {
  // A missing data directory makes the real child exit before it starts listening.
  vi.spyOn(EmbeddedPostgres.prototype, "initialise").mockResolvedValueOnce(undefined);
  const attempts = vi.spyOn(EmbeddedPostgres.prototype, "start");
  const connect = vi.spyOn(Client.prototype, "connect");
  const stop = vi.spyOn(EmbeddedPostgres.prototype, "stop");
  await expect(startTestServer()).rejects.toThrow(/could not access directory/);
  expect(attempts).toHaveBeenCalledTimes(1);
  expect(connect).not.toHaveBeenCalled();
  expect(stop).not.toHaveBeenCalled();
});
