const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const db = require('./db');

let io = null;

function initSocket(serverInstance) {
  const { Server } = require('socket.io');
  io = new Server(serverInstance, {
    cors: {
      origin: '*',
      methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'],
    },
  });

  io.on('connection', (socket) => {
    // Client joins table room, order room, or device room
    socket.on('join:table', (tableNumber) => {
      if (tableNumber) socket.join(`table:${tableNumber}`);
    });

    socket.on('join:order', (orderId) => {
      if (orderId) socket.join(`order:${orderId}`);
    });

    socket.on('join:device', (deviceId) => {
      if (deviceId) socket.join(`device:${deviceId}`);
    });

    // SECURE ADMIN ROOM: Verified by JWT + live DB token_version
    socket.on('join:admin', async (token) => {
      const JWT_SECRET = process.env.JWT_SECRET || 'fb_secret_key_pro_2026_noir_minimalist';
      if (!token) {
        socket.emit('admin:auth_failed', { message: 'Token admin wajib disertakan untuk masuk room admin' });
        return;
      }
      try {
        const decoded = jwt.verify(token, JWT_SECRET);
        if (!decoded || (decoded.role !== 'admin' && decoded.role !== 'superadmin')) {
          socket.emit('admin:auth_failed', { message: 'Akses ditolak: role tidak memiliki izin' });
          return;
        }

        const user = await db.get('SELECT id, username, name, role, token_version FROM users WHERE id = ?', [
          decoded.id,
        ]);
        if (!user) {
          socket.emit('admin:auth_failed', { message: 'Akun admin tidak ditemukan. Silakan login kembali.' });
          return;
        }

        const currentVersion = Number(user.token_version || 1);
        const tokenVersion = Number(decoded.tokenVersion || 1);
        if (tokenVersion !== currentVersion) {
          socket.leave('admin:room');
          socket.emit('admin:auth_failed', {
            message: 'Password admin telah diubah di perangkat lain. Silakan login kembali dengan password baru.',
          });
          return;
        }

        socket.join('admin:room');
        socket.emit('admin:auth_success', {
          user: {
            id: user.id,
            username: user.username,
            name: user.name,
            role: user.role,
            tokenVersion: currentVersion,
          },
        });
      } catch (err) {
        socket.emit('admin:auth_failed', { message: 'Token admin tidak valid atau telah kadaluarsa' });
      }
    });

    // Customer calls waiter
    socket.on('call:waiter', async (data) => {
      try {
        if (!data || !data.tableNumber) return;

        const id = `call_${crypto.randomUUID().slice(0, 8)}`;
        const nowIso = new Date().toISOString();
        const callData = {
          id,
          table_number: data.tableNumber,
          call_type: data.callType || 'BANTUAN',
          note: data.note || '',
          status: 'PENDING',
          created_at: nowIso,
        };

        await db.run(
          `INSERT INTO waiter_calls (id, table_number, call_type, note, status, created_at)
           VALUES (?, ?, ?, ?, 'PENDING', ?)`,
          [id, callData.table_number, callData.call_type, callData.note, nowIso]
        );

        io.to('admin:room').emit('waiter:called', callData);
        socket.emit('call:waiter_success', callData);
      } catch (err) {
        console.error('[Socket] Error handling waiter call:', err);
      }
    });

    socket.on('disconnect', () => {
      // Clean up if needed
    });
  });

  return io;
}

function getIO() {
  if (!io) {
    throw new Error('Socket.io has not been initialized');
  }
  return io;
}

module.exports = {
  initSocket,
  getIO,
};
