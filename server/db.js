const path = require('path');
const bcrypt = require('bcryptjs');
require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });

// Detect database mode from DATABASE_URL
const rawDatabaseUrl = (process.env.DATABASE_URL || '').trim().replace(/^["']|["']$/g, '');
const isPostgres = /^postgres(ql)?:\/\//i.test(rawDatabaseUrl);
const driver = isPostgres ? 'postgresql' : 'sqlite';

let pgPool = null;
let sqliteDb = null;
let initPromise = null;
let sqliteTxChain = Promise.resolve();

/**
 * Convert SQLite-style `?` placeholders into PostgreSQL `$1, $2, ...`
 * safely ignoring `?` inside single-quoted string literals.
 */
function toPgSql(sql) {
  let out = '';
  let paramIndex = 1;
  let inSingleQuote = false;

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "'") {
      out += ch;
      if (inSingleQuote && sql[i + 1] === "'") {
        // Escaped single quote ''
        out += sql[i + 1];
        i++;
      } else {
        inSingleQuote = !inSingleQuote;
      }
    } else if (ch === '?' && !inSingleQuote) {
      out += `$${paramIndex++}`;
    } else {
      out += ch;
    }
  }
  return out;
}

function sanitizeParams(params) {
  return params.map((p) => (p === undefined ? null : p));
}

function createPgPool(connectionString) {
  const { Pool, types } = require('pg');

  // Parse PostgreSQL BIGINT (OID 20, e.g. COUNT/SUM) as JS integer
  types.setTypeParser(20, (val) => (val === null ? null : parseInt(val, 10)));
  // Parse PostgreSQL NUMERIC/DECIMAL (OID 1700, e.g. price, total_amount) as JS float
  types.setTypeParser(1700, (val) => (val === null ? null : parseFloat(val)));

  let cleanUrl = connectionString;
  let useSsl = true;

  try {
    const parsed = new URL(connectionString);
    const host = (parsed.hostname || '').toLowerCase();
    const sslMode = (parsed.searchParams.get('sslmode') || '').toLowerCase();

    if (host === 'localhost' || host === '127.0.0.1' || sslMode === 'disable') {
      useSsl = false;
    }

    // Remove sslmode/uselibpqcompat so pg-connection-string doesn't override
    // our explicit ssl: { rejectUnauthorized: false } needed by Supabase/cloud poolers
    if (parsed.searchParams.has('sslmode')) {
      parsed.searchParams.delete('sslmode');
    }
    if (parsed.searchParams.has('uselibpqcompat')) {
      parsed.searchParams.delete('uselibpqcompat');
    }
    cleanUrl = parsed.toString();
    console.log(
      `[DB][PostgreSQL] Target: user="${decodeURIComponent(parsed.username)}" host="${parsed.hostname}" port="${parsed.port || 5432}" db="${parsed.pathname.replace(/^\//, '')}" ssl=${useSsl}`
    );
  } catch (_) {
    useSsl = !/localhost|127\.0\.0\.1|sslmode=disable/i.test(connectionString);
  }

  const pool = new Pool({
    connectionString: cleanUrl,
    ssl: useSsl ? { rejectUnauthorized: false } : false,
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 15000,
  });

  pool.on('error', (err) => {
    console.error('[DB][PostgreSQL] Unexpected idle client error:', err.message);
  });

  return pool;
}

function initConnection() {
  if (isPostgres) {
    pgPool = createPgPool(rawDatabaseUrl);
  } else {
    const Database = require('better-sqlite3');
    const dbPath = path.resolve(__dirname, 'database.sqlite');
    sqliteDb = new Database(dbPath);
    sqliteDb.pragma('journal_mode = WAL');
    sqliteDb.pragma('foreign_keys = ON');
  }
}

initConnection();

/**
 * Format a JS Date into a UTC query parameter matching the active DB's timestamp storage:
 * - PostgreSQL TIMESTAMPTZ: ISO 8601 UTC string
 * - SQLite CURRENT_TIMESTAMP: "YYYY-MM-DD HH:MM:SS" UTC string
 */
