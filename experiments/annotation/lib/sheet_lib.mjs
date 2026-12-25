// Shared helper for building blinded RQ2 annotation rows from one or more sources.

export function buildRq2BlindedRows(sources) {
  const rows = [];
  const unblind = {};
  const stats = { total: 0, by_source: {} };
  let i = 0;
  for (const src of sources) {
    const name = src.source;
    for (const row of src.rows) {
      const caseId = `rq2_${String(++i).padStart(3, '0')}`;
      rows.push({
        case_id: caseId,
        route: row.route,
        gap_file: row.gap_file,
        spec: row.spec,
      });
      unblind[caseId] = {
        arm: row.arm,
        source: name,
      };
      stats.by_source[name] = (stats.by_source[name] || 0) + 1;
    }
  }
  stats.total = rows.length;
  return { rows, unblind, stats };
}
