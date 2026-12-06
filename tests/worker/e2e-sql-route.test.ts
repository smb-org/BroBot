import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { workerFetch } from "../../src/worker/worker-app";

const database = (env as unknown as { DB: D1Database }).DB;
const tableName = `e2e_sql_route_test_${crypto.randomUUID().replaceAll("-", "")}`;
const executionContext = {
  waitUntil: () => undefined,
  passThroughOnException: () => undefined,
} as unknown as ExecutionContext;

const requestE2ESql = async (options: {
  configuredToken?: string;
  headerToken?: string | undefined;
  body?: unknown;
}): Promise<Response> => {
  const headers = new Headers({ "Content-Type": "application/json" });
  if (options.headerToken !== undefined) headers.set("X-E2E-SQL-Token", options.headerToken);
  const request = new Request("http://worker.test/api/__e2e/sql", {
    method: "POST",
    headers,
    body: JSON.stringify(options.body ?? { statements: ["SELECT 1"] }),
  });
  const requestEnv = Object.assign(
    Object.create(env) as Env & { E2E_SQL_TOKEN?: string },
    { E2E_SQL_TOKEN: options.configuredToken },
  );
  return await workerFetch(request, requestEnv, executionContext);
};

describe("E2E SQL route", () => {
  beforeAll(async () => {
    await database.exec(`CREATE TABLE ${tableName} (id TEXT PRIMARY KEY, value TEXT NOT NULL)`);
  });

  afterAll(async () => {
    await database.exec(`DROP TABLE IF EXISTS ${tableName}`);
  });

  it("returns the standard unknown API response when the binding is absent", async () => {
    const response = await requestE2ESql({ headerToken: "test-token" });

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "unknown_api_route" });
  });

  it("returns the standard unknown API response for missing or incorrect tokens", async () => {
    for (const headerToken of [undefined, "wrong-token"]) {
      const response = await requestE2ESql({ configuredToken: "test-token", headerToken });

      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "unknown_api_route" });
    }
  });

  it("rejects bodies without a non-empty statement list", async () => {
    for (const body of [{}, { sql: "SELECT 1" }, { statements: [] }, { statements: [""] }, { statements: [1] }]) {
      const response = await requestE2ESql({ configuredToken: "test-token", headerToken: "test-token", body });

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "invalid_e2e_sql" });
    }
  });

  it("runs the statements in order as one batch with the configured token", async () => {
    const id = crypto.randomUUID();
    const statements = [
      `INSERT INTO ${tableName} (id, value) VALUES ('${id}', 'before')`,
      `UPDATE ${tableName} SET value = 'after' WHERE id = '${id}'`,
    ];

    const response = await requestE2ESql({
      configuredToken: "test-token",
      headerToken: "test-token",
      body: { statements },
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, count: 2 });
    const row = await database.prepare(`SELECT value FROM ${tableName} WHERE id = ?`).bind(id).first<{ value: string }>();
    expect(row?.value).toBe("after");
  });
});
