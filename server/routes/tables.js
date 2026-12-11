const express = require('express');
const router = express.Router();
const QRCode = require('qrcode');
const crypto = require('crypto');
const db = require('../db');
const { authenticateAdmin } = require('./auth');

function normalizeTimestamp(ts) {
  if (!ts) return ts;
  if (ts instanceof Date) return ts.toISOString();
  if (typeof ts !== 'string') return String(ts);
  if (ts.includes('Z') || ts.includes('+') || ts.includes('T')) return ts;
  return ts + ' UTC';
}

function resolveClientBaseUrl(req) {
  // 1. Explicit production frontend URL (e.g. https://lajava-cafe.vercel.app)
  if (process.env.CLIENT_URL && !process.env.CLIENT_URL.includes('localhost')) {
    return process.env.CLIENT_URL.replace(/\/+$/, '');
  }

  // 2. The frontend page that called this API (Vercel frontend -> Render backend).
  //    Using the backend's own host here would make QR codes open the API server ("Cannot GET /").
  const originHeader = req.get('origin');
  if (originHeader && /^https?:\/\//i.test(originHeader)) {
    return originHeader.replace(/\/+$/, '');
  }
  const referer = req.get('referer');
  if (referer) {
    try {
      return new URL(referer).origin;
    } catch (_) {}
  }

  // 3. Fallback: same-origin deployment (frontend served by this backend) or local dev
  const host = req.get('host');
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
  const currentOrigin = `${proto}://${host}`;
  return (host && !host.includes('localhost') ? currentOrigin : process.env.CLIENT_URL || currentOrigin).replace(/\/+$/, '');
}

// Helper to generate QR Data URL with anti-spoofing token
async function generateTableQRCode(tableNumber, qrToken, clientBaseUrl) {
  const targetUrl = `${clientBaseUrl}/?table=${encodeURIComponent(tableNumber)}&token=${encodeURIComponent(qrToken || '')}`;
  const qrDataUrl = await QRCode.toDataURL(targetUrl, {
    width: 400,
    margin: 2,
    color: {
      dark: '#000000',
      light: '#ffffff',
    },
  });
  return { targetUrl, qrDataUrl };
}

