export function normalizeSession(rows: Record<string, any>[]) {
  const date = '2000-01-01T00:00:00.000Z';
  const cwd = rows[0].cwd;
  const ids = new Map(rows.map((row, index) => [row.id, index ? index.toString(16).padStart(8, '0') : 'sample-session']));
  return rows.map(entry => {
    const row = JSON.parse(JSON.stringify(entry).replaceAll(cwd, '/workspace/example'));
    row.id = ids.get(entry.id);
    if (row.parentId !== undefined && row.parentId !== null) row.parentId = ids.get(entry.parentId);
    row.timestamp = date;
    if (row.message) row.message.timestamp = Date.parse(date);
    return row;
  });
}
