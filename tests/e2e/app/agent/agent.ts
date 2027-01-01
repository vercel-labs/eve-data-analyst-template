import { defineAgent } from "eve";
import { mockModel } from "eve/evals";

const queries = {
  cheap: "SELECT current_user::text, count(*)::int FROM plans",
  expensive:
    "SELECT current_user::text, count(*)::int FROM generate_series(1, 1000)",
  forbidden: "SELECT set_config('role', 'analyst_finance', true)",
  payroll: "SELECT salary_cents FROM finance.payroll",
};

// One tool call per turn. Only the model and inbound identity are scripted.
export default defineAgent({
  build: { externalDependencies: ["pg"] },
  model: mockModel(({ lastUserMessage, messages, toolResults }) => {
    const lastUser = messages.findLastIndex(({ role }) => role === "user");
    if (messages.slice(lastUser + 1).some(({ role }) => role === "assistant")) {
      return JSON.stringify(toolResults.at(-1));
    }
    if (lastUserMessage === "schema") {
      return { toolCalls: [{ input: {}, name: "describe_schema" }] };
    }
    const sql = Object.entries(queries).find(
      ([name]) => name === lastUserMessage
    )?.[1];
    return sql
      ? {
          toolCalls: [
            { input: { purpose: lastUserMessage, sql }, name: "run_sql" },
          ],
        }
      : "Hello";
  }),
});