// GET /api/tables - Public or Admin list of tables
router.get('/', async (req, res) => {
  try {
    const clientBaseUrl = resolveClientBaseUrl(req);
    const tables = await db.all(`
      SELECT t.*, 
        (SELECT COUNT(*) FROM orders o WHERE o.table_number = t.table_number AND o.status NOT IN ('COMPLETED', 'CANCELLED')) as active_orders
      FROM tables t
      ORDER BY t.table_number ASC
    `);

    // Attach QR code data to each table
    const tablesWithQR = await Promise.all(
      tables.map(async (tbl) => {
        const { targetUrl, qrDataUrl } = await generateTableQRCode(tbl.table_number, tbl.qr_token, clientBaseUrl);
        return {
          ...tbl,
          orderUrl: targetUrl,
          qrCodeImage: qrDataUrl,
        };
      })
    );

    return res.json({ success: true, data: tablesWithQR });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// GET /api/tables/validate - Validate QR Table & Token
router.get('/validate', async (req, res) => {
  try {
    const { table, token } = req.query;
    if (!table) {
      return res.status(400).json({ success: false, message: 'Parameter table wajib diisi' });
    }

    const tableRow = await db.get('SELECT * FROM tables WHERE table_number = ?', [table]);
    if (!tableRow) {
      return res.json({ success: true, valid: false, message: 'Meja tidak ditemukan di sistem' });
    }

    // If token provided, verify match
    if (token && tableRow.qr_token !== token) {
      return res.json({ success: true, valid: false, message: 'Token QR Meja tidak valid' });
    }

    return res.json({
      success: true,
      valid: true,
      table: {
        id: tableRow.id,
        table_number: tableRow.table_number,
        capacity: tableRow.capacity,
        status: tableRow.status,
      },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// POST /api/tables/calls - Customer calls waiter
router.post('/calls', async (req, res) => {
  try {
    const { tableNumber, callType = 'BANTUAN', note = '' } = req.body;
    if (!tableNumber) {
      return res.status(400).json({ success: false, message: 'Nomor meja wajib diisi' });
    }

    const id = `call_${crypto.randomUUID().slice(0, 8)}`;
    const nowIso = new Date().toISOString();
    await db.run(
      `INSERT INTO waiter_calls (id, table_number, call_type, note, status, created_at)
       VALUES (?, ?, ?, ?, 'PENDING', ?)`,
      [id, tableNumber, callType, note, nowIso]
    );

    const callData = {
      id,
      table_number: tableNumber,
      call_type: callType,
      note,
      status: 'PENDING',
      created_at: nowIso,
    };

    try {
      const { getIO } = require('../socket');
      getIO().to('admin:room').emit('waiter:called', callData);
    } catch (_) {}

    return res.status(201).json({ success: true, message: 'Panggilan pelayan terkirim', data: callData });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// GET /api/tables/calls - Admin retrieves active waiter calls in FIFO order (oldest first)
router.get('/calls', authenticateAdmin, async (req, res) => {
  try {
    const calls = await db.all(`
      SELECT * FROM waiter_calls 
      WHERE status = 'PENDING' 
      ORDER BY created_at ASC
    `);

    const normalized = calls.map((c) => ({
      ...c,
      created_at: normalizeTimestamp(c.created_at),
    }));

    return res.json({ success: true, data: normalized });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// PATCH /api/tables/calls/resolve-all - Admin marks all pending waiter calls as resolved
router.patch('/calls/resolve-all', authenticateAdmin, async (req, res) => {
  try {
    await db.run(`
      UPDATE waiter_calls 
      SET status = 'RESOLVED', resolved_at = CURRENT_TIMESTAMP 
      WHERE status = 'PENDING'
    `);

    try {
      const { getIO } = require('../socket');
      getIO().to('admin:room').emit('waiter:resolved_all');
    } catch (_) {}

    return res.json({ success: true, message: 'Semua panggilan pelayan telah ditandai selesai' });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// PATCH /api/tables/calls/:id/resolve - Admin marks waiter call as resolved
router.patch('/calls/:id/resolve', authenticateAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    await db.run(
      `UPDATE waiter_calls 
       SET status = 'RESOLVED', resolved_at = CURRENT_TIMESTAMP 
       WHERE id = ?`,
      [id]
    );

    try {
      const { getIO } = require('../socket');
      getIO().to('admin:room').emit('waiter:resolved', { id });
    } catch (_) {}

    return res.json({ success: true, message: 'Panggilan pelayan ditandai selesai' });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// POST /api/tables (Admin)
router.post('/', authenticateAdmin, async (req, res) => {
  try {
    const { table_number, capacity } = req.body;
    if (!table_number) {
      return res.status(400).json({ success: false, message: 'Nomor meja wajib diisi' });
    }

    const existing = await db.get('SELECT * FROM tables WHERE table_number = ?', [table_number]);
    if (existing) {
      return res.status(400).json({ success: false, message: 'Nomor meja sudah terdaftar' });
    }

    const id = `tbl_${crypto.randomUUID().slice(0, 8)}`;
    const qrToken = `qr_${crypto.randomUUID().slice(0, 12)}`;

    await db.run('INSERT INTO tables (id, table_number, capacity, qr_token) VALUES (?, ?, ?, ?)', [
      id,
      table_number,
      capacity ? Number(capacity) : 4,
      qrToken,
    ]);

    const clientBaseUrl = resolveClientBaseUrl(req);
    const { targetUrl, qrDataUrl } = await generateTableQRCode(table_number, qrToken, clientBaseUrl);

    return res.status(201).json({
      success: true,
      message: 'Meja berhasil ditambahkan',
      data: {
        id,
        table_number,
        capacity: capacity ? Number(capacity) : 4,
        status: 'AVAILABLE',
        qr_token: qrToken,
        orderUrl: targetUrl,
        qrCodeImage: qrDataUrl,
      },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// DELETE /api/tables/:id (Admin)
router.delete('/:id', authenticateAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    await db.run('DELETE FROM tables WHERE id = ?', [id]);
    return res.json({ success: true, message: 'Meja berhasil dihapus' });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = router;
