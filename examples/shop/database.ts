import type { Server } from "node:net";
import {
  createFakePostgres,
  type FakeResult,
} from "../../test/fakes/postgres.ts";

const IDS = Array.from({ length: 12 }, (_, index) => index + 1);

/** Answers the statements of the shop from memory. */
function answer(sql: string, params: (string | null)[]): FakeResult {
  if (/^SELECT id, customer_id, total FROM orders/.test(sql)) {
    const rows = IDS.map((id) => [String(id), String(id), String(id * 10)]);
    return { fields: ["id", "customer_id", "total"], rows };
  }
  if (/^SELECT name FROM customers WHERE id = \$1/.test(sql)) {
    return {
      fields: ["name"],
      rows: params[0] ? [[`Customer ${params[0]}`]] : [],
    };
  }
  if (/^SELECT o\.id/.test(sql)) {
    const rows = IDS.map((id) => [
      String(id),
      String(id * 10),
      `Customer ${id}`,
    ]);
    return { fields: ["id", "total", "customer"], rows };
  }
  if (/^SELECT id, name FROM customers/.test(sql)) {
    return {
      fields: ["id", "name"],
      rows: IDS.map((id) => [String(id), `Customer ${id}`]),
    };
  }
  if (/^SELECT total FROM orders/.test(sql))
    return { fields: ["total"], rows: [["15"]] };
  if (/^UPDATE/.test(sql)) return { tag: "UPDATE 1" };
  if (/^INSERT/.test(sql)) return { tag: "INSERT 0 12" };
  return {};
}

export function createShopDatabase(delay: number): Server {
  return createFakePostgres({
    handler: (sql, params) => ({ ...answer(sql, params), delay }),
  });
}
