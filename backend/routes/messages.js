const express = require('express');
const multer = require('multer');
const router = express.Router();
const messageController = require('../controllers/messageController');
const { authMiddleware } = require('../middleware/auth');
const { createRateLimiter } = require('../middleware/rateLimit');

const replyLimiter = createRateLimiter({
  windowMs: 60_000,
  max: 30,
  keyGenerator: (req) => `reply:${req.userId || req.ip}`,
  message: 'Too many replies. Please wait a minute and try again.',
});

router.use(authMiddleware);

router.get('/conversations', messageController.conversations);
const attachmentUpload = multer({
  storage: multer.memoryStorage(),
  limits: { files: 5, fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, callback) => {
    const allowed = new Set(['.pdf', '.png', '.jpg', '.jpeg', '.doc', '.docx', '.xls', '.xlsx', '.csv', '.txt']);
    const extension = require('path').extname(file.originalname || '').toLowerCase();
    if (!allowed.has(extension)) return callback(new Error('Unsupported attachment type.'));
    callback(null, true);
  },
});
router.post('/reply', replyLimiter, attachmentUpload.array('attachments', 5), messageController.sendReply);

module.exports = router;
