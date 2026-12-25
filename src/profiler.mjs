import { introspectSchema, quoteIdent } from "./db.mjs";

const SQL_KEYWORDS = new Set([
  "SELECT", "FROM", "WHERE", "JOIN", "INNER", "LEFT", "RIGHT", "OUTER", "CROSS",
  "ON", "AND", "OR", "NOT", "IN", "IS", "NULL", "ORDER", "BY", "GROUP", "HAVING",
  "LIMIT", "OFFSET", "AS", "ASC", "DESC", "DISTINCT", "CASE", "WHEN", "THEN",
  "ELSE", "END", "BETWEEN", "LIKE", "GLOB", "EXISTS", "UNION", "ALL", "VALUES",
  "SET", "INTO", "UPDATE", "DELETE", "WITH", "RECURSIVE",
]);

function stripCommentsAndStrings(sql) {
  return sql
    .replace(/--[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/'(?:''|[^'])*'/g, " '' ");
}

function unquote(ident) {
  if (!ident) return "";
  return ident.replace(/^["`\[]|["`\]]$/g, "");
}

function extractTableAliases(cleanSql) {
  const aliasToTable = new Map();
  const re = new RegExp(
    '\\b(?:FROM|JOIN)\\s+(["`\\[]?[A-Za-z_][A-Za-z0-9_]*["`\\]]?)(?:\\s+(?:AS\\s+)?(["`\\[]?[A-Za-z_][A-Za-z0-9_]*["`\\]]?))?',
    "gi"
  );
  let match;
  while ((match = re.exec(cleanSql)) !== null) {
    const table = unquote(match[1]);
    const maybeAlias = match[2] ? unquote(match[2]) : null;
    aliasToTable.set(table.toLowerCase(), table);
    if (maybeAlias && !SQL_KEYWORDS.has(maybeAlias.toUpperCase())) {
      aliasToTable.set(maybeAlias.toLowerCase(), table);
    }
  }
  return aliasToTable;
}

function extractCandidateColumns(sql, targetTable, tableColumns, aliasToTable) {
  const clean = stripCommentsAndStrings(sql);
  const validCols = new Set(tableColumns.map((c) => c.name.toLowerCase()));
  const colActualName = new Map(tableColumns.map((c) => [c.name.toLowerCase(), c.name]));

  const aliasesForTarget = new Set([targetTable.toLowerCase()]);
  for (const [alias, tbl] of aliasToTable.entries()) {
    if (tbl.toLowerCase() === targetTable.toLowerCase()) {
      aliasesForTarget.add(alias);
    }
  }

  const equality = new Set();
  const range = new Set();
  const sort = new Set();

  const recordCol = (rawPrefix, rawCol, bucket) => {
    const colLower = unquote(rawCol).toLowerCase();
    if (!validCols.has(colLower)) return;
    if (rawPrefix) {
      const prefLower = unquote(rawPrefix).toLowerCase();
      if (!aliasesForTarget.has(prefLower)) return;
    }
    bucket.add(colActualName.get(colLower));
  };

  const whereMatch = clean.match(/\bWHERE\b([\s\S]*?)(?:\bGROUP\s+BY\b|\bORDER\s+BY\b|\bLIMIT\b|\bHAVING\b|;|$)/i);
  const onMatches = [...clean.matchAll(/\bON\b([\s\S]*?)(?:\bJOIN\b|\bLEFT\b|\bRIGHT\b|\bINNER\b|\bCROSS\b|\bWHERE\b|\bGROUP\s+BY\b|\bORDER\s+BY\b|\bLIMIT\b|;|$)/gi)];
  const filterClauses = [
    ...(whereMatch ? [whereMatch[1]] : []),
    ...onMatches.map((m) => m[1]),
  ].join(" AND ");

  const identPart = '["`\\[]?[A-Za-z_][A-Za-z0-9_]*["`\\]]?';
  const eqRe = new RegExp(`(?:(${identPart})\\.)?(${identPart})\\s*(?:=|\\bIN\\b|\\bIS\\b)`, "gi");
  for (const m of filterClauses.matchAll(eqRe)) {
    recordCol(m[1], m[2], equality);
  }
  const rhsEqRe = new RegExp(`=\\s*(?:(${identPart})\\.)?(${identPart})`, "gi");
  for (const m of filterClauses.matchAll(rhsEqRe)) {
    recordCol(m[1], m[2], equality);
  }

  const rangeRe = new RegExp(
    `(?:(${identPart})\\.)?(${identPart})\\s*(?:>=|<=|<>|!=|>|<|\\bBETWEEN\\b|\\bLIKE\\b)`,
    "gi"
  );
  for (const m of filterClauses.matchAll(rangeRe)) {
    recordCol(m[1], m[2], range);
  }

  const orderMatch = clean.match(/\b(?:ORDER|GROUP)\s+BY\b([\s\S]*?)(?:\bLIMIT\b|\bHAVING\b|;|$)/i);
  if (orderMatch) {
    const colRe = new RegExp(`^(?:(${identPart})\\.)?(${identPart})`);
    for (const part of orderMatch[1].split(",")) {
      const m = part.trim().match(colRe);
      if (m) recordCol(m[1], m[2], sort);
    }
  }

  const ordered = [];
  for (const set of [equality, range, sort]) {
    for (const col of set) {
      if (!ordered.includes(col)) ordered.push(col);
    }
  }
  return { ordered, equality: [...equality], range: [...range], sort: [...sort] };
}

