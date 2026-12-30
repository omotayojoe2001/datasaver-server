const { neon } = require('@neondatabase/serverless');

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  throw new Error('DATABASE_URL environment variable is required for Neon Postgres');
}

function normalizeRow(row) {
  if (!row || typeof row !== 'object') return row;
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    out[k] = v instanceof Date ? v.toISOString() : v;
  }
  return out;
}

const sqlClient = neon(connectionString, { fullResults: true });
const pool = {
  query: async (text, params = []) => {
    const res = await sqlClient.query(text, params);
    if (res && Array.isArray(res.rows)) res.rows = res.rows.map(normalizeRow);
    return res;
  },
};

function quoteIdent(name) {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) {
    throw new Error(`Invalid identifier: ${name}`);
  }
  return `"${name}"`;
}

function parseSelect(columns) {
  if (!columns || columns.trim() === '*') {
    return { colsSql: '*', joins: [] };
  }
  // Support basic embedded relations like "*, tasks(title, reward), users(phone, name)"
  const joins = [];
  const baseCols = [];
  let depth = 0;
  let current = '';
  for (const ch of columns) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) {
      baseCols.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) baseCols.push(current.trim());

  const cleanCols = [];
  for (const item of baseCols) {
    const relMatch = item.match(/^([a-zA-Z_][a-zA-Z0-9_]*)\(([^)]+)\)$/);
    if (relMatch) {
      joins.push({
        table: relMatch[1],
        fields: relMatch[2].split(',').map((f) => f.trim()).filter(Boolean),
      });
    } else if (item === '*') {
      cleanCols.push('*');
    } else {
      cleanCols.push(quoteIdent(item));
    }
  }
  return { colsSql: cleanCols.length ? cleanCols.join(', ') : '*', joins };
}

class QueryBuilder {
  constructor(table) {
    this.table = table;
    this.op = 'select';
    this.selectCols = '*';
    this.selectOpts = {};
    this.filters = [];
    this.orders = [];
    this.limitVal = null;
    this.offsetVal = null;
    this.singleRow = false;
    this.payload = null;
    this.upsertOpts = {};
    this.returningCols = null;
  }

  select(columns = '*', opts = {}) {
    if (this.op === 'insert' || this.op === 'update' || this.op === 'upsert') {
      this.returningCols = columns;
    } else {
      this.op = 'select';
      this.selectCols = columns;
      this.selectOpts = opts || {};
    }
    return this;
  }

  insert(rows) {
    this.op = 'insert';
    this.payload = Array.isArray(rows) ? rows : [rows];
    return this;
  }

  update(values) {
    this.op = 'update';
    this.payload = values;
    return this;
  }

  upsert(rows, opts = {}) {
    this.op = 'upsert';
    this.payload = Array.isArray(rows) ? rows : [rows];
    this.upsertOpts = opts || {};
    return this;
  }

  delete() {
    this.op = 'delete';
    return this;
  }

  eq(col, val) { this.filters.push({ type: 'cmp', op: '=', col, val }); return this; }
  neq(col, val) { this.filters.push({ type: 'cmp', op: '<>', col, val }); return this; }
  gt(col, val) { this.filters.push({ type: 'cmp', op: '>', col, val }); return this; }
  gte(col, val) { this.filters.push({ type: 'cmp', op: '>=', col, val }); return this; }
  lt(col, val) { this.filters.push({ type: 'cmp', op: '<', col, val }); return this; }
  lte(col, val) { this.filters.push({ type: 'cmp', op: '<=', col, val }); return this; }
  ilike(col, val) { this.filters.push({ type: 'cmp', op: 'ILIKE', col, val }); return this; }
  is(col, val) { this.filters.push({ type: 'is', col, val }); return this; }
  in(col, vals) { this.filters.push({ type: 'in', col, val: vals || [] }); return this; }
  or(expr) { this.filters.push({ type: 'or', expr }); return this; }

  order(col, opts = {}) {
    this.orders.push({ col, ascending: opts.ascending !== false });
    return this;
  }

  limit(n) { this.limitVal = n; return this; }
  range(from, to) {
    this.offsetVal = from;
    this.limitVal = to - from + 1;
    return this;
  }
  single() { this.singleRow = true; this.allowEmpty = false; return this; }
  maybeSingle() { this.singleRow = true; this.allowEmpty = true; return this; }

  buildWhere(params) {
    if (!this.filters.length) return '';
    const clauses = [];
    for (const f of this.filters) {
      if (f.type === 'cmp') {
        params.push(f.val);
        clauses.push(`${quoteIdent(f.col)} ${f.op} $${params.length}`);
      } else if (f.type === 'is') {
        clauses.push(f.val === null ? `${quoteIdent(f.col)} IS NULL` : `${quoteIdent(f.col)} IS NOT NULL`);
      } else if (f.type === 'in') {
        if (!f.val.length) {
          clauses.push('FALSE');
        } else {
          params.push(f.val);
          clauses.push(`${quoteIdent(f.col)} = ANY($${params.length})`);
        }
      } else if (f.type === 'or') {
        const parts = f.expr.split(',').map((p) => p.trim()).filter(Boolean);
        const orClauses = [];
        for (const part of parts) {
          const m = part.match(/^([a-zA-Z_][a-zA-Z0-9_]*)\.(eq|is|ilike)\.(.+)$/);
          if (m) {
            const [, c, op, v] = m;
            if (op === 'is' && v === 'null') {
              orClauses.push(`${quoteIdent(c)} IS NULL`);
            } else if (op === 'ilike') {
              params.push(v);
              orClauses.push(`${quoteIdent(c)} ILIKE $${params.length}`);
            } else {
              params.push(v);
              orClauses.push(`${quoteIdent(c)} = $${params.length}`);
            }
          }
        }
        if (orClauses.length) clauses.push(`(${orClauses.join(' OR ')})`);
      }
    }
    return clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  }