function formatTimestampParam(date) {
  const d = date instanceof Date ? date : new Date(date);
  if (isPostgres) {
    return d.toISOString();
  }
  return d.toISOString().slice(0, 19).replace('T', ' ');
}

/**
 * Execute a query returning a single row (or undefined)
 */
async function get(sql, params = []) {
  const cleanParams = sanitizeParams(params);
  if (isPostgres) {
    const res = await pgPool.query(toPgSql(sql), cleanParams);
    return res.rows[0];
  }
  return sqliteDb.prepare(sql).get(...cleanParams);
}

/**
 * Execute a query returning all matching rows
 */
async function all(sql, params = []) {
  const cleanParams = sanitizeParams(params);
  if (isPostgres) {
    const res = await pgPool.query(toPgSql(sql), cleanParams);
    return res.rows;
  }
  return sqliteDb.prepare(sql).all(...cleanParams);
}

/**
 * Execute a write query (INSERT / UPDATE / DELETE / DDL)
 */
async function run(sql, params = []) {
  const cleanParams = sanitizeParams(params);
  if (isPostgres) {
    const res = await pgPool.query(toPgSql(sql), cleanParams);
    return { changes: res.rowCount || 0 };
  }
  const info = sqliteDb.prepare(sql).run(...cleanParams);
  return { changes: info.changes || 0, lastInsertRowid: info.lastInsertRowid };
}

/**
 * Execute multiple operations atomically inside a DB transaction.
 * Callback receives a `tx` object with `{ get, all, run }`.
 */
async function transaction(fn) {
  if (isPostgres) {
    const client = await pgPool.connect();
    const tx = {
      async get(sql, params = []) {
        const res = await client.query(toPgSql(sql), sanitizeParams(params));
        return res.rows[0];
      },
      async all(sql, params = []) {
        const res = await client.query(toPgSql(sql), sanitizeParams(params));
        return res.rows;
      },
      async run(sql, params = []) {
        const res = await client.query(toPgSql(sql), sanitizeParams(params));
        return { changes: res.rowCount || 0 };
      },
    };

    try {
      await client.query('BEGIN');
      const result = await fn(tx);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch (_) {}
      throw err;
    } finally {
      client.release();
    }
  }

  // Serialize SQLite transactions so concurrent async handlers never interleave BEGIN/COMMIT
  const execSqliteTx = async () => {
    const tx = {
      async get(sql, params = []) {
        return sqliteDb.prepare(sql).get(...sanitizeParams(params));
      },
      async all(sql, params = []) {
        return sqliteDb.prepare(sql).all(...sanitizeParams(params));
      },
      async run(sql, params = []) {
        const info = sqliteDb.prepare(sql).run(...sanitizeParams(params));
        return { changes: info.changes || 0, lastInsertRowid: info.lastInsertRowid };
      },
    };

    sqliteDb.exec('BEGIN');
    try {
      const result = await fn(tx);
      sqliteDb.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        sqliteDb.exec('ROLLBACK');
      } catch (_) {}
      throw err;
    }
  };

  const next = sqliteTxChain.then(execSqliteTx, execSqliteTx);
  sqliteTxChain = next.catch(() => {});
  return next;
}

