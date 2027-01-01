import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  closePool,
  describeTables,
  explainQuery,
  listTables,
  postgres,
  runReadOnlySql,
  withReadOnly,
} from "#lib/analyst/postgres";

import { startWarehouse } from "../support/warehouse";

const BASE = "analyst_readonly";
const FINANCE = "analyst_finance";
const payroll = "SELECT salary_cents FROM finance.payroll";

let warehouse: Awaited<ReturnType<typeof startWarehouse>>;
beforeAll(async () => {
  warehouse = await startWarehouse();
  return async () => {
    await closePool();
    await warehouse.stop();
  };
}, 30_000);
beforeEach(() => {
  for (const [name, value] of Object.entries(warehouse.env)) {
    vi.stubEnv(name, value);
  }
});

const settings = `SELECT current_user::text, current_setting('transaction_read_only'),
  current_setting('search_path'), current_setting('TimeZone'), current_setting('statement_timeout')`;

const pooledSettings = async () => {
  const client = await postgres.connect();
  try {
    const { rows } = await client.query({ rowMode: "array", text: settings });
    return rows;
  } finally {
    client.release(false);
  }
};

describe("read-only transactions over pg", () => {
  it("applies local settings and rolls them back after success and failure", async () => {
    const before = await pooledSettings();
    expect(before[0]).toMatchObject({ 0: "eve_analyst" });
    const { rows } = await runReadOnlySql(settings, FINANCE);
    expect(rows).toStrictEqual([
      [FINANCE, "on", "analytics, finance", "UTC", "20s"],
    ]);
    await expect(pooledSettings()).resolves.toStrictEqual(before);
    await expect(
      runReadOnlySql("SELECT * FROM no_such_table", FINANCE)
    ).rejects.toThrow(/does not exist/u);
    await expect(pooledSettings()).resolves.toStrictEqual(before);
  });

  it("limits both the plan and the rows sent to the model", async () => {
    const sql = "SELECT * FROM generate_series(1, 100)";
    await expect(explainQuery(sql, BASE)).resolves.toMatchObject({
      planRows: 26,
    });
    await expect(runReadOnlySql(sql, BASE)).resolves.toMatchObject({
      rowCount: 25,
      truncatedReason: "row-limit",
    });
  });

  it("enforces read-only even without the model SQL wrapper", async () => {
    await expect(
      withReadOnly(BASE, (client) =>
        client.query({ text: "DELETE FROM plans" })
      )
    ).rejects.toThrow(/read-only transaction/u);
  });

  it.each([
    ["INSERT INTO plans VALUES (3)", /syntax error/u],
    ["UPDATE plans SET id = 3", /syntax error/u],
    ["DELETE FROM plans", /syntax error/u],
    ["DROP TABLE plans", /syntax error/u],
    ["SET ROLE analyst_finance", /syntax error/u],
    [
      "WITH gone AS (DELETE FROM plans RETURNING *) SELECT * FROM gone",
      /data-modifying statement must be at the top level/u,
    ],
    // Valid after wrapping, so the extended protocol must reject the batch.
    [
      "SELECT 1) AS a; DELETE FROM plans; SELECT * FROM (SELECT 1",
      /cannot insert multiple commands into a prepared statement/u,
    ],
  ] as const)(
    "rejects %s and leaves the next query usable",
    async (sql, error) => {
      await expect(runReadOnlySql(sql, BASE)).rejects.toThrow(error);
      await expect(
        runReadOnlySql("SELECT id FROM plans ORDER BY id", BASE)
      ).resolves.toMatchObject({ rows: [[1], [2]] });
    }
  );

  it.each([
    ["set_config", "SELECT set_config('role', 'analyst_finance', true)"],
    ["query_to_xml", "SELECT query_to_xml('SELECT 1', true, false, '')"],
    ["pg_sleep", "SELECT pg_sleep(0)"],
    ["pg_advisory_lock", "SELECT pg_advisory_lock(1)"],
  ])("blocks %s at planning and execution", async (name, sql) => {
    await expect(explainQuery(sql, BASE)).resolves.toMatchObject({
      forbidden: name,
    });
    await expect(runReadOnlySql(sql, BASE)).rejects.toThrow(
      `Queries can't call ${name}().`
    );
  });
});

describe("role isolation", () => {
  it.each([BASE, FINANCE])(
    "grants %s read but not write privileges",
    async (role) => {
      const { rows } = await runReadOnlySql(
        `SELECT
           has_table_privilege('plans', 'SELECT'),
           has_table_privilege('plans', 'INSERT, UPDATE, DELETE, TRUNCATE'),
           has_schema_privilege('analytics', 'CREATE')`,
        role
      );
      expect(rows).toStrictEqual([[true, false, false]]);
    }
  );

  it("keeps finance data out of both planning and execution by the next caller", async () => {
    await expect(runReadOnlySql(payroll, FINANCE)).resolves.toMatchObject({
      rows: [["12500000"]],
      tables: ["finance.payroll"],
    });
    await expect(explainQuery(payroll, BASE)).rejects.toThrow(
      /permission denied for schema finance/u
    );
    await expect(runReadOnlySql(payroll, BASE)).rejects.toThrow(
      /permission denied for schema finance/u
    );
    await expect(
      runReadOnlySql("SELECT current_user::text FROM plans LIMIT 1", BASE)
    ).resolves.toMatchObject({ rows: [[BASE]] });
  });

  it("filters both schema listing and named descriptions by grants", async () => {
    await expect(listTables(FINANCE)).resolves.toMatchObject({
      tables: [{ name: "analytics.plans" }, { name: "finance.payroll" }],
    });
    await expect(listTables(BASE)).resolves.toMatchObject({
      tables: [{ name: "analytics.plans" }],
    });
    await expect(
      describeTables(FINANCE, ["finance.payroll"])
    ).resolves.toMatchObject([{ name: "finance.payroll" }]);
    await expect(
      describeTables(BASE, ["finance.payroll"])
    ).resolves.toStrictEqual([]);
  });
});
