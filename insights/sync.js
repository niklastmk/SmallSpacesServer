// What the team's sync tool may ask: the crash issues as a list, and marking
// them fixed or open. The tool keeps the Bug Reports board and the crash
// issues in step.
//
//   GET  /api/sync/v1/crashes          every crash issue with its numbers
//   POST /api/sync/v1/crashes/status   { ids: ['SS-12'], status: 'fixed' | 'open' }
//
// Access is a key of its own, INSIGHTS_SYNC_KEY, sent as `x-sync-key`. It opens
// these two routes and nothing else; the admin key does not open them. Without
// a key of at least 32 characters in the environment both routes answer 404.
const crypto = require('crypto');

const ASK_MS = 28 * 1000;
const MIN_KEY_LENGTH = 32;

const digest = (text) => crypto.createHash('sha256').update(String(text)).digest();

function requireSyncKey(req, res, next) {
    const expected = process.env.INSIGHTS_SYNC_KEY;
    if (typeof expected !== 'string' || expected.length < MIN_KEY_LENGTH) return res.status(404).json({ error: 'not_found' });
    const sent = req.headers['x-sync-key'];
    if (typeof sent !== 'string' || !crypto.timingSafeEqual(digest(sent), digest(expected))) return res.status(401).json({ error: 'invalid_key' });
    res.set('Cache-Control', 'no-store');
    next();
}

const STATUS_OF = { invalid: 400, not_found: 404, conflict: 409, no_database: 503 };

function register(app, options) {
    const { clientIp, rateLimit, ask, log } = options;

    // Wrong keys only, per address.
    const limiter = rateLimit({
        windowMs: 15 * 60 * 1000,
        max: 10,
        standardHeaders: true,
        legacyHeaders: false,
        keyGenerator: clientIp,
        validate: { xForwardedForHeader: false },
        requestWasSuccessful: (req, res) => res.statusCode !== 401,
        skipSuccessfulRequests: true,
        message: { error: 'too_many_attempts' }
    });

    const answer = (question) => async (req, res) => {
        try {
            res.json(await question(req));
        } catch (error) {
            const status = STATUS_OF[error.code] || 503;
            if (status === 503) log.error('Insights sync failed:', error.message);
            res.status(status).json({ error: error.code || 'unavailable', detail: String(error.message || error).slice(0, 300) });
        }
    };

    // ?together=12.14,20.21.22  also counts the players of several issues as one.
    app.get('/api/sync/v1/crashes', limiter, requireSyncKey, answer(async (req) => {
        const together = typeof req.query.together === 'string' ? req.query.together.slice(0, 4000) : '';
        return (await ask('card', { card: 'sync.crashes', params: { together } }, ASK_MS)).data;
    }));

    app.post('/api/sync/v1/crashes/status', limiter, requireSyncKey, answer((req) => {
        const { ids, status } = req.body && typeof req.body === 'object' ? req.body : {};
        return ask('action', { action: 'sync.crash_status', body: { ids, status } }, ASK_MS);
    }));
}

module.exports = { register };
