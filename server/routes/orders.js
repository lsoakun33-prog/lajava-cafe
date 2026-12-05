const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const db = require('../db');
const { authenticateAdmin } = require('./auth');
const { getIO } = require('../socket');

// Rate limiter: max 10 order placements per minute per device (prevents restaurant Wi-Fi NAT false blocks)
const orderLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  keyGenerator: (req) => {
    return (
      req.body?.deviceId ||
      (req.headers['x-forwarded-for'] || req.socket.remoteAddress || req.ip || 'unknown').split(',')[0].trim()
    );
  },
  validate: { xForwardedForHeader: false, default: false },
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: 'Terlalu banyak permintaan pesanan dari perangkat ini. Mohon tunggu 1 menit sebelum memesan kembali.',
  },
});

/**
 * Normalize timestamps from both PostgreSQL (Date objects) and SQLite ("YYYY-MM-DD HH:MM:SS" UTC strings)
 * so browsers always parse timestamps cleanly in the user's local timezone (WIB / UTC+7).
 */
function normalizeTimestamp(ts) {
  if (!ts) return ts;
  if (ts instanceof Date) return ts.toISOString();
  if (typeof ts !== 'string') return String(ts);
  if (ts.includes('Z') || ts.includes('+') || ts.includes('T')) return ts;
  return ts + ' UTC';
}

function normalizeOrder(order) {
  if (!order) return order;
  return {
    ...order,
    created_at: normalizeTimestamp(order.created_at),
    updated_at: normalizeTimestamp(order.updated_at),
  };
}

/**
 * Compute WIB (UTC+7) day boundaries [00:00:00 WIB, next day 00:00:00 WIB)
 * expressed in UTC parameters compatible with both PostgreSQL and SQLite.
 */
function getWibTodayWindow() {
  const nowWib = new Date(Date.now() + 7 * 60 * 60 * 1000);
  const todayWib = nowWib.toISOString().slice(0, 10); // "YYYY-MM-DD"
  const startUtc = new Date(`${todayWib}T00:00:00+07:00`);
  const endUtc = new Date(startUtc.getTime() + 24 * 60 * 60 * 1000);
  return {
    todayWib,
    startUtc,
    endUtc,
    startParam: db.formatTimestampParam(startUtc),
    endParam: db.formatTimestampParam(endUtc),
  };
}

// Helper to format order number: e.g. "ORD-20261016-004"
function generateOrderNumber() {
  const now = new Date();
  const dateStr = now.toISOString().slice(0, 10).replace(/-/g, '');
  const rand = Math.floor(100 + Math.random() * 900);
  return `ORD-${dateStr}-${rand}`;
}

async function attachOrderItems(orders) {
  if (!orders || orders.length === 0) return [];
  return Promise.all(
    orders.map(async (ord) => {
      const items = await db.all('SELECT * FROM order_items WHERE order_id = ?', [ord.id]);
      return normalizeOrder({ ...ord, items });
    })
  );
}

