// Minimal in-memory stand-in for an aio-lib-db collection: enough of
// insertOne/findOne/updateOne/find to exercise the history store.
export function fakeCollection({ failWith } = {}) {
  const docs = new Map();
  const calls = [];
  const fail = (op) => { if (failWith?.[op]) throw failWith[op]; };
  const matches = (doc, filter) => Object.entries(filter).every(([k, v]) => {
    if (v && typeof v === 'object' && '$lt' in v) return doc[k] < v.$lt;
    return doc[k] === v;
  });
  return {
    docs,
    calls,
    async createIndex(spec, options) { calls.push(['createIndex', spec, options]); fail('createIndex'); },
    async insertOne(doc) {
      calls.push(['insertOne', doc]); fail('insertOne');
      if (docs.has(doc._id)) { const e = new Error('E11000 duplicate key error'); e.name = 'DbError'; throw e; }
      docs.set(doc._id, structuredClone(doc));
    },
    async findOne(filter) { calls.push(['findOne', filter]); fail('findOne'); return [...docs.values()].find((d) => matches(d, filter)) ?? null; },
    async updateOne(filter, update) {
      calls.push(['updateOne', filter, update]); fail('updateOne');
      const doc = [...docs.values()].find((d) => matches(d, filter));
      if (!doc) return { matchedCount: 0 };
      Object.assign(doc, update.$set ?? {});
      for (const [k, n] of Object.entries(update.$inc ?? {})) doc[k] = (doc[k] ?? 0) + n;
      for (const k of Object.keys(update.$unset ?? {})) delete doc[k];
      return { matchedCount: 1 };
    },
    find(filter) {
      calls.push(['find', filter]);
      let rows = [...docs.values()].filter((d) => matches(d, filter));
      const cursor = {
        sort(spec) { const [[k, dir]] = Object.entries(spec); rows.sort((a, b) => (a[k] < b[k] ? -dir : a[k] > b[k] ? dir : 0)); return cursor; },
        limit(n) { rows = rows.slice(0, n); return cursor; },
        async toArray() { fail('find'); return rows.map((r) => structuredClone(r)); },
      };
      return cursor;
    },
  };
}
