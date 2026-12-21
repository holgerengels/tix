const express = require('express');
const cors = require('cors');
const bodyParser = require('body-parser');
const connectDB = require('./db');
const { settings } = require('./settings');
const routes = require('./routes');
const attachments = require('./attachments');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', settings.server?.trustProxy ?? 'loopback, linklocal, uniquelocal');
const PORT = process.env.PORT || 3000;

// Middleware
app.use(cors());

// Security headers & Content-Security-Policy (mitigates XSS / clickjacking / MIME sniffing)
app.use((req, res, next) => {
    res.setHeader(
        'Content-Security-Policy',
        [
            "default-src 'self'",
            "script-src 'self' 'unsafe-eval'",
            "style-src 'self' 'unsafe-inline'",
            "img-src 'self' data: blob: https://cdn.jsdelivr.net",
            "font-src 'self' data:",
            "connect-src 'self' https://cdn.jsdelivr.net",
            "object-src 'none'",
            "base-uri 'self'",
            "frame-ancestors 'self'"
        ].join('; ')
    );
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'same-origin');
    next();
});

// Skip JSON body parsing for attachment upload route (needs raw streaming)
app.use((req, res, next) => {
    if (req.path === '/api/attachments' && req.method === 'POST') {
        return next();
    }
    bodyParser.json()(req, res, next);
});

// DB
connectDB();

// Serve Static Frontend (for Docker/Production)
const path = require('path');

// Service worker and HTML entry point must never be cached by the browser
app.use((req, res, next) => {
    if (req.path === '/sw.js' || req.path === '/' || req.path.endsWith('.html')) {
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    }
    next();
});

app.use(express.static(path.join(__dirname, '../public'), {
    setHeaders: (res, filePath) => {
        if (filePath.endsWith('.html') || filePath.endsWith('sw.js')) {
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        }
    }
}));

// Routes
app.use('/api', attachments);
app.use('/api', routes);

// SPA Catch-All
app.get('*', (req, res) => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.sendFile(path.join(__dirname, '../public', 'index.html'));
});

// Central error handler (N1): never leak stacktraces or internal file paths to clients
app.use((err, req, res, next) => {
    if (res.headersSent) {
        return next(err);
    }
    if (err && (err.type === 'entity.parse.failed' || (err instanceof SyntaxError && err.status === 400 && 'body' in err))) {
        return res.status(400).json({ message: 'Ungültiges JSON-Format' });
    }
    const status = (err && Number.isInteger(err.status) && err.status >= 400 && err.status < 500) ? err.status : 500;
    console.error('[Server] Unhandled request error:', err?.message || err);
    return res.status(status).json({ message: status === 500 ? 'Internal Server Error' : 'Bad Request' });
});

// Start Server
if (require.main === module) {
    process.on('unhandledRejection', (reason) => {
        console.error('❌ [Server] Unhandled Promise Rejection:', reason?.message || reason);
    });

    process.on('uncaughtException', (err) => {
        console.error('❌ [Server] Uncaught Exception:', err?.message || err);
    });

    app.listen(PORT, () => {
        console.log(`Server running on port ${PORT}`);

        // Start Background Jobs via Unified Scheduler
        const { startScheduler } = require('./scheduler');
        startScheduler();

        // Initialize Web Push Keys
        const { initWebPush } = require('./utils/push');
        initWebPush();
    });
}

module.exports = app;
