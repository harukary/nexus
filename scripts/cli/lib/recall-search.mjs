import path from "node:path";

const segmenter = new Intl.Segmenter("ja", { granularity: "word" });

export function searchTerms(text) {
  return [...segmenter.segment(String(text).normalize("NFKC").toLowerCase())]
    .filter(part => part.isWordLike).map(part => part.segment);
}

export function normalizeSearchText(text) {
  return searchTerms(text).join(" ");
}

export function literalSearchQuery(text) {
  const terms = searchTerms(text);
  if (!terms.length) throw new Error("query must contain searchable words");
  return terms.map(term => `"${term.replaceAll('"', '""')}"`).join(" AND ");
}

export function addRecallFilters(flags, where, params) {
  for (const [flag, operator] of [["since", ">="], ["until", "<="]]) {
    if (!flags[flag]) continue;
    const time = Date.parse(String(flags[flag]));
    if (!Number.isFinite(time)) throw new Error(`Invalid --${flag} date`);
    where.push(`julianday(c.timestamp) ${operator} julianday(?)`);
    params.push(new Date(time).toISOString());
  }
  for (const [flag, column, operator] of [
    ["role", "c.role", "="], ["provider", "s.provider", "="],
    ["source-kind", "s.source_kind", "="]
  ]) {
    if (flags[flag]) { where.push(`${column} ${operator} ?`); params.push(String(flags[flag])); }
  }
  if (flags.project) {
    where.push("(EXISTS (SELECT 1 FROM chunk_links l WHERE l.chunk_id = c.chunk_id AND l.link_kind = 'file' AND (l.target = ? OR substr(l.target, 1, length(?)) = ?)) OR EXISTS (SELECT 1 FROM annotations a WHERE a.chunk_id = c.chunk_id AND a.project = ?))");
    const root = path.resolve(String(flags.project)).replace(/\/$/, "");
    params.push(root, `${root}/`, `${root}/`, root);
  }
  for (const field of ["state", "kind"]) {
    if (flags[field]) {
      const allowed = field === "state" ? ["current", "superseded"] : ["decision", "constraint", "evidence", "note"];
      if (!allowed.includes(flags[field])) throw new Error(`Invalid --${field}`);
      where.push(`EXISTS (SELECT 1 FROM annotations a WHERE a.chunk_id = c.chunk_id AND a.${field} = ?)`);
      params.push(String(flags[field]));
    }
  }
}
