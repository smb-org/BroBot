import { describe, expect, it } from "vitest";

import { splitSqlStatements } from "../e2e/split-sql";

describe("splitSqlStatements", () => {
  it("splits on semicolons and drops empty pieces", () => {
    expect(splitSqlStatements("DELETE FROM a;\n INSERT INTO a\nVALUES (1);\n;")).toEqual([
      "DELETE FROM a",
      "INSERT INTO a\nVALUES (1)",
    ]);
  });

  it("keeps a string literal containing a semicolon whole", () => {
    expect(splitSqlStatements("INSERT INTO a VALUES ('x;y', 'it''s; ok'); SELECT 1")).toEqual([
      "INSERT INTO a VALUES ('x;y', 'it''s; ok')",
      "SELECT 1",
    ]);
  });
});