// POST /api/orders - Customer places an order (Rate limited & stock verified)
router.post('/', orderLimiter, async (req, res) => {
  try {
    const { tableNumber, customerName, customerNotes, paymentMethod, items, tableToken, deviceId } = req.body;

    const clientIp = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || req.ip || '')
      .split(',')[0]
      .trim();
    const userAgent = (req.headers['user-agent'] || '').slice(0, 255);

    if (!tableNumber || !customerName || !items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, message: 'Data meja, nama pemesan, dan menu wajib diisi' });
    }

    // Verify table existence & token anti-spoofing
    const tableRow = await db.get('SELECT * FROM tables WHERE table_number = ?', [tableNumber]);
    if (!tableRow) {
      return res.status(400).json({ success: false, message: `Meja "${tableNumber}" tidak terdaftar di sistem kafe` });
    }
    if (tableToken && tableRow.qr_token && tableToken !== tableRow.qr_token) {
      return res.status(403).json({ success: false, message: 'QR Token meja tidak valid. Silakan scan ulang barcode di meja Anda.' });
    }

    const orderId = `ord_${crypto.randomUUID()}`;
    const orderNumber = generateOrderNumber();

    // Calculate subtotal from items in database & verify availability and stock
    let subtotal = 0;
    const validatedItems = [];
    const stockUpdates = []; // items to decrement

    for (const item of items) {
      const dbItem = await db.get('SELECT id, name, price, is_available, stock FROM menu_items WHERE id = ?', [item.id]);
      if (!dbItem) {
        return res.status(400).json({ success: false, message: `Menu dengan ID ${item.id} tidak ditemukan` });
      }
      if (dbItem.is_available === 0) {
        return res.status(400).json({ success: false, message: `Menu "${dbItem.name}" saat ini sedang habis` });
      }

      const qty = Math.max(1, Number(item.quantity) || 1);

      // Check stock limit if tracked
      if (dbItem.stock !== null && dbItem.stock !== undefined) {
        if (dbItem.stock < qty) {
          return res.status(400).json({
            success: false,
            message: `Stok menu "${dbItem.name}" tidak mencukupi (Tersisa: ${dbItem.stock} porsi)`,
          });
        }
        stockUpdates.push({ id: dbItem.id, newStock: Math.max(0, dbItem.stock - qty) });
      }

      const itemPrice = Number(dbItem.price);
      const itemSubtotal = itemPrice * qty;
      subtotal += itemSubtotal;

      validatedItems.push({
        id: `oi_${crypto.randomUUID().slice(0, 8)}`,
        menuItemId: dbItem.id,
        name: dbItem.name,
        price: itemPrice,
        quantity: qty,
        notes: item.notes || '',
      });
    }

    const tax = Math.round(subtotal * 0.1); // 10% PB1 tax
    const totalAmount = subtotal + tax;

    // Use transaction for atomic write (order + items + stock deduction)
    const outOfStockItems = [];
    await db.transaction(async (tx) => {
      await tx.run(
        `INSERT INTO orders (
           id, order_number, table_number, customer_name, customer_notes, 
           status, payment_method, payment_status, subtotal, tax, total_amount, table_token,
           device_id, ip_address, user_agent
         ) VALUES (?, ?, ?, ?, ?, 'PENDING', ?, 'UNPAID', ?, ?, ?, ?, ?, ?, ?)`,
        [
          orderId,
          orderNumber,
          tableNumber,
          customerName,
          customerNotes || '',
          paymentMethod || 'CASHIER',
          subtotal,
          tax,
          totalAmount,
          tableToken || null,
          deviceId || null,
          clientIp || null,
          userAgent || null,
        ]
      );

      for (const vItem of validatedItems) {
        await tx.run(
          `INSERT INTO order_items (id, order_id, menu_item_id, item_name, item_price, quantity, notes)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [vItem.id, orderId, vItem.menuItemId, vItem.name, vItem.price, vItem.quantity, vItem.notes]
        );
      }

      // Deduct stock and toggle availability if reached 0
      for (const su of stockUpdates) {
        const isAvail = su.newStock === 0 ? 0 : 1;
        await tx.run('UPDATE menu_items SET stock = ?, is_available = ? WHERE id = ?', [su.newStock, isAvail, su.id]);
        if (isAvail === 0) {
          outOfStockItems.push(su.id);
        }
      }
    });

    // Broadcast stock updates if any
    try {
      const io = getIO();
      for (const itemId of outOfStockItems) {
        io.emit('menu:availability_changed', { id: itemId, is_available: 0 });
      }
    } catch (_) {}

    // Fetch the created full order object
    const rawOrder = await db.get('SELECT * FROM orders WHERE id = ?', [orderId]);
    rawOrder.items = validatedItems.map((v) => ({
      id: v.id,
      order_id: orderId,
      menu_item_id: v.menuItemId,
      item_name: v.name,
      item_price: v.price,
      quantity: v.quantity,
      notes: v.notes,
    }));
    const createdOrder = normalizeOrder(rawOrder);

    // Real-time broadcast to Admin Kitchen & Cashier, and strictly to this device & order
    try {
      const io = getIO();
      io.to('admin:room').emit('order:new', createdOrder);
      io.to(`order:${orderId}`).emit('order:created', createdOrder);
      if (deviceId) {
        io.to(`device:${deviceId}`).emit('order:created', createdOrder);
      }
    } catch (e) {
      console.warn('[Socket Error]', e.message);
    }

    return res.status(201).json({
      success: true,
      message: 'Pesanan berhasil dibuat! Dapur sedang menyiapkan pesanan Anda.',
      data: createdOrder,
    });
  } catch (err) {
    console.error('Error creating order:', err);
    return res.status(500).json({ success: false, message: err.message });
  }
});

// GET /api/orders - Admin retrieves orders
router.get('/', authenticateAdmin, async (req, res) => {
  try {
    const { status, limit = 50 } = req.query;
    let query = 'SELECT * FROM orders WHERE 1=1';
    const params = [];

    if (status && status !== 'ALL') {
      query += ' AND status = ?';
      params.push(status);
    }

    query += ' ORDER BY created_at DESC LIMIT ?';
    params.push(Number(limit));

    const orders = await db.all(query, params);
    const fullOrders = await attachOrderItems(orders);

    return res.json({ success: true, data: fullOrders });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// GET /api/orders/my-orders - Customer retrieves today's orders for their device
router.get('/my-orders', async (req, res) => {
  try {
    const { deviceId, tableNumber } = req.query;
    const clientIp = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || req.ip || '')
      .split(',')[0]
      .trim();

    if (!deviceId && !clientIp) {
      return res.json({ success: true, data: [] });
    }

    const { startUtc } = getWibTodayWindow();
    const eighteenHoursAgo = new Date(Date.now() - 18 * 60 * 60 * 1000);
    const cutoff = startUtc < eighteenHoursAgo ? startUtc : eighteenHoursAgo;
    const cutoffParam = db.formatTimestampParam(cutoff);

    let query = `
      SELECT * FROM orders
      WHERE (
        (device_id IS NOT NULL AND device_id = ?)
        OR (device_id IS NULL AND ip_address = ?)
      )
      AND created_at >= ?
    `;
    const params = [deviceId || '', clientIp || '', cutoffParam];

    if (tableNumber) {
      query += ' AND table_number = ?';
      params.push(tableNumber);
    }

    query += ' ORDER BY created_at DESC LIMIT 30';

    const orders = await db.all(query, params);
    const fullOrders = await attachOrderItems(orders);

    return res.json({ success: true, data: fullOrders });
  } catch (err) {
    console.error('Error fetching my-orders:', err);
    return res.status(500).json({ success: false, message: err.message });
  }
});

// GET /api/orders/export/csv - Export orders to CSV for spreadsheet / financial reporting
router.get('/export/csv', authenticateAdmin, async (req, res) => {
  try {
    const orders = await db.all('SELECT * FROM orders ORDER BY created_at DESC');
    const allItems = await db.all('SELECT order_id, quantity, item_name FROM order_items');

    const itemsByOrderId = new Map();
    for (const item of allItems) {
      if (!itemsByOrderId.has(item.order_id)) {
        itemsByOrderId.set(item.order_id, []);
      }
      itemsByOrderId.get(item.order_id).push(`${item.quantity}x ${item.item_name}`);
    }

    // Create CSV content with UTF-8 BOM so Excel opens it with proper character rendering
    let csv = '\uFEFF';
    csv += 'No Pesanan,Nomor Meja,Nama Pelanggan,Daftar Menu,Subtotal,Pajak PB1,Total Bayar,Metode Bayar,Status Bayar,Status Pesanan,Alasan Batal,Waktu Dibuat\n';

    for (const ord of orders) {
      const esc = (val) => `"${String(val || '').replace(/"/g, '""')}"`;
      const itemsSummary = (itemsByOrderId.get(ord.id) || []).join('; ');
      csv += [
        esc(ord.order_number),
        esc(ord.table_number),
        esc(ord.customer_name),
        esc(itemsSummary),
        ord.subtotal,
        ord.tax,
        ord.total_amount,
        esc(ord.payment_method),
        esc(ord.payment_status),
        esc(ord.status),
        esc(ord.cancel_reason || '-'),
        esc(normalizeTimestamp(ord.created_at)),
      ].join(',') + '\n';
    }

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="laporan-pesanan-lajava-${new Date().toISOString().slice(0, 10)}.csv"`);
    return res.send(csv);
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// GET /api/orders/stats/summary - Admin Dashboard Analytics (WIB Reset at 24:00 midnight)
router.get('/stats/summary', authenticateAdmin, async (req, res) => {
  try {
    const period = (req.query.period || 'today').toLowerCase(); // 'today' (default) or 'all'
    const isToday = period === 'today';

    // Exact 00:00:00 WIB - 23:59:59.999 WIB window (compatible with both PostgreSQL & SQLite)
    const { todayWib, startParam, endParam } = getWibTodayWindow();

    // 1. Revenue
    const revenueRow = isToday
      ? await db.get(
          `SELECT COALESCE(SUM(total_amount), 0) as total 
           FROM orders 
           WHERE status != 'CANCELLED'
             AND created_at >= ? AND created_at < ?`,
          [startParam, endParam]
        )
      : await db.get(`
          SELECT COALESCE(SUM(total_amount), 0) as total 
          FROM orders 
          WHERE status != 'CANCELLED'
        `);
    const totalRevenue = Number(revenueRow?.total || 0);

    // 2. Orders count today vs all
    const todayOrdersRow = await db.get(
      `SELECT COUNT(*) as count 
       FROM orders 
       WHERE created_at >= ? AND created_at < ?`,
      [startParam, endParam]
    );
    const todayOrdersCount = Number(todayOrdersRow?.count || 0);

    const allOrdersRow = await db.get('SELECT COUNT(*) as count FROM orders');
    const allOrdersCount = Number(allOrdersRow?.count || 0);
    const displayedOrdersCount = isToday ? todayOrdersCount : allOrdersCount;

    // 3. Active orders (currently in progress right now)
    const activeRow = await db.get(`
      SELECT COUNT(*) as count 
      FROM orders 
      WHERE status IN ('PENDING', 'CONFIRMED', 'PREPARING', 'READY')
    `);
    const activeOrdersCount = Number(activeRow?.count || 0);

    // 4. Completed orders
    const completedRow = isToday
      ? await db.get(
          `SELECT COUNT(*) as count 
           FROM orders 
           WHERE status = 'COMPLETED'
             AND created_at >= ? AND created_at < ?`,
          [startParam, endParam]
        )
      : await db.get(`
          SELECT COUNT(*) as count 
          FROM orders 
          WHERE status = 'COMPLETED'
        `);
    const completedOrdersCount = Number(completedRow?.count || 0);

    // 5. Top 5 Menu Items (Daily leaderboard or all-time)
    const topItemsRaw = isToday
      ? await db.all(
          `SELECT oi.item_name, SUM(oi.quantity) as total_sold, SUM(oi.item_price * oi.quantity) as total_revenue
           FROM order_items oi
           JOIN orders o ON oi.order_id = o.id
           WHERE o.status != 'CANCELLED'
             AND o.created_at >= ? AND o.created_at < ?
           GROUP BY oi.item_name
           ORDER BY total_sold DESC
           LIMIT 5`,
          [startParam, endParam]
        )
      : await db.all(`
          SELECT oi.item_name, SUM(oi.quantity) as total_sold, SUM(oi.item_price * oi.quantity) as total_revenue
          FROM order_items oi
          JOIN orders o ON oi.order_id = o.id
          WHERE o.status != 'CANCELLED'
          GROUP BY oi.item_name
          ORDER BY total_sold DESC
          LIMIT 5
        `);
    const topItems = topItemsRaw.map((item) => ({
      item_name: item.item_name,
      total_sold: Number(item.total_sold || 0),
      total_revenue: Number(item.total_revenue || 0),
    }));

    // 6. Payment breakdown (for Z-Report and financial auditing)
    const paymentBreakdown = isToday
      ? await db.get(
          `SELECT 
             COALESCE(SUM(CASE WHEN payment_method = 'QRIS' AND payment_status = 'PAID' AND status != 'CANCELLED' THEN total_amount ELSE 0 END), 0) as paidqris,
             COALESCE(SUM(CASE WHEN payment_method = 'CASHIER' AND payment_status = 'PAID' AND status != 'CANCELLED' THEN total_amount ELSE 0 END), 0) as paidcash,
             COUNT(CASE WHEN payment_status = 'UNPAID' AND status != 'CANCELLED' THEN 1 END) as unpaidcount,
             COUNT(CASE WHEN status = 'CANCELLED' THEN 1 END) as cancelledcount
           FROM orders
           WHERE created_at >= ? AND created_at < ?`,
          [startParam, endParam]
        )
      : await db.get(`
          SELECT 
            COALESCE(SUM(CASE WHEN payment_method = 'QRIS' AND payment_status = 'PAID' AND status != 'CANCELLED' THEN total_amount ELSE 0 END), 0) as paidqris,
            COALESCE(SUM(CASE WHEN payment_method = 'CASHIER' AND payment_status = 'PAID' AND status != 'CANCELLED' THEN total_amount ELSE 0 END), 0) as paidcash,
            COUNT(CASE WHEN payment_status = 'UNPAID' AND status != 'CANCELLED' THEN 1 END) as unpaidcount,
            COUNT(CASE WHEN status = 'CANCELLED' THEN 1 END) as cancelledcount
          FROM orders
        `);

    // All-time revenue kept for reference
    const allTimeRevRow = await db.get(`
      SELECT COALESCE(SUM(total_amount), 0) as total 
      FROM orders 
      WHERE status != 'CANCELLED'
    `);
    const allTimeRevenue = Number(allTimeRevRow?.total || 0);

    return res.json({
      success: true,
      data: {
        period,
        timezone: 'WIB (UTC+7)',
        currentDateWib: todayWib,
        totalRevenue,
        allTimeRevenue,
        todayOrdersCount,
        displayedOrdersCount,
        activeOrdersCount,
        completedOrdersCount,
        topItems,
        paidQris: Number(paymentBreakdown?.paidqris ?? paymentBreakdown?.paidQris ?? 0),
        paidCash: Number(paymentBreakdown?.paidcash ?? paymentBreakdown?.paidCash ?? 0),
        unpaidCount: Number(paymentBreakdown?.unpaidcount ?? paymentBreakdown?.unpaidCount ?? 0),
        cancelledCount: Number(paymentBreakdown?.cancelledcount ?? paymentBreakdown?.cancelledCount ?? 0),
      },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// GET /api/orders/:id - Customer or Admin single order tracking
router.get('/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const order = await db.get('SELECT * FROM orders WHERE id = ? OR order_number = ?', [id, id]);

    if (!order) {
      return res.status(404).json({ success: false, message: 'Pesanan tidak ditemukan' });
    }

    const items = await db.all('SELECT * FROM order_items WHERE order_id = ?', [order.id]);
    order.items = items;

    return res.json({ success: true, data: normalizeOrder(order) });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// PATCH /api/orders/:id/status - Admin status progression & cancellation with reason
router.patch('/:id/status', authenticateAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { status, cancelReason } = req.body;

    const validStatuses = ['PENDING', 'CONFIRMED', 'PREPARING', 'READY', 'COMPLETED', 'CANCELLED'];
    if (!validStatuses.includes(status)) {
      return res.status(400).json({ success: false, message: 'Status pesanan tidak valid' });
    }

    const order = await db.get('SELECT * FROM orders WHERE id = ?', [id]);
    if (!order) {
      return res.status(404).json({ success: false, message: 'Pesanan tidak ditemukan' });
    }

    // If cancelling, restore stock and save cancellation reason
    if (status === 'CANCELLED' && order.status !== 'CANCELLED') {
      const orderItems = await db.all('SELECT * FROM order_items WHERE order_id = ?', [id]);
      const restoredItems = [];

      await db.transaction(async (tx) => {
        for (const oi of orderItems) {
          const mi = await tx.get('SELECT id, stock FROM menu_items WHERE id = ?', [oi.menu_item_id]);
          if (mi && mi.stock !== null && mi.stock !== undefined) {
            const newStock = Number(mi.stock) + Number(oi.quantity);
            await tx.run('UPDATE menu_items SET stock = ?, is_available = 1 WHERE id = ?', [newStock, mi.id]);
            restoredItems.push(mi.id);
          }
        }

        await tx.run(
          `UPDATE orders 
           SET status = 'CANCELLED', cancel_reason = ?, updated_at = CURRENT_TIMESTAMP 
           WHERE id = ?`,
          [cancelReason || 'Dibatalkan oleh pihak kasir/dapur', id]
        );
      });

      try {
        const io = getIO();
        for (const rId of restoredItems) {
          io.emit('menu:availability_changed', { id: rId, is_available: 1 });
        }
      } catch (_) {}
    } else {
      await db.run('UPDATE orders SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', [status, id]);
    }

    const updatedOrder = normalizeOrder({
      ...(await db.get('SELECT * FROM orders WHERE id = ?', [id])),
      items: await db.all('SELECT * FROM order_items WHERE order_id = ?', [id]),
    });

    // Real-time broadcast to user's order screen & admin room
    try {
      const io = getIO();
      io.to(`order:${id}`).emit('order:status_updated', updatedOrder);
      if (updatedOrder.device_id) {
        io.to(`device:${updatedOrder.device_id}`).emit('order:status_updated', updatedOrder);
      }
      io.to('admin:room').emit('order:status_updated', updatedOrder);
    } catch (e) {
      console.warn('[Socket Error]', e.message);
    }

    return res.json({
      success: true,
      message: `Status pesanan #${order.order_number} diperbarui menjadi ${status}`,
      data: updatedOrder,
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// PATCH /api/orders/:id/payment - Payment status updater (Strictly Admin / Cashier only)
router.patch('/:id/payment', authenticateAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { paymentStatus } = req.body;

    const order = await db.get('SELECT * FROM orders WHERE id = ?', [id]);
    if (!order) {
      return res.status(404).json({ success: false, message: 'Pesanan tidak ditemukan' });
    }

    await db.run('UPDATE orders SET payment_status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', [
      paymentStatus || 'PAID',
      id,
    ]);

    const updated = normalizeOrder({
      ...(await db.get('SELECT * FROM orders WHERE id = ?', [id])),
      items: await db.all('SELECT * FROM order_items WHERE order_id = ?', [id]),
    });

    try {
      const io = getIO();
      io.to(`order:${id}`).emit('order:payment_updated', updated);
      if (updated.device_id) {
        io.to(`device:${updated.device_id}`).emit('order:payment_updated', updated);
      }
      io.to('admin:room').emit('order:payment_updated', updated);
    } catch (_) {}

    return res.json({ success: true, message: 'Status pembayaran diperbarui', data: updated });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = router;
