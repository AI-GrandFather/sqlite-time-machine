import { introspectSchema } from "./db.mjs";

function escapeXml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

const THEMES = {
  dark: {
    bg: "#0f172a",
    cardBg: "#1e293b",
    cardBorder: "#334155",
    headerBg: "#0f172a",
    headerText: "#f8fafc",
    rowDivider: "#273449",
    colText: "#e2e8f0",
    typeText: "#94a3b8",
    badgeRowsBg: "#334155",
    badgeRowsText: "#cbd5e1",
    pkBg: "#f59e0b",
    pkText: "#0f172a",
    fkBg: "#38bdf8",
    fkText: "#0f172a",
    titleText: "#f1f5f9",
    subText: "#94a3b8",
    edges: ["#38bdf8", "#a78bfa", "#34d399", "#fbbf24", "#f472b6", "#fb7185"],
  },
  light: {
    bg: "#f8fafc",
    cardBg: "#ffffff",
    cardBorder: "#cbd5e1",
    headerBg: "#1e293b",
    headerText: "#ffffff",
    rowDivider: "#e2e8f0",
    colText: "#0f172a",
    typeText: "#64748b",
    badgeRowsBg: "#334155",
    badgeRowsText: "#e2e8f0",
    pkBg: "#f59e0b",
    pkText: "#ffffff",
    fkBg: "#0284c7",
    fkText: "#ffffff",
    titleText: "#0f172a",
    subText: "#475569",
    edges: ["#0284c7", "#7c3aed", "#059669", "#d97706", "#db2777", "#e11d48"],
  },
};

/**
 * Generate a self-contained SVG Entity-Relationship diagram from an open SQLite database.
 * @param {any} db
 * @param {{ theme?: "dark" | "light", title?: string, schema?: ReturnType<typeof introspectSchema> }} [options]
 * @returns {string}
 */