async function initPostgresSchema() {
  const tableStatements = [
    `CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      password TEXT NOT NULL,
      name TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'admin',
      token_version INTEGER NOT NULL DEFAULT 1,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`,
    `CREATE TABLE IF NOT EXISTS categories (
      id TEXT PRIMARY KEY,
      name TEXT UNIQUE NOT NULL,
      slug TEXT UNIQUE NOT NULL,
      sort_order INTEGER DEFAULT 0,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`,
    `CREATE TABLE IF NOT EXISTS menu_items (
      id TEXT PRIMARY KEY,
      category_id TEXT NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      price NUMERIC NOT NULL DEFAULT 0,
      image TEXT DEFAULT '',
      is_available INTEGER DEFAULT 1,
      prep_time INTEGER DEFAULT 15,
      stock INTEGER DEFAULT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )`,
    `CREATE TABLE IF NOT EXISTS tables (
      id TEXT PRIMARY KEY,
      table_number TEXT UNIQUE NOT NULL,
      capacity INTEGER DEFAULT 4,
      status TEXT DEFAULT 'AVAILABLE',
      qr_token TEXT UNIQUE NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`,
    `CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY,
      order_number TEXT UNIQUE NOT NULL,
      table_number TEXT NOT NULL,
      customer_name TEXT NOT NULL,
      customer_notes TEXT,
      status TEXT DEFAULT 'PENDING',
      payment_method TEXT DEFAULT 'CASHIER',
      payment_status TEXT DEFAULT 'UNPAID',
      subtotal NUMERIC NOT NULL DEFAULT 0,
      tax NUMERIC DEFAULT 0,
      total_amount NUMERIC NOT NULL DEFAULT 0,
      cancel_reason TEXT,
      table_token TEXT,
      device_id TEXT,
      ip_address TEXT,
      user_agent TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )`,
    `CREATE TABLE IF NOT EXISTS order_items (
      id TEXT PRIMARY KEY,
      order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      menu_item_id TEXT NOT NULL,
      item_name TEXT NOT NULL,
      item_price NUMERIC NOT NULL DEFAULT 0,
      quantity INTEGER NOT NULL DEFAULT 1,
      notes TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS waiter_calls (
      id TEXT PRIMARY KEY,
      table_number TEXT NOT NULL,
      call_type TEXT NOT NULL,
      note TEXT,
      status TEXT DEFAULT 'PENDING',
      created_at TIMESTAMPTZ DEFAULT NOW(),
      resolved_at TIMESTAMPTZ
    )`,
  ];

  for (const ddl of tableStatements) {
    await pgPool.query(ddl);
  }

  // Safe migrations for existing Supabase/PostgreSQL databases
  const migrations = [
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 1',
    'ALTER TABLE orders ADD COLUMN IF NOT EXISTS cancel_reason TEXT',
    'ALTER TABLE orders ADD COLUMN IF NOT EXISTS table_token TEXT',
    'ALTER TABLE orders ADD COLUMN IF NOT EXISTS device_id TEXT',
    'ALTER TABLE orders ADD COLUMN IF NOT EXISTS ip_address TEXT',
    'ALTER TABLE orders ADD COLUMN IF NOT EXISTS user_agent TEXT',
    'ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS stock INTEGER DEFAULT NULL',
    'CREATE INDEX IF NOT EXISTS idx_menu_items_category_id ON menu_items(category_id)',
    'CREATE INDEX IF NOT EXISTS idx_orders_device_id ON orders(device_id)',
    'CREATE INDEX IF NOT EXISTS idx_orders_created_at ON orders(created_at)',
    'CREATE INDEX IF NOT EXISTS idx_order_items_order_id ON order_items(order_id)',
    'CREATE INDEX IF NOT EXISTS idx_waiter_calls_status ON waiter_calls(status)',
  ];

  for (const sql of migrations) {
    try {
      await pgPool.query(sql);
    } catch (err) {
      console.warn('[DB][PostgreSQL] Migration note:', err.message);
    }
  }
}

