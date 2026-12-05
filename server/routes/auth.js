const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const rateLimit = require('express-rate-limit');
const db = require('../db');

const JWT_SECRET = process.env.JWT_SECRET || 'fb_secret_key_pro_2026_noir_minimalist';

// Rate Limiter for Login: protect from brute force attacks
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 menit
  max: 15, // max 15 percobaan login per IP
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: 'Terlalu banyak percobaan login. Akun dikunci sementara demi keamanan, silakan coba 15 menit lagi.',
  },
});

function signAdminToken(user) {
  const tokenVersion = Number(user.token_version || 1);
  return jwt.sign(
    {
      id: user.id,
      username: user.username,
      role: user.role,
      name: user.name,
      tokenVersion,
    },
    JWT_SECRET,
    { expiresIn: '7d' }
  );
}

// Middleware for Admin Auth (verifies JWT signature AND live DB token_version)
async function authenticateAdmin(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ success: false, message: 'Akses ditolak: Token tidak ditemukan' });
  }

  const token = authHeader.split(' ')[1];
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const user = await db.get('SELECT id, username, name, role, token_version FROM users WHERE id = ?', [decoded.id]);

    if (!user) {
      return res.status(401).json({ success: false, message: 'Akun admin tidak ditemukan. Silakan login kembali.' });
    }

    const currentVersion = Number(user.token_version || 1);
    const tokenVersion = Number(decoded.tokenVersion || 1);
    if (tokenVersion !== currentVersion) {
      return res.status(401).json({
        success: false,
        message: 'Password admin telah diubah. Silakan login kembali dengan password baru.',
      });
    }

    req.user = {
      id: user.id,
      username: user.username,
      name: user.name,
      role: user.role,
      tokenVersion: currentVersion,
    };
    next();
  } catch (err) {
    return res.status(403).json({ success: false, message: 'Token tidak valid atau sudah kadaluarsa' });
  }
}

// POST /api/auth/login
router.post('/login', loginLimiter, async (req, res) => {
  try {
    const username = typeof req.body?.username === 'string' ? req.body.username.trim() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';

    if (!username || !password) {
      return res.status(400).json({ success: false, message: 'Username dan password wajib diisi' });
    }

    const user = await db.get('SELECT * FROM users WHERE username = ?', [username]);
    if (!user) {
      return res.status(401).json({ success: false, message: 'Kombinasi username atau password salah' });
    }

    const isMatch = bcrypt.compareSync(password, user.password);
    if (!isMatch) {
      return res.status(401).json({ success: false, message: 'Kombinasi username atau password salah' });
    }

    const token = signAdminToken(user);

    return res.json({
      success: true,
      token,
      user: {
        id: user.id,
        username: user.username,
        name: user.name,
        role: user.role,
      },
      storage: {
        database: db.driver,
        persistent: db.isPostgres,
      },
    });
  } catch (err) {
    console.error('[Auth][Login Error]:', err);
    return res.status(500).json({ success: false, message: 'Terjadi kesalahan pada server saat login' });
  }
});

// GET /api/auth/me
router.get('/me', authenticateAdmin, (req, res) => {
  return res.json({
    success: true,
    user: req.user,
    data: req.user,
    storage: {
      database: db.driver,
      persistent: db.isPostgres,
    },
  });
});

// PATCH /api/auth/change-password (Admin)
router.patch('/change-password', authenticateAdmin, async (req, res) => {
  try {
    const { currentPassword, newPassword, socketId } = req.body;
    if (!currentPassword || !newPassword) {
      return res.status(400).json({ success: false, message: 'Password saat ini dan password baru wajib diisi' });
    }
    if (newPassword.length < 6) {
      return res.status(400).json({ success: false, message: 'Password baru minimal harus 6 karakter' });
    }
    if (currentPassword === newPassword) {
      return res.status(400).json({ success: false, message: 'Password baru tidak boleh sama dengan password saat ini' });
    }

    const user = await db.get('SELECT * FROM users WHERE id = ?', [req.user.id]);
    if (!user) {
      return res.status(404).json({ success: false, message: 'User tidak ditemukan' });
    }

    const isMatch = bcrypt.compareSync(currentPassword, user.password);
    if (!isMatch) {
      return res.status(400).json({ success: false, message: 'Password saat ini salah' });
    }

    const hashedPassword = bcrypt.hashSync(newPassword, 10);
    const nextTokenVersion = Number(user.token_version || 1) + 1;

    await db.run(
      'UPDATE users SET password = ?, token_version = ? WHERE id = ?',
      [hashedPassword, nextTokenVersion, user.id]
    );

    const updatedUser = {
      id: user.id,
      username: user.username,
      name: user.name,
      role: user.role,
      token_version: nextTokenVersion,
    };

    // Issue a fresh JWT for the device that initiated the change
    const newToken = signAdminToken(updatedUser);

    // Immediately notify other connected admin devices to re-authenticate with the new password
    try {
      const { getIO } = require('../socket');
      getIO().to('admin:room').emit('admin:password_changed', {
        userId: user.id,
        tokenVersion: nextTokenVersion,
        initiatorSocketId: socketId || null,
      });
    } catch (_) {}

    return res.json({
      success: true,
      message: 'Password admin berhasil diperbarui! Semua perangkat lain akan diminta login ulang.',
      token: newToken,
      user: {
        id: updatedUser.id,
        username: updatedUser.username,
        name: updatedUser.name,
        role: updatedUser.role,
      },
      storage: {
        database: db.driver,
        persistent: db.isPostgres,
      },
    });
  } catch (err) {
    console.error('[Auth][Change Password Error]:', err);
    return res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = {
  router,
  authenticateAdmin,
};