export function generateErSvg(db, options = {}) {
  const themeName = options.theme === "light" ? "light" : "dark";
  const palette = THEMES[themeName];
  const schema = options.schema ?? introspectSchema(db);
  const tables = schema.tables;

  const HEADER_H = 38;
  const ROW_H = 26;
  const CARD_W = 268;
  const GAP_X = 76;
  const GAP_Y = 56;
  const PAD_X = 40;
  const PAD_TOP = 76;
  const PAD_BOTTOM = 44;

  if (tables.length === 0) {
    return `<svg xmlns="http://www.w3.org/2000/svg" width="520" height="160" viewBox="0 0 520 160">
  <rect width="100%" height="100%" fill="${palette.bg}"/>
  <text x="260" y="84" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="14" fill="${palette.subText}">No user tables found in database</text>
</svg>`;
  }

  const colsCount = Math.min(3, Math.max(1, Math.ceil(Math.sqrt(tables.length))));
  const rowsCount = Math.ceil(tables.length / colsCount);

  const rowHeights = new Array(rowsCount).fill(0);
  const cardMeta = new Map();

  tables.forEach((t, idx) => {
    const r = Math.floor(idx / colsCount);
    const h = HEADER_H + Math.max(1, t.columns.length) * ROW_H + 8;
    if (h > rowHeights[r]) rowHeights[r] = h;
  });

  const rowTopY = [];
  let cursorY = PAD_TOP;
  for (let r = 0; r < rowsCount; r++) {
    rowTopY.push(cursorY);
    cursorY += rowHeights[r] + GAP_Y;
  }

  const totalW = PAD_X * 2 + colsCount * CARD_W + (colsCount - 1) * GAP_X;
  const totalH = Math.max(240, cursorY - GAP_Y + PAD_BOTTOM);

  tables.forEach((t, idx) => {
    const c = idx % colsCount;
    const r = Math.floor(idx / colsCount);
    const x = PAD_X + c * (CARD_W + GAP_X);
    const y = rowTopY[r];
    const h = HEADER_H + Math.max(1, t.columns.length) * ROW_H + 8;
    const colY = new Map();
    t.columns.forEach((col, ci) => {
      colY.set(col.name, y + HEADER_H + ci * ROW_H + ROW_H / 2 + 2);
    });
    cardMeta.set(t.name, { table: t, x, y, w: CARD_W, h, colY });
  });

  const edgeSvg = [];
  let edgeIdx = 0;
  for (const t of tables) {
    const srcCard = cardMeta.get(t.name);
    for (const fk of t.foreignKeys) {
      const dstCard = cardMeta.get(fk.table);
      if (!srcCard || !dstCard) continue;

      const srcY = srcCard.colY.get(fk.from) ?? srcCard.y + HEADER_H / 2;
      const dstCol = fk.to ?? dstCard.table.primaryKey[0];
      const dstY = dstCard.colY.get(dstCol) ?? dstCard.y + HEADER_H / 2;
      const color = palette.edges[edgeIdx % palette.edges.length];
      edgeIdx++;

      let pathD;
      let startX;
      let endX;
      if (srcCard.table.name === dstCard.table.name) {
        // Self-referencing FK
        startX = srcCard.x + srcCard.w;
        endX = dstCard.x + dstCard.w;
        const loopX = startX + 28 + (edgeIdx % 4) * 8;
        pathD = `M ${startX} ${srcY} L ${loopX} ${srcY} L ${loopX} ${dstY} L ${endX} ${dstY}`;
      } else if (srcCard.x + srcCard.w <= dstCard.x) {
        startX = srcCard.x + srcCard.w;
        endX = dstCard.x;
        const midX = Math.round((startX + endX) / 2 + ((edgeIdx % 5) - 2) * 6);
        pathD = `M ${startX} ${srcY} L ${midX} ${srcY} L ${midX} ${dstY} L ${endX} ${dstY}`;
      } else if (dstCard.x + dstCard.w <= srcCard.x) {
        startX = srcCard.x;
        endX = dstCard.x + dstCard.w;
        const midX = Math.round((startX + endX) / 2 + ((edgeIdx % 5) - 2) * 6);
        pathD = `M ${startX} ${srcY} L ${midX} ${srcY} L ${midX} ${dstY} L ${endX} ${dstY}`;
      } else {
        // Same column (vertically stacked): route along right gutter
        startX = srcCard.x + srcCard.w;
        endX = dstCard.x + dstCard.w;
        const gutterX = startX + 24 + (edgeIdx % 5) * 8;
        pathD = `M ${startX} ${srcY} L ${gutterX} ${srcY} L ${gutterX} ${dstY} L ${endX} ${dstY}`;
      }

      edgeSvg.push(
        `  <g class="er-edge">` +
          `<path d="${pathD}" fill="none" stroke="${color}" stroke-width="2" stroke-opacity="0.85" stroke-linejoin="round"/>` +
          `<circle cx="${startX}" cy="${srcY}" r="3.5" fill="${color}"/>` +
          `<circle cx="${endX}" cy="${dstY}" r="4.5" fill="${palette.bg}" stroke="${color}" stroke-width="2"/>` +
          `<title>${escapeXml(t.name)}.${escapeXml(fk.from)} -&gt; ${escapeXml(fk.table)}.${escapeXml(dstCol ?? "")}</title>` +
          `</g>`
      );
    }
  }

  const cardSvg = [];
  for (const t of tables) {
    const m = cardMeta.get(t.name);
    const fkCols = new Set(t.foreignKeys.map((f) => f.from));
    const pkCols = new Set(t.primaryKey);

    const rowsXml = t.columns
      .map((col, ci) => {
        const ry = m.y + HEADER_H + ci * ROW_H;
        const textY = ry + 18;
        let badgeX = m.x + 12;
        const badges = [];
        if (pkCols.has(col.name)) {
          badges.push(
            `<rect x="${badgeX}" y="${ry + 6}" width="22" height="14" rx="3" fill="${palette.pkBg}"/>` +
              `<text x="${badgeX + 11}" y="${ry + 16}" text-anchor="middle" font-size="9" font-weight="700" fill="${palette.pkText}">PK</text>`
          );
          badgeX += 26;
        }
        if (fkCols.has(col.name)) {
          badges.push(
            `<rect x="${badgeX}" y="${ry + 6}" width="22" height="14" rx="3" fill="${palette.fkBg}"/>` +
              `<text x="${badgeX + 11}" y="${ry + 16}" text-anchor="middle" font-size="9" font-weight="700" fill="${palette.fkText}">FK</text>`
          );
          badgeX += 26;
        }
        const typeLabel = escapeXml((col.type || "ANY").slice(0, 14) + (col.notnull ? " *" : ""));
        const colLabel = escapeXml(col.name.length > 20 ? col.name.slice(0, 19) + "…" : col.name);
        return (
          `    <line x1="${m.x}" y1="${ry}" x2="${m.x + m.w}" y2="${ry}" stroke="${palette.rowDivider}" stroke-width="1"/>` +
          badges.join("") +
          `<text x="${badgeX}" y="${textY}" font-size="12" fill="${palette.colText}">${colLabel}</text>` +
          `<text x="${m.x + m.w - 10}" y="${textY}" text-anchor="end" font-size="11" fill="${palette.typeText}">${typeLabel}</text>`
        );
      })
      .join("\n");

    const rowBadge = `${t.rowCount} rows`;
    const badgeW = Math.max(46, rowBadge.length * 6.5 + 12);

    cardSvg.push(`  <g class="er-card">
    <rect x="${m.x}" y="${m.y}" width="${m.w}" height="${m.h}" rx="8" fill="${palette.cardBg}" stroke="${palette.cardBorder}" stroke-width="1.5"/>
    <path d="M ${m.x + 8} ${m.y} H ${m.x + m.w - 8} Q ${m.x + m.w} ${m.y} ${m.x + m.w} ${m.y + 8} V ${m.y + HEADER_H} H ${m.x} V ${m.y + 8} Q ${m.x} ${m.y} ${m.x + 8} ${m.y} Z" fill="${palette.headerBg}"/>
    <text x="${m.x + 12}" y="${m.y + 24}" font-size="13" font-weight="700" fill="${palette.headerText}">${escapeXml(t.name)}</text>
    <rect x="${m.x + m.w - badgeW - 10}" y="${m.y + 10}" width="${badgeW}" height="18" rx="9" fill="${palette.badgeRowsBg}"/>
    <text x="${m.x + m.w - badgeW / 2 - 10}" y="${m.y + 22}" text-anchor="middle" font-size="10" fill="${palette.badgeRowsText}">${escapeXml(rowBadge)}</text>
${rowsXml}
  </g>`);
  }

  const title = escapeXml(options.title ?? "SQLite ER Diagram");
  const subtitle = escapeXml(
    `${tables.length} tables · ${schema.totalRows} total rows · schema ${schema.fingerprint}`
  );

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${totalW}" height="${totalH}" viewBox="0 0 ${totalW} ${totalH}">
  <style>
    text { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; }
    .er-edge path { transition: stroke-width 0.15s ease; }
    .er-edge:hover path { stroke-width: 3.5; stroke-opacity: 1; }
  </style>
  <rect width="100%" height="100%" fill="${palette.bg}"/>
  <text x="${PAD_X}" y="34" font-size="18" font-weight="700" fill="${palette.titleText}">${title}</text>
  <text x="${PAD_X}" y="54" font-size="12" fill="${palette.subText}">${subtitle}</text>
${edgeSvg.join("\n")}
${cardSvg.join("\n")}
</svg>
`;
}
