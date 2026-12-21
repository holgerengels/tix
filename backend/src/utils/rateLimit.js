/**
 * Lightweight sliding-window in-memory rate limiter (zero external dependencies).
 * Protects authentication endpoints against brute-force and password-spraying attacks.
 */
function createRateLimiter({ windowMs = 15 * 60 * 1000, max = 15, keyGenerator, message = 'Too many requests, please try again later.' } = {}) {
    const hits = new Map(); // key -> number[] (timestamps in ms)

    // Periodic cleanup of stale keys to keep memory bounded
    const cleanupInterval = setInterval(() => {
        const cutoff = Date.now() - windowMs;
        for (const [key, timestamps] of hits.entries()) {
            const recent = timestamps.filter(ts => ts > cutoff);
            if (recent.length === 0) {
                hits.delete(key);
            } else {
                hits.set(key, recent);
            }
        }
    }, Math.min(windowMs, 5 * 60 * 1000));
    if (typeof cleanupInterval.unref === 'function') {
        cleanupInterval.unref();
    }

    const middleware = (req, res, next) => {
        if (process.env.NODE_ENV === 'test' && process.env.ENABLE_RATE_LIMIT !== 'true') {
            return next();
        }

        const now = Date.now();
        const cutoff = now - windowMs;
        const key = keyGenerator ? keyGenerator(req) : (req.ip || req.socket?.remoteAddress || 'unknown');

        const timestamps = (hits.get(key) || []).filter(ts => ts > cutoff);
        if (timestamps.length >= max) {
            const retryAfterSec = Math.max(1, Math.ceil((timestamps[0] + windowMs - now) / 1000));
            res.set('Retry-After', String(retryAfterSec));
            return res.status(429).json({ message });
        }

        timestamps.push(now);
        hits.set(key, timestamps);
        next();
    };

    middleware.reset = () => hits.clear();
    return middleware;
}

module.exports = { createRateLimiter };