function initSqliteSchema() {
  sqliteDb.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      password TEXT NOT NULL,
      name TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'admin',
      token_version INTEGER NOT NULL DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS categories (
      id TEXT PRIMARY KEY,
      name TEXT UNIQUE NOT NULL,
      slug TEXT UNIQUE NOT NULL,
      sort_order INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS menu_items (
      id TEXT PRIMARY KEY,
      category_id TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      price REAL NOT NULL,
      image TEXT DEFAULT '',
      is_available INTEGER DEFAULT 1,
      prep_time INTEGER DEFAULT 15,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (category_id) REFERENCES categories (id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS tables (
      id TEXT PRIMARY KEY,
      table_number TEXT UNIQUE NOT NULL,
      capacity INTEGER DEFAULT 4,
      status TEXT DEFAULT 'AVAILABLE',
      qr_token TEXT UNIQUE NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY,
      order_number TEXT UNIQUE NOT NULL,
      table_number TEXT NOT NULL,
      customer_name TEXT NOT NULL,
      customer_notes TEXT,
      status TEXT DEFAULT 'PENDING',
      payment_method TEXT DEFAULT 'CASHIER',
      payment_status TEXT DEFAULT 'UNPAID',
      subtotal REAL NOT NULL,
      tax REAL DEFAULT 0,
      total_amount REAL NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS order_items (
      id TEXT PRIMARY KEY,
      order_id TEXT NOT NULL,
      menu_item_id TEXT NOT NULL,
      item_name TEXT NOT NULL,
      item_price REAL NOT NULL,
      quantity INTEGER NOT NULL,
      notes TEXT,
      FOREIGN KEY (order_id) REFERENCES orders (id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS waiter_calls (
      id TEXT PRIMARY KEY,
      table_number TEXT NOT NULL,
      call_type TEXT NOT NULL,
      note TEXT,
      status TEXT DEFAULT 'PENDING',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      resolved_at DATETIME
    );
  `);

  // Safe schema migrations for existing SQLite databases
  const migrations = [
    'ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 1',
    'ALTER TABLE orders ADD COLUMN cancel_reason TEXT',
    'ALTER TABLE orders ADD COLUMN table_token TEXT',
    'ALTER TABLE menu_items ADD COLUMN stock INTEGER DEFAULT NULL',
    'ALTER TABLE orders ADD COLUMN device_id TEXT',
    'ALTER TABLE orders ADD COLUMN ip_address TEXT',
    'ALTER TABLE orders ADD COLUMN user_agent TEXT',
    'CREATE INDEX IF NOT EXISTS idx_orders_device_id ON orders(device_id)',
    'CREATE INDEX IF NOT EXISTS idx_orders_created_at ON orders(created_at)',
  ];

  for (const sql of migrations) {
    try {
      sqliteDb.prepare(sql).run();
    } catch (_) {}
  }
}

async function seedInitialData() {
  // 1. Seed Admin User ONLY if users table is completely empty (never overwrite custom passwords)
  const userRow = await get('SELECT COUNT(*) as count FROM users');
  if (Number(userRow?.count || 0) === 0) {
    const defaultPass = process.env.ADMIN_DEFAULT_PASSWORD || 'admin123';
    const salt = bcrypt.genSaltSync(10);
    const hash = bcrypt.hashSync(defaultPass, salt);
    await run(
      `INSERT INTO users (id, username, password, name, role, token_version)
       VALUES (?, ?, ?, ?, ?, 1)
       ON CONFLICT (id) DO NOTHING`,
      ['usr_admin_01', 'admin', hash, 'Head Administrator', 'admin']
    );
    console.log('[DB] Default admin created: user="admin"');
  }

  // 2. Seed Categories & Menu Items if empty
  const catRow = await get('SELECT COUNT(*) as count FROM categories');
  if (Number(catRow?.count || 0) === 0) {
    console.log('[DB] Seeding official La Java menu categories and items...');
    const menuData = require('./lajava_menu_data');

    await transaction(async (tx) => {
      for (const cat of menuData.categories) {
        await tx.run(
          `INSERT INTO categories (id, name, slug, sort_order)
           VALUES (?, ?, ?, ?)
           ON CONFLICT (id) DO NOTHING`,
          [cat.id, cat.name, cat.slug, cat.sort_order]
        );
      }
      for (const item of menuData.items) {
        await tx.run(
          `INSERT INTO menu_items (id, category_id, name, description, price, image, is_available, prep_time, stock)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (id) DO NOTHING`,
          [
            item.id,
            item.category_id,
            item.name,
            item.description,
            item.price,
            item.image,
            item.is_available ?? 1,
            item.prep_time ?? 15,
            item.stock ?? 50,
          ]
        );
      }
    });

    console.log(
      `[DB] Successfully seeded ${menuData.categories.length} categories and ${menuData.items.length} menu items.`
    );
  }

  // 3. Seed Tables if empty
  const tblRow = await get('SELECT COUNT(*) as count FROM tables');
  if (Number(tblRow?.count || 0) === 0) {
    console.log('[DB] Seeding tables...');
    const nowTs = Date.now();
    await transaction(async (tx) => {
      for (let i = 1; i <= 10; i++) {
        const numStr = i < 10 ? `Meja 0${i}` : `Meja ${i}`;
        await tx.run(
          `INSERT INTO tables (id, table_number, capacity, qr_token)
           VALUES (?, ?, ?, ?)
           ON CONFLICT (id) DO NOTHING`,
          [`tbl_${i}`, numStr, i <= 4 ? 2 : 4, `qr_token_${i}_${nowTs}`]
        );
      }
      await tx.run(
        `INSERT INTO tables (id, table_number, capacity, qr_token)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (id) DO NOTHING`,
        ['tbl_vip1', 'VIP Room 01', 8, `qr_token_vip1_${nowTs}`]
      );
    });
    console.log('[DB] 11 tables seeded.');
  }
}

async function init() {
  if (!initPromise) {
    initPromise = (async () => {
      if (isPostgres) {
        console.log('[DB] Connecting to PostgreSQL (persistent cloud database)...');
        try {
          await pgPool.query('SELECT 1');
        } catch (err) {
          if (err && (err.code === 'XX000' || /tenant\/user.*not found/i.test(err.message || ''))) {
            console.error('====================================================================');
            console.error('❌ [SUPABASE POOLER ERROR] Tenant/User tidak ditemukan oleh Supabase.');
            console.error('   Penyebab paling umum:');
            console.error('   1. Project Supabase sedang PAUSED (auto-pause 7 hari idle) -> klik Restore di Supabase Dashboard.');
            console.error('   2. Host/Region Pooler di DATABASE_URL salah (mis. aws-0 vs aws-1 atau region berbeda).');
            console.error('   3. Project ID di DATABASE_URL adalah project lama/berbeda.');
            console.error('   Solusi: Copy ulang URI "Session Pooler" terbaru dari Supabase -> Connect -> paste ke Render Environment.');
            console.error('====================================================================');
          }
          throw err;
        }
        await initPostgresSchema();
        await seedInitialData();
        console.log('[DB] PostgreSQL ready (persistent mode).');
      } else {
        initSqliteSchema();
        await seedInitialData();
        console.log('[DB] SQLite ready (local file mode).');
        if (process.env.NODE_ENV === 'production') {
          console.warn('====================================================================');
          console.warn('⚠️  [DB WARNING] Running SQLite in NODE_ENV=production!');
          console.warn('⚠️  On ephemeral hosts (Render Free), passwords & orders WILL reset');
          console.warn('⚠️  after container sleep/redeploy. Set DATABASE_URL to PostgreSQL.');
          console.warn('====================================================================');
        }
      }
    })().catch((err) => {
      initPromise = null;
      throw err;
    });
  }
  return initPromise;
}

// Legacy synchronous SQLite accessor for local utility scripts only
function prepare(sql) {
  if (!sqliteDb) {
    throw new Error('db.prepare() is only available in local SQLite mode. Use async db.get/all/run instead.');
  }
  return sqliteDb.prepare(sql);
}

module.exports = {
  driver,
  isPostgres,
  init,
  get,
  all,
  run,
  transaction,
  formatTimestampParam,
  prepare,
  get pool() {
    return pgPool;
  },
  get sqlite() {
    return sqliteDb;
  },
};