function indexAlreadyCovers(tableSchema, candidateCols) {
  if (candidateCols.length === 0) return true;
  if (
    candidateCols.length === 1 &&
    tableSchema.primaryKey.length === 1 &&
    tableSchema.primaryKey[0].toLowerCase() === candidateCols[0].toLowerCase()
  ) {
    return true;
  }
  for (const idx of tableSchema.indexes) {
    const idxCols = idx.columns.map((c) => c.name.toLowerCase());
    if (idxCols.length >= candidateCols.length) {
      const matchesPrefix = candidateCols.every((c, i) => idxCols[i] === c.toLowerCase());
      if (matchesPrefix) return true;
    }
  }
  return false;
}

/**
 * Run EXPLAIN QUERY PLAN on a SQL statement, detect full-table SCANs and temp B-tree sorts,
 * and emit concrete CREATE INDEX recommendations.
 *
 * @param {any} db
 * @param {string} sql
 * @param {{ minRowsForHighSeverity?: number, schema?: ReturnType<typeof introspectSchema> }} [options]
 */
export function adviseQuery(db, sql, options = {}) {
  const { minRowsForHighSeverity = 50, schema = introspectSchema(db) } = options;
  const trimmed = sql.trim().replace(/;+\s*$/, "");
  if (!trimmed) {
    return { sql: trimmed, plan: [], findings: [], recommendations: [] };
  }

  const plan = db.all(`EXPLAIN QUERY PLAN ${trimmed}`);
  const tableMap = new Map(schema.tables.map((t) => [t.name.toLowerCase(), t]));
  const aliasToTable = extractTableAliases(stripCommentsAndStrings(trimmed));

  const findings = [];
  const recommendations = [];
  const seenIndexSql = new Set();

  const scanRe = new RegExp('^SCAN\\s+(?:TABLE\\s+)?(["`\\[]?[A-Za-z_][A-Za-z0-9_]*["`\\]]?)', "i");

  for (const step of plan) {
    const detail = String(step.detail ?? "");
    const isUsingIndex = /\bUSING\s+(?:COVERING\s+)?INDEX\b/i.test(detail);
    const scanMatch = detail.match(scanRe);

    if (scanMatch && !isUsingIndex) {
      const rawName = unquote(scanMatch[1]);
      const resolvedTableName = aliasToTable.get(rawName.toLowerCase()) ?? rawName;
      const tableSchema = tableMap.get(resolvedTableName.toLowerCase());
      if (tableSchema) {
        const candidates = extractCandidateColumns(
          trimmed,
          tableSchema.name,
          tableSchema.columns,
          aliasToTable
        );
        const severity = tableSchema.rowCount >= minRowsForHighSeverity ? "high" : "medium";
        findings.push({
          type: "FULL_TABLE_SCAN",
          severity,
          table: tableSchema.name,
          rowCount: tableSchema.rowCount,
          detail,
          candidateColumns: candidates.ordered,
        });

        if (candidates.ordered.length > 0 && !indexAlreadyCovers(tableSchema, candidates.ordered)) {
          const idxName = `idx_${tableSchema.name}_${candidates.ordered.join("_")}`.slice(0, 63);
          const colList = candidates.ordered.map(quoteIdent).join(", ");
          const createSql = `CREATE INDEX IF NOT EXISTS ${quoteIdent(idxName)} ON ${quoteIdent(tableSchema.name)} (${colList});`;
          if (!seenIndexSql.has(createSql)) {
            seenIndexSql.add(createSql);
            recommendations.push({
              table: tableSchema.name,
              columns: candidates.ordered,
              indexName: idxName,
              sql: createSql,
              reason: `Eliminates full-table SCAN on "${tableSchema.name}" (${tableSchema.rowCount} rows) for ${[
                candidates.equality.length ? `equality (${candidates.equality.join(", ")})` : null,
                candidates.range.length ? `range (${candidates.range.join(", ")})` : null,
                candidates.sort.length ? `sort (${candidates.sort.join(", ")})` : null,
              ]
                .filter(Boolean)
                .join(" + ")}.`,
            });
          }
        }
      }
    }

    if (/\bUSE\s+TEMP\s+B-TREE\s+FOR\s+(?:ORDER|GROUP)\s+BY\b/i.test(detail)) {
      findings.push({
        type: "TEMP_BTREE_SORT",
        severity: "info",
        table: null,
        rowCount: null,
        detail,
        candidateColumns: [],
      });
    }
  }

  return {
    sql: trimmed,
    plan,
    findings,
    recommendations,
  };
}