  async execute() {
    const tbl = quoteIdent(this.table);
    const params = [];

    try {
      if (this.op === 'select') {
        if (this.selectOpts.head && this.selectOpts.count === 'exact') {
          const whereSql = this.buildWhere(params);
          const r = await pool.query(`SELECT COUNT(*)::int AS cnt FROM ${tbl} ${whereSql}`, params);
          return { data: null, count: r.rows[0]?.cnt || 0, error: null };
        }
        const { colsSql, joins } = parseSelect(this.selectCols);
        const whereSql = this.buildWhere(params);
        const orderSql = this.orders.length
          ? 'ORDER BY ' + this.orders.map((o) => `${quoteIdent(o.col)} ${o.ascending ? 'ASC' : 'DESC'}`).join(', ')
          : '';
        const limitSql = this.limitVal != null ? `LIMIT ${parseInt(this.limitVal, 10)}` : '';
        const offsetSql = this.offsetVal != null ? `OFFSET ${parseInt(this.offsetVal, 10)}` : '';
        const sql = `SELECT ${colsSql} FROM ${tbl} ${whereSql} ${orderSql} ${limitSql} ${offsetSql}`;
        const res = await pool.query(sql, params);
        let rows = res.rows;

        // Hydrate simple foreign-key joins if requested
        if (joins.length && rows.length) {
          for (const j of joins) {
            const fkCol = j.table === 'users' ? 'user_id' : j.table === 'tasks' ? 'task_id' : `${j.table.replace(/s$/, '')}_id`;
            const ids = [...new Set(rows.map((r) => r[fkCol]).filter(Boolean))];
            const map = new Map();
            if (ids.length) {
              const jCols = j.fields.map(quoteIdent).join(', ');
              const jr = await pool.query(`SELECT id, ${jCols} FROM ${quoteIdent(j.table)} WHERE id = ANY($1)`, [ids]);
              for (const row of jr.rows) map.set(String(row.id), row);
            }
            rows = rows.map((r) => ({ ...r, [j.table]: r[fkCol] ? map.get(String(r[fkCol])) || null : null }));
          }
        }

        if (this.singleRow) {
          if (!rows.length) {
            if (this.allowEmpty) return { data: null, error: null };
            return { data: null, error: { message: 'No rows found', code: 'PGRST116' } };
          }
          return { data: rows[0], error: null };
        }
        return { data: rows, count: this.selectOpts.count === 'exact' ? rows.length : undefined, error: null };
      }

      if (this.op === 'insert' || this.op === 'upsert') {
        const rows = this.payload;
        if (!rows.length) return { data: [], error: null };
        const keys = Object.keys(rows[0]);
        const colsSql = keys.map(quoteIdent).join(', ');
        const valueTuples = [];
        for (const row of rows) {
          const placeholders = keys.map((k) => {
            params.push(row[k] === undefined ? null : row[k]);
            return `$${params.length}`;
          });
          valueTuples.push(`(${placeholders.join(', ')})`);
        }
        let conflictSql = '';
        if (this.op === 'upsert') {
          const conflictCol = quoteIdent(this.upsertOpts.onConflict || 'id');
          const updateCols = keys.filter((k) => k !== (this.upsertOpts.onConflict || 'id'));
          conflictSql = updateCols.length
            ? `ON CONFLICT (${conflictCol}) DO UPDATE SET ${updateCols.map((k) => `${quoteIdent(k)} = EXCLUDED.${quoteIdent(k)}`).join(', ')}`
            : `ON CONFLICT (${conflictCol}) DO NOTHING`;
        }
        const retSql = this.returningCols ? `RETURNING ${parseSelect(this.returningCols).colsSql}` : 'RETURNING *';
        const sql = `INSERT INTO ${tbl} (${colsSql}) VALUES ${valueTuples.join(', ')} ${conflictSql} ${retSql}`;
        const res = await pool.query(sql, params);
        if (this.singleRow) return { data: res.rows[0] || null, error: null };
        return { data: res.rows, error: null };
      }

      if (this.op === 'update') {
        const entries = Object.entries(this.payload || {}).filter(([, v]) => v !== undefined);
        if (!entries.length) return { data: [], error: null };
        const setSql = entries.map(([k, v]) => {
          params.push(v);
          return `${quoteIdent(k)} = $${params.length}`;
        }).join(', ');
        const whereSql = this.buildWhere(params);
        const retSql = this.returningCols ? `RETURNING ${parseSelect(this.returningCols).colsSql}` : 'RETURNING *';
        const sql = `UPDATE ${tbl} SET ${setSql} ${whereSql} ${retSql}`;
        const res = await pool.query(sql, params);
        if (this.singleRow) return { data: res.rows[0] || null, error: null };
        return { data: res.rows, error: null };
      }

      if (this.op === 'delete') {
        const whereSql = this.buildWhere(params);
        const sql = `DELETE FROM ${tbl} ${whereSql} RETURNING *`;
        const res = await pool.query(sql, params);
        return { data: res.rows, error: null };
      }
    } catch (err) {
      return { data: null, error: { message: err.message, code: err.code } };
    }
    return { data: null, error: { message: 'Unsupported operation' } };
  }

  then(resolve, reject) {
    return this.execute().then(resolve, reject);
  }
}

const db = {
  pool,
  query: (sql, params) => pool.query(sql, params),
  from: (table) => new QueryBuilder(table),
  storage: {
    from: () => ({
      upload: async () => ({ data: null, error: { message: 'Use data URI fallback' } }),
      getPublicUrl: (path) => ({ data: { publicUrl: path } }),
    }),
  },
};

module.exports = db;
