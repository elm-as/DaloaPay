/** Base en mémoire : juste ce qu'il faut du client Supabase pour les tests. */
let sequence = 0;

class Query {
  constructor(db, table) {
    Object.assign(this, { db, table, filters: [], mode: 'select', payload: null, one: false, max: null });
  }
  select() { return this; }
  order() { return this; }
  limit(n) { this.max = n; return this; }
  insert(payload) { this.mode = 'insert'; this.payload = payload; return this; }
  update(payload) { this.mode = 'update'; this.payload = payload; return this; }
  eq(c, v) { this.filters.push((r) => r[c] === v); return this; }
  neq(c, v) { this.filters.push((r) => r[c] !== v); return this; }
  is(c, v) { this.filters.push((r) => (r[c] ?? null) === v); return this; }
  in(c, list) { this.filters.push((r) => list.includes(r[c])); return this; }
  lte(c, v) { this.filters.push((r) => r[c] <= v); return this; }
  not(c, op, v) {
    if (op !== 'in') throw new Error(`not(${op}) non géré par la fausse base`);
    const list = v.replace(/[()]/g, '').split(',');
    this.filters.push((r) => !list.includes(r[c]));
    return this;
  }
  maybeSingle() { this.one = true; return this; }
  single() { this.one = true; return this; }
  then(resolve, reject) { return Promise.resolve().then(() => this.run()).then(resolve, reject); }

  run() {
    const failure = this.db.failures.find((f) => f.table === this.table && f.mode === this.mode && (!f.when || f.when(this.payload)));
    if (failure) return { data: null, error: { message: failure.message || 'panne simulée' } };
    const rows = (this.db.tables[this.table] ||= []);
    let result;
    if (this.mode === 'insert') {
      result = [].concat(this.payload).map((r) => ({ id: `${this.table}-${++sequence}`, ...r }));
      rows.push(...result);
    } else {
      result = rows.filter((r) => this.filters.every((f) => f(r)));
      if (this.mode === 'update') result.forEach((r) => Object.assign(r, this.payload));
    }
    if (this.max != null) result = result.slice(0, this.max);
    const data = structuredClone(result);
    return { data: this.one ? data[0] || null : data, error: null };
  }
}

function createFakeSupabase(tables = {}, { users = {} } = {}) {
  const db = { tables: structuredClone(tables), failures: [], rpcCalls: [] };
  return {
    db,
    from: (table) => new Query(db, table),
    rpc: async (name, args) => { db.rpcCalls.push({ name, args }); return { data: name === 'is_ip_banned' ? false : { success: true }, error: null }; },
    auth: { getUser: async (token) => (users[token] ? { data: { user: users[token] }, error: null } : { data: {}, error: { message: 'invalide' } }) },
  };
}

module.exports = { createFakeSupabase };