/**
 * Split a multi-statement SQL workload file into individual statements.
 * @param {string} sqlText
 * @returns {string[]}
 */
export function splitSqlStatements(sqlText) {
  const statements = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < sqlText.length; i++) {
    const ch = sqlText[i];
    const next = sqlText[i + 1];

    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === "-" && next === "-") {
        inLineComment = true;
        i++;
        continue;
      }
      if (ch === "/" && next === "*") {
        inBlockComment = true;
        i++;
        continue;
      }
    }
    if (ch === "'" && !inDouble) {
      if (inSingle && next === "'") {
        current += "''";
        i++;
        continue;
      }
      inSingle = !inSingle;
      current += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      current += ch;
      continue;
    }
    if (ch === ";" && !inSingle && !inDouble) {
      const trimmed = current.trim();
      if (trimmed) statements.push(trimmed);
      current = "";
      continue;
    }
    current += ch;
  }
  const tail = current.trim();
  if (tail) statements.push(tail);
  return statements;
}

/**
 * Profile all query statements in a SQL workload string and return deduplicated recommendations.
 * @param {any} db
 * @param {string} sqlText
 * @param {{ minRowsForHighSeverity?: number }} [options]
 */
export function adviseWorkload(db, sqlText, options = {}) {
  const schema = introspectSchema(db);
  const statements = splitSqlStatements(sqlText).filter((s) =>
    /^(?:SELECT|WITH|UPDATE|DELETE)\b/i.test(s)
  );
  const queries = statements.map((sql) => adviseQuery(db, sql, { ...options, schema }));
  const uniqueRecs = new Map();
  for (const q of queries) {
    for (const rec of q.recommendations) {
      if (!uniqueRecs.has(rec.sql)) uniqueRecs.set(rec.sql, rec);
    }
  }
  return {
    queryCount: queries.length,
    queries,
    recommendations: [...uniqueRecs.values()],
  };
}
