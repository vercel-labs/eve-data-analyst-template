import { randomUUID } from "node:crypto";

import { Client } from "eve/client";
import type { SessionStreamEvent } from "eve/client";
import { APPROVE_OPTION_ID, DENY_OPTION_ID } from "eve/events";
import type { Delivery } from "eve/sessions";
import { beforeAll, describe, expect, it } from "vitest";

import { startWarehouse } from "../support/warehouse";
import { startEveServer } from "./support/eve-server";

const token = randomUUID();
let baseUrl: string;
beforeAll(async () => {
  const warehouse = await startWarehouse();
  try {
    const server = await startEveServer({ ...warehouse.env, E2E_TOKEN: token });
    ({ baseUrl } = server);
    return async () => {
      await server.stop();
      await warehouse.stop();
    };
  } catch (error) {
    await warehouse.stop();
    throw error;
  }
}, 120_000);

const asUser = (userId: string) => ({ headers: { "x-test-user": userId } });
const start = (message: string, userId = "U0ASKER") =>
  new Client({
    auth: { bearer: token },
    baseUrl,
    ...asUser(userId),
  }).sessions.create({ message });
const observe = async (delivery: Delivery) => {
  const events: SessionStreamEvent[] = [];
  for await (const event of delivery.stream()) {
    events.push(event);
  }
  const result = await delivery.result();
  const matching = (...types: SessionStreamEvent["type"][]) =>
    events.filter((event) => types.includes(event.type));
  return { matching, result };
};

describe("run_sql approval", { timeout: 30_000 }, () => {
  it.each([
    ["forbidden", "U0ASKER", /Queries can't call set_config/u],
    ["payroll", "U0ASKER", /permission denied for schema finance/u],
    ["cheap", "U0BLOCKED", /warehouse access has been turned off/u],
  ] as const)(
    "denies %s for %s without running or recording a role",
    async (message, userId, error) => {
      const { session, delivery } = await start(message, userId);
      const denied = await observe(delivery);
      expect(denied.result.status).toBe("completed");
      expect(denied.matching("call.started")).toStrictEqual([]);
      expect(denied.matching("call.settled")).toMatchObject([
        {
          data: {
            error: { message: expect.stringMatching(error) },
            outcome: "rejected",
          },
        },
      ]);
      const allowed = await observe(
        await session.send("payroll", asUser("U0FINANCE"))
      );
      expect(allowed.result.status).toBe("completed");
      expect(allowed.result.reply).toContain("12500000");
    }
  );

  it.each([APPROVE_OPTION_ID, DENY_OPTION_ID])(
    "only the asker can %s an expensive query",
    async (optionId) => {
      const { session, delivery } = await start("expensive");
      const paused = await observe(delivery);
      expect(paused.result.status).toBe("awaiting-input");
      expect(paused.result.interactions).toMatchObject([
        {
          call: { name: "run_sql" },
          request: { kind: "approval" },
          status: "open",
        },
      ]);
      expect(paused.matching("call.started", "call.settled")).toStrictEqual([]);
      const [{ interactionId, turnId }] = paused.result.interactions;
      const answer = [{ interactionId, optionId }];
      const refused = await observe(
        await session.respond(answer, asUser("U0PEER"))
      );
      expect(refused.result.status).toBe("awaiting-input");
      expect(refused.matching("response.settled")).toMatchObject([
        {
          data: {
            outcome: "refused",
            reason:
              "Only the person who asked this question can run or cancel this query.",
          },
        },
      ]);
      expect(
        refused.matching("call.started", "call.settled", "interaction.settled")
      ).toStrictEqual([]);
      const resumed = await observe(await session.respond(answer));
      expect(resumed.result.status).toBe("completed");
      expect(resumed.matching("interaction.settled")).toMatchObject([
        {
          data: {
            interactionId,
            outcome: optionId === APPROVE_OPTION_ID ? "accepted" : "declined",
            response: { optionId },
          },
        },
      ]);
      const calls = resumed.matching("call.settled");
      if (optionId === APPROVE_OPTION_ID) {
        expect(calls).toMatchObject([
          {
            data: {
              outcome: "completed",
              output: { rows: [["analyst_readonly", 1000]] },
            },
            scope: { turnId },
          },
        ]);
      } else {
        expect(resumed.matching("call.started")).toStrictEqual([]);
        expect(calls).toMatchObject([
          {
            data: {
              error: { code: "TOOL_EXECUTION_DENIED" },
              outcome: "rejected",
            },
            scope: { turnId },
          },
        ]);
      }
    }
  );
});

describe("thread role guard", { timeout: 30_000 }, () => {
  it("runs cheap queries without approval for a peer after cancelling a denied caller", async () => {
    const { session, delivery } = await start("cheap");
    const first = await observe(delivery);
    expect(first.result.status).toBe("completed");
    expect(first.matching("interaction.opened")).toStrictEqual([]);
    expect(first.matching("model.requested").length).toBeGreaterThan(0);
    expect(first.matching("call.settled")).toMatchObject([
      {
        data: {
          outcome: "completed",
          output: { rows: [["analyst_readonly", 2]] },
        },
      },
    ]);
    const blocked = await observe(
      await session.send("cheap", asUser("U0BLOCKED"))
    );
    expect(blocked.result.status).toBe("cancelled");
    expect(blocked.matching("model.requested", "call.requested")).toStrictEqual(
      []
    );
    const peer = await observe(await session.send("cheap", asUser("U0PEER")));
    expect(peer.result.status).toBe("completed");
    expect(peer.matching("call.settled")).toMatchObject([
      {
        data: {
          outcome: "completed",
          output: { rows: [["analyst_readonly", 2]] },
        },
      },
    ]);
  });

  it.each(["payroll", "schema"])(
    "blocks other roles before model access after %s",
    async (message) => {
      const { session, delivery } = await start(message, "U0FINANCE");
      const first = await observe(delivery);
      expect(first.result.status).toBe("completed");
      expect(first.matching("call.settled")).toMatchObject([
        { data: { outcome: "completed" } },
      ]);
      expect(first.result.reply).toContain(
        message === "payroll" ? "12500000" : "finance.payroll"
      );
      const blocked = await observe(
        await session.send("cheap", asUser("U0ASKER"))
      );
      expect(blocked.result.status).toBe("cancelled");
      expect(
        blocked.matching("model.requested", "call.requested")
      ).toStrictEqual([]);
    }
  );
});
