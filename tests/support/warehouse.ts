import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";

import { derivePassword, DERIVED_LOGIN } from "#lib/analyst/derived-login";
import { planDeploySetup } from "#scripts/setup-on-deploy/plan";
import { buildSetupSql } from "#scripts/setup-sql/build";

/**
 * Starts an isolated Postgres with the deploy script's grants and two small tables.
 *
 * @returns Local settings for the analyst's pg pool and a teardown function.
 * @remarks PGlite shares one backend across sockets. Run queries serially. This tests
 * SET LOCAL ROLE and grants, not login authentication or timeout enforcement.
 */
export const startWarehouse = async () => {
  const db = await PGlite.create();
  const server = new PGLiteSocketServer({
    db,
    host: "127.0.0.1",
    maxConnections: 4,
    port: 0,
  });
  const stop = async () => {
    await server.stop();
    await db.close();
  };
  try {
    await server.start();
    const env = {
      ANALYST_APPROVAL_COST: "5",
      ANALYST_DATABASE_URL: "",
      ANALYST_DEFAULT_ROLE: "analyst_readonly",
      ANALYST_MAX_ROWS: "25",
      ANALYST_ROLE_MAP: JSON.stringify({
        U0BLOCKED: "",
        U0FINANCE: "analyst_finance",
      }),
      ANALYST_SCHEMAS: "analytics,finance",
      ANALYST_SEED_DEMO_DATA: "false",
      ANALYST_SHARED_SCHEMAS: "analytics",
      ANALYST_STATEMENT_TIMEOUT_MS: "20000",
      ANALYST_TIMEZONE: "UTC",
      DATABASE_URL: `postgres://owner:owner-password-1234@${server.getServerConn()}/postgres`,
    };
    const plan = planDeploySetup(env);
    if (plan.action !== "setup") {
      throw new Error(plan.reason);
    }
    await db.exec(`
      CREATE SCHEMA analytics;
      CREATE TABLE analytics.plans (id int PRIMARY KEY);
      INSERT INTO analytics.plans VALUES (1), (2);
      ANALYZE analytics.plans;
      CREATE SCHEMA finance;
      CREATE TABLE finance.payroll (salary_cents bigint NOT NULL);
      INSERT INTO finance.payroll VALUES (12500000);
      ANALYZE finance.payroll;
    `);
    await db.exec(
      buildSetupSql({
        ...plan,
        login: DERIVED_LOGIN,
        password: derivePassword(plan.ownerUrl),
        setPassword: true,
      })
    );
    await db.exec(`
      GRANT USAGE ON SCHEMA finance TO analyst_finance;
      GRANT SELECT ON finance.payroll TO analyst_finance;
      -- PGlite starts as a superuser. Use the deployed login for all pg connections.
      SET SESSION AUTHORIZATION ${DERIVED_LOGIN};
    `);
    return { env, stop };
  } catch (error) {
    await stop();
    throw error;
  }
};
