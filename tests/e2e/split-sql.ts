/** Splits a SQL script on `;` outside single-quoted literals (`''` escapes toggle twice). */
export const splitSqlStatements = (script: string): string[] => {
  const statements: string[] = [];
  let current = "";
  let inQuote = false;
  for (const character of script) {
    if (character === "'") inQuote = !inQuote;
    if (character === ";" && !inQuote) {
      statements.push(current);
      current = "";
    } else {
      current += character;
    }
  }
  statements.push(current);
  return statements.map((statement) => statement.trim()).filter((statement) => statement.length > 0);
};
