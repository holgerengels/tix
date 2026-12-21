const express = require('express');
const router = express.Router();
const { login, verifyToken } = require('./auth');
const Ticket = require('./models/ticket');
const Counter = require('./models/counter');
const Comment = require('./models/comment');
const Log = require('./models/log');
const Subscription = require('./models/subscription');
const User = require('./models/user');
const workflowEngine = require('./workflow');
const { canComment, canDelete, canReadTicket, matchesActionGroups } = require('./workflow');
const mongoose = require('mongoose');
const crypto = require('crypto');
const vm = require('vm');
const { runBotsForTicket } = require('./bots');
const { evaluateTemplate, computeSummary, sanitizeSingleLine, sanitizeTicketInput, mergeWorkflowFields, filterWritableFields, getBackendDisplayName, seedUserDisplayName } = require('./validation');
const { createRateLimiter } = require('./utils/rateLimit');

const escapeRegex = (str) => String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const asString = (val) => (typeof val === 'string' ? val : '');
const asStringArray = (val) => (
    Array.isArray(val)
        ? val.filter(v => typeof v === 'string' && v.length > 0)
        : (typeof val === 'string' && val.length > 0 ? [val] : [])
);

const loginRateLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 15,
    keyGenerator: (req) => {
        const ip = req.ip || req.socket?.remoteAddress || 'unknown';
        const uname = typeof req.body?.username === 'string' ? req.body.username.trim().toLowerCase() : '';
        return `${ip}:${uname}`;
    },
    message: 'Zu viele Anmeldeversuche. Bitte später erneut versuchen.'
});

const refreshRateLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 30,
    keyGenerator: (req) => {
        const ip = req.ip || req.socket?.remoteAddress || 'unknown';
        const token = typeof req.body?.refreshToken === 'string' ? req.body.refreshToken : '';
        const tokenHash = token ? crypto.createHash('sha256').update(token).digest('hex').slice(0, 16) : 'missing';
        return `${ip}:${tokenHash}`;
    },
    message: 'Zu viele Token-Anfragen. Bitte später erneut versuchen.'
});

/**
 * Validates Web Push subscription endpoint URLs to prevent SSRF against internal/private network services.
 */
function isValidPushEndpoint(endpoint) {
    if (typeof endpoint !== 'string' || endpoint.length === 0 || endpoint.length > 2048) {
        return false;
    }
    let parsed;
    try {
        parsed = new URL(endpoint);
    } catch (_) {
        return false;
    }
    if (parsed.protocol !== 'https:') return false;
    const host = (parsed.hostname || '').toLowerCase();
    if (!host) return false;
    if (
        host === 'localhost' ||
        host === '::1' ||
        host === '[::1]' ||
        host.endsWith('.local') ||
        host.endsWith('.internal') ||
        host.endsWith('.localhost') ||
        !host.includes('.')
    ) {
        return false;
    }
    // Block IPv4 private, loopback, link-local, and CGNAT ranges
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
        const parts = host.split('.').map(Number);
        const [a, b] = parts;
        if (
            a === 0 ||
            a === 10 ||
            a === 127 ||
            (a === 169 && b === 254) ||
            (a === 172 && b >= 16 && b <= 31) ||
            (a === 192 && b === 168) ||
            (a === 100 && b >= 64 && b <= 127)
        ) {
            return false;
        }
    }
    // Block IPv6 literals (typically internal/link-local/ULA)
    if (host.startsWith('[') || host.includes(':')) {
        return false;
    }
    return true;
}

// State the predecessor is moved to on reopen. It must not offer a reopen action itself,
// which prevents reopening the same ticket twice.
const REOPEN_STATE = 'geschlossen.wiedereröffnet';
// Log entry written to the predecessor on reopen. It must never be undone,
// otherwise the predecessor would be reopenable again while its copy exists.
const REOPEN_LOG_PREFIX = 'Wiedereröffnet als';

// Log entries that can never be undone: ticket creation and the reopen entry on the predecessor.
const isUndoBlocked = (log) => {
    const action = (log.action || '').trim();
    return action.startsWith('Ticket erstellt') || action.startsWith(REOPEN_LOG_PREFIX);
};

// Closed tickets (geschlossen.*) are final: no comments, only a configured reopen action.
const isClosedState = (state) => typeof state === 'string' && state.startsWith('geschlossen.');

// Returns the first action marked with `reopen` that is available in the ticket's current state.
const findReopenAction = (ticket) => {
    const wf = workflowEngine.getWorkflowForType(ticket.type);
    if (!wf || !Array.isArray(wf.workflow)) return null;
    for (const block of wf.workflow.filter(b => (b.states || []).includes(ticket.state))) {
        const action = (block.actions || []).find(a => a.link === 'reopen' || a.reopen);
        if (action) return action;
    }
    return null;
};

// Fields that must never be taken over from the client payload when creating a ticket.
const PROTECTED_CREATE_FIELDS = [
    '_id', '__v', 'id', 'type', 'state', 'creator', 'created', 'updated',
    'links', 'starredBy', 'summary', 'reopenOf', 'subTickets', 'relatedTickets',
    '__proto__', 'constructor', 'prototype'
];
// System/relation fields that must never be overwritten via action formData.
const PROTECTED_ACTION_FIELDS = new Set([
    '_id', '__v', 'id', 'type', 'state', 'creator', 'created', 'updated',
    'summary', 'links', 'starredBy', 'parentTicket', 'subTickets', 'relatedTickets',
    '__proto__', 'constructor', 'prototype'
]);
// Additional fields that are not copied into a reopened ticket (re-triage, fresh hierarchy).
// Keep in sync with REOPEN_EXCLUDED_FIELDS in frontend/src/views/NewTicketView.vue.
const REOPEN_EXCLUDED_FIELDS = ['state', 'assignee', 'assigned', 'parentTicket'];

/**
 * Verifies that any newly attached GridFS fileIds in `newAttachments` (i.e. not already
 * present on `existingAttachments`) actually exist in GridFS and were uploaded by `user`
 * (or `user` is Administration). Prevents IDOR/hijacking of foreign attachments.
 */
async function verifyAttachmentOwnership(newAttachments, existingAttachments, user) {
    if (newAttachments === undefined || newAttachments === null) return true;
    if (!Array.isArray(newAttachments)) return false;

    const existingIds = new Set(
        (Array.isArray(existingAttachments) ? existingAttachments : [])
            .map(a => (a && a.fileId ? String(a.fileId) : null))
            .filter(Boolean)
    );

    const addedIds = [];
    for (const item of newAttachments) {
        if (!item || typeof item !== 'object' || typeof item.fileId !== 'string' || !item.fileId) {
            return false;
        }
        if (!existingIds.has(item.fileId)) {
            addedIds.push(item.fileId);
        }
    }

    if (addedIds.length === 0) return true;
    if (workflowEngine.isAdmin(user.groups)) return true;

    const filesCollection = mongoose.connection.db?.collection('attachments.files');
    if (!filesCollection) return false;

    const uniqueAddedIds = [...new Set(addedIds)];
    const objectIds = [];
    for (const id of uniqueAddedIds) {
        if (!mongoose.isValidObjectId(id)) return false;
        objectIds.push(new mongoose.Types.ObjectId(id));
    }

    const files = await filesCollection.find(
        { _id: { $in: objectIds } },
        { projection: { _id: 1, 'metadata.uploadedBy': 1 } }
    ).toArray();

    if (files.length !== uniqueAddedIds.length) return false;
    const username = (user.username || '').toLowerCase();
    return files.every(f => (f.metadata?.uploadedBy || '').toLowerCase() === username);
}

function sanitizeSubscriptionFilter(rawFilter) {
    if (!rawFilter || typeof rawFilter !== 'object' || Array.isArray(rawFilter)) {
        return null;
    }
    const clean = {};
    const toStringOrArray = (val) => {
        if (typeof val === 'string') return val;
        if (Array.isArray(val) && val.every(v => typeof v === 'string')) return val;
        return null;
    };

    if (rawFilter.type !== undefined) {
        const v = toStringOrArray(rawFilter.type);
        if (v === null) return null;
        clean.type = v;
    }
    if (rawFilter.states !== undefined) {
        const v = toStringOrArray(rawFilter.states);
        if (v === null) return null;
        clean.states = Array.isArray(v) ? v : [v];
    }
    if (rawFilter.badges !== undefined) {
        const v = toStringOrArray(rawFilter.badges);
        if (v === null) return null;
        clean.badges = Array.isArray(v) ? v : [v];
    }
    if (rawFilter.creator !== undefined) {
        if (typeof rawFilter.creator !== 'string') return null;
        clean.creator = rawFilter.creator;
    }
    if (rawFilter.assignee !== undefined) {
        if (typeof rawFilter.assignee !== 'string') return null;
        clean.assignee = rawFilter.assignee;
    }
    if (rawFilter.assignmentType !== undefined) {
        if (rawFilter.assignmentType !== 'personal' && rawFilter.assignmentType !== 'group' && rawFilter.assignmentType !== '') {
            return null;
        }
        if (rawFilter.assignmentType) clean.assignmentType = rawFilter.assignmentType;
    }
    return clean;
}

/**
 * Attaches `relatedTickets` to each ticket (plain objects):
 *   [{ id, type, state, title?, linkType, direction: 'out' | 'in' }]
 * Outgoing links are stored on the ticket itself, incoming links are derived
 * from other tickets referencing it via `links.ticket`.
 * `title` is only exposed if `user` has read access to the related ticket.
 */
const attachRelatedTickets = async (tickets, ticketIds, user = null) => {
    const projection = { id: 1, type: 1, state: 1, title: 1, creator: 1, assignee: 1, links: 1 };
    const outgoingIds = [...new Set(tickets.flatMap(t => (t.links || []).map(l => l.ticket)))];

    const [targets, referencing] = await Promise.all([
        outgoingIds.length > 0 ? Ticket.find({ id: { $in: outgoingIds } }, projection).lean() : [],
        Ticket.find({ 'links.ticket': { $in: ticketIds } }, projection).lean()
    ]);
    const targetsById = Object.fromEntries(targets.map(t => [t.id, t]));
    const summarize = (t, linkType, direction) => {
        const readable = !user || canReadTicket(t, user);
        return readable
            ? { id: t.id, type: t.type, state: t.state, title: t.title, linkType, direction }
            : { id: t.id, type: t.type, state: t.state, linkType, direction };
    };

    tickets.forEach(t => {
        const related = [];
        (t.links || []).forEach(l => {
            const target = targetsById[l.ticket];
            related.push(target ? summarize(target, l.type, 'out') : { id: l.ticket, linkType: l.type, direction: 'out' });
        });
        referencing.forEach(src => {
            (src.links || []).filter(l => l.ticket === t.id).forEach(l => related.push(summarize(src, l.type, 'in')));
        });
        if (related.length > 0) t.relatedTickets = related;
    });
};

// Auth
router.post('/login', loginRateLimiter, async (req, res) => {
    const { username, password, isPwa } = req.body || {};
    if (typeof username !== 'string' || typeof password !== 'string' || !username.trim() || password.length === 0) {
        return res.status(401).json({ message: 'Invalid credentials' });
    }
    try {
        const result = await login(username, password, isPwa);
        if (result) res.json(result);
        else res.status(401).json({ message: 'Invalid credentials' });
    } catch (err) {
        console.error('Login error:', err);
        res.status(500).json({ message: 'Internal Server Error' });
    }
});

router.post('/refresh', refreshRateLimiter, async (req, res) => {
    try {
        const { refreshToken } = req.body || {};
        if (typeof refreshToken !== 'string' || !refreshToken) return res.status(400).json({ message: 'Refresh token required' });

        const { refreshAccessToken } = require('./auth');
        const result = await refreshAccessToken(refreshToken);
        if (result) {
            res.json(result);
        } else {
            res.status(401).json({ message: 'Invalid or expired refresh token' });
        }
    } catch (err) {
        console.error('Refresh token error:', err);
        res.status(500).json({ message: 'Internal Server Error' });
    }
});


router.post('/extend', verifyToken, (req, res) => {
    const { extendAccessToken } = require('./auth');
    const result = extendAccessToken(req.user.username, req.user.groups, req.user.sessionStart);
    if (!result) {
        return res.status(401).json({ message: 'Session extension limit reached; please re-authenticate' });
    }
    res.json(result);
});

router.get('/groups', verifyToken, async (req, res) => {
    try {
        const { getGroups } = require('./auth');
        res.json(await getGroups());
    } catch (err) {
        console.error('Error fetching groups:', err);
        res.status(500).json({ message: 'Internal Server Error' });
    }
});

router.get('/users', verifyToken, async (req, res) => {
    try {
        const { getUsers } = require('./auth');
        // Expecting comma separated groups in query: ?groups=Lehrkräfte,Admin
        const groups = typeof req.query.groups === 'string'
            ? req.query.groups.split(',').filter(g => g.trim())
            : [];
        // Restrict uncached LDAP forceFetch to administrators to prevent LDAP DoS
        const forceFetch = req.query.forceFetch === 'true' && workflowEngine.isAdmin(req.user.groups);
        res.json(await getUsers(groups, forceFetch));
    } catch (err) {
        console.error('Error fetching users:', err);
        res.status(500).json({ message: 'Internal Server Error' });
    }
});

router.get('/users/:username', verifyToken, async (req, res) => {
    try {
        const { getUser } = require('./auth');
        const user = await getUser(req.params.username);
        // Only return username and displayName — no groups for security
        res.json({ username: user.username, displayName: user.displayName });
    } catch (err) {
        console.error('Error fetching user:', err);
        res.status(500).json({ message: 'Internal Server Error' });
    }
});

// Config
router.get('/config', verifyToken, (req, res) => {
    res.json(workflowEngine.getWorkflows());
});

router.post('/config/reload', verifyToken, (req, res) => {
    if (!workflowEngine.isAdmin(req.user.groups)) {
        return res.status(403).json({ message: 'Admin access required' });
    }
    try {
        workflowEngine.loadWorkflows();
        res.json({ message: 'Workflows reloaded' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.get('/config/status', verifyToken, (req, res) => {
    const { isDevMode } = require('./auth');
    res.json({ devmode: isDevMode() });
});

router.get('/settings', verifyToken, async (req, res) => {
    try {
        const { getUserSettings } = require('./auth');
        const settings = await getUserSettings(req.user.username);
        res.json(settings);
    } catch (err) {
        console.error('Error fetching settings:', err);
        res.status(500).json({ error: err.message });
    }
});

router.post('/settings', verifyToken, async (req, res) => {
    try {
        const { updateUserSettings } = require('./auth');
        await updateUserSettings(req.user.username, req.body);
        res.json({ message: 'Settings saved' });
    } catch (err) {
        if (err.statusCode === 400 || err.isValidationError) {
            return res.status(400).json({ error: err.message });
        }
        console.error('Error saving settings:', err);
        res.status(500).json({ error: err.message });
    }
});

router.get('/settings/filters', verifyToken, async (req, res) => {
    try {
        const User = require('./models/user');
        const user = await User.findOne({ username: req.user.username.toLowerCase() });
        res.json(user && user.savedFilters ? user.savedFilters : {});
    } catch (err) {
        console.error('Error fetching saved filters:', err);
        res.status(500).json({ error: err.message });
    }
});

router.post('/settings/filters', verifyToken, async (req, res) => {
    try {
        const User = require('./models/user');
        await User.findOneAndUpdate(
            { username: req.user.username.toLowerCase() },
            { $set: { savedFilters: req.body } },
            { upsert: true }
        );
        res.json({ message: 'Saved filters updated' });
    } catch (err) {
        console.error('Error updating saved filters:', err);
        res.status(500).json({ error: err.message });
    }
});

// Substitutes Management
router.get('/substitutes', verifyToken, async (req, res) => {
    try {
        if (!req.user.groups.includes('Administration')) {
            return res.status(403).json({ message: 'Admin access required' });
        }
        const usersWithSubstitutes = await User.find(
            { substitutedBy: { $exists: true, $ne: [] } },
            { username: 1, displayName: 1, substitutedBy: 1, groups: 1 }
        );
        res.json(usersWithSubstitutes);
    } catch (err) {
        console.error('Error fetching substitutes:', err);
        res.status(500).json({ error: err.message });
    }
});

router.put('/users/:username/substitutes', verifyToken, async (req, res) => {
    try {
        const targetUsername = req.params.username.toLowerCase();
        // Only admins or the user themselves can set substitutes
        if (!req.user.groups.includes('Administration') && req.user.username !== targetUsername) {
            return res.status(403).json({ message: 'Not authorized' });
        }
        const { substitutedBy } = req.body || {};
        if (!Array.isArray(substitutedBy) || !substitutedBy.every(u => typeof u === 'string')) {
            return res.status(400).json({ message: 'substitutedBy must be an array of usernames' });
        }
        await User.findOneAndUpdate(
            { username: targetUsername },
            { $set: { substitutedBy: substitutedBy.map(u => u.trim().toLowerCase()).filter(Boolean) } },
            { upsert: true }
        );
        res.json({ message: 'Substitutes updated' });
    } catch (err) {
        console.error('Error updating substitutes:', err);
        res.status(500).json({ error: err.message });
    }
});

// Config Docs
router.get('/config/:type/doc', verifyToken, async (req, res) => {
    try {
        const typeStr = req.params.type;
        const allWorkflows = workflowEngine.getWorkflows();
        const wf = allWorkflows[typeStr];

        let mdPath = null;
        const fs = require('fs');
        const path = require('path');
        const configDir = path.join(__dirname, '../../config');

        if (wf && wf.file) {
            const baseName = wf.file.replace('.json', '');
            mdPath = path.join(configDir, `${baseName}.md`);
        }

        if (!mdPath || !fs.existsSync(mdPath)) {
            mdPath = path.join(configDir, 'default.md');
        }

        if (fs.existsSync(mdPath)) {
            const content = fs.readFileSync(mdPath, 'utf8');
            res.send(content);
        } else {
            res.send('Keine Dokumentation verfügbar.');
        }

    } catch (err) {
        console.error('Error fetching doc:', err);
        res.status(500).json({ error: err.message });
    }
});

// Tickets
router.get('/tickets', verifyToken, async (req, res) => {
    try {
    const { filter, type, status, action, creator, assignee, dateFrom, dateTo, badge, assignmentType, search } = req.query; // 'my', 'assigned', 'all' AND granular filters
    const user = req.user;
    const userGroups = user.groups || [];

    let baseQuery = {};

    // 1. Base Filter (Access Control)
    if (filter === 'my') {
        baseQuery.creator = user.username;
    } else if (filter === 'assigned') {
        const conditions = [];
        const allWorkflows = workflowEngine.getWorkflows();
        Object.values(allWorkflows).forEach(wf => {
            if (wf.workflow) {
                wf.workflow.forEach(state => {
                    const releavantActions = (state.actions || []).filter(act => {
                        if (act.optional) return false;
                        const groups = act.groups || [];
                        const hasGroupAccess = groups.some(g => userGroups.includes(g));
                        const hasCreatorAccess = groups.includes('@creator');
                        const hasAssigneeAccess = groups.includes('@assignee');
                        return hasGroupAccess || hasCreatorAccess || hasAssigneeAccess;
                    });

                    if (releavantActions.length > 0) {
                        const condition = { type: wf.type, state: { $in: state.states } };
                        if (releavantActions.some(a => (a.groups || []).some(g => userGroups.includes(g)))) {
                            conditions.push(condition);
                        }
                        else if (releavantActions.some(a => (a.groups || []).includes('@assignee'))) {
                            conditions.push({ ...condition, assignee: user.username });
                        }
                        else if (releavantActions.some(a => (a.groups || []).includes('@creator'))) {
                            conditions.push({ ...condition, creator: user.username });
                        }
                    }
                });
            }
        });

        if (conditions.length > 0) baseQuery.$or = conditions;
        else baseQuery = { _id: null }; // No access

    } else if (filter === 'starred') {
        baseQuery.starredBy = user.username;
        if (!userGroups.includes('Administration')) {
            const conditions = [];
            const allWorkflows = workflowEngine.getWorkflows();
            Object.values(allWorkflows).forEach(wf => {
                if (workflowEngine.canRead(wf.type, userGroups)) {
                    conditions.push({ type: wf.type });
                }
            });

            const accessOr = [];
            if (conditions.length > 0) accessOr.push(...conditions);
            accessOr.push({ creator: user.username });
            accessOr.push({ assignee: user.username });
            // starredBy is only a bookmark, it grants no read access

            baseQuery.$or = accessOr;
        }

    } else if (filter === 'admin') {
        if (!userGroups.includes('Administration')) {
            return res.status(403).json({ message: 'Admin access required' });
        }
        // Dedicated admin filter bypasses workflow restrictions entirely
        if (baseQuery.$or) delete baseQuery.$or;

    } else {
        // Default ('all', empty, or any unknown filter value): strictly enforce read access control
        if (userGroups.includes('Administration')) {
            // Administrators have global read access to all tickets
        } else {
            const conditions = [];
            const allWorkflows = workflowEngine.getWorkflows();
            Object.values(allWorkflows).forEach(wf => {
                if (workflowEngine.canRead(wf.type, userGroups)) {
                    conditions.push({ type: wf.type });
                }
            });

            const accessOr = [];
            if (conditions.length > 0) accessOr.push(...conditions);
            accessOr.push({ creator: user.username });
            accessOr.push({ assignee: user.username });

            baseQuery.$or = accessOr;
        }
    }

    // 2. Granular Filters (Applied on top of Base Query)
    let finalQuery = { ...baseQuery };

    // 2. Granular Filters
    const sensitiveFilters = [];

    const types = asStringArray(type);
    if (types.length > 0) {
        sensitiveFilters.push({ type: { $in: types } });
    }
    const statuses = asStringArray(status);
    if (statuses.length > 0) {
        const exactStates = [];
        const regexConditions = [];

        statuses.forEach(s => {
            if (s.endsWith('.*')) {
                const prefix = escapeRegex(s.slice(0, -2));
                regexConditions.push({ state: { $regex: `^${prefix}`, $options: 'i' } });
            } else if (s) {
                exactStates.push(s);
            }
        });

        const orClauses = [];
        if (exactStates.length === 1) {
            orClauses.push({ state: exactStates[0] });
        } else if (exactStates.length > 1) {
            orClauses.push({ state: { $in: exactStates } });
        }
        if (regexConditions.length > 0) {
            orClauses.push(...regexConditions);
        }

        if (orClauses.length === 1) {
            sensitiveFilters.push(orClauses[0]);
        } else if (orClauses.length > 1) {
            sensitiveFilters.push({ $or: orClauses });
        }
    }
    const actionStr = asString(action);
    if (actionStr) {
        const escapedAction = escapeRegex(actionStr);
        const actionRegex = new RegExp(escapedAction, 'i');
        const allWorkflows = workflowEngine.getWorkflows();
        const statesByType = {};

        Object.values(allWorkflows).forEach(wf => {
            if (wf.workflow) {
                wf.workflow.forEach(stateBlock => {
                    const hasAction = (stateBlock.actions || []).some(a => {
                        const matchesName = (a.name && actionRegex.test(a.name)) || (a.label && actionRegex.test(a.label));
                        if (!matchesName) return false;
                        if (filter === 'assigned') {
                            if (a.optional) return false;
                            const userGroups = user.groups || [];
                            const hasGroupAccess = (a.groups || []).some(g => userGroups.includes(g));
                            const hasCreatorAccess = (a.groups || []).includes('@creator');
                            const hasAssigneeAccess = (a.groups || []).includes('@assignee');
                            if (!hasGroupAccess && !hasCreatorAccess && !hasAssigneeAccess) return false;
                        }
                        return true;
                    });
                    if (hasAction && stateBlock.states && stateBlock.states.length > 0) {
                        if (!statesByType[wf.type]) {
                            statesByType[wf.type] = new Set();
                        }
                        stateBlock.states.forEach(s => statesByType[wf.type].add(s));
                    }
                });
            }
        });

        const actionConditions = Object.entries(statesByType).map(([wfType, stateSet]) => ({
            type: wfType,
            state: { $in: Array.from(stateSet) }
        }));

        if (actionConditions.length > 0) {
            sensitiveFilters.push({ $or: actionConditions });
        } else {
            sensitiveFilters.push({ _id: null });
        }
    }
    let cachedAllUsers = null;
    const loadAllUsers = async () => {
        if (!cachedAllUsers) {
            const { getUsers } = require('./auth');
            cachedAllUsers = await getUsers();
        }
        return cachedAllUsers;
    };

    const creatorStr = asString(creator);
    if (creatorStr) {
        const escapedCreator = escapeRegex(creatorStr);
        try {
            const allUsers = await loadAllUsers();
            const searchRegex = new RegExp(escapedCreator, 'i');
            const matchedUsernames = allUsers
                .filter(u => searchRegex.test(u.username) || searchRegex.test(u.displayName))
                .map(u => u.username);

            if (matchedUsernames.length > 0) {
                sensitiveFilters.push({ creator: { $in: matchedUsernames } });
            } else {
                sensitiveFilters.push({ creator: '___NO_MATCH___' });
            }
        } catch (e) {
            sensitiveFilters.push({ creator: { $regex: escapedCreator, $options: 'i' } });
        }
    }
    const assigneeStr = asString(assignee);
    if (assigneeStr) {
        const escapedAssignee = escapeRegex(assigneeStr);
        try {
            const allUsers = await loadAllUsers();
            const searchRegex = new RegExp(escapedAssignee, 'i');
            const matchedUsernames = allUsers
                .filter(u => searchRegex.test(u.username) || searchRegex.test(u.displayName))
                .map(u => u.username);

            if (matchedUsernames.length > 0) {
                sensitiveFilters.push({ assignee: { $in: matchedUsernames } });
            } else {
                sensitiveFilters.push({ assignee: '___NO_MATCH___' });
            }
        } catch (e) {
            sensitiveFilters.push({ assignee: { $regex: escapedAssignee, $options: 'i' } });
        }
    }
    const idStr = asString(req.query.id);
    if (idStr) sensitiveFilters.push({ id: idStr }); // Exact match for ID (e.g. ABW-1)
    if (assignmentType === 'personal') sensitiveFilters.push({ assignee: user.username }); // Filter for purely personal assignment
    if (req.query.starred === 'true' || req.query.starred === true) sensitiveFilters.push({ starredBy: user.username });

    const dateFromStr = asString(dateFrom);
    const dateToStr = asString(dateTo);
    if (dateFromStr || dateToStr) {
        let dateQuery = {};
        if (dateFromStr) {
            const dFrom = new Date(dateFromStr);
            if (!isNaN(dFrom.getTime())) dateQuery.$gte = dFrom;
        }
        if (dateToStr) {
            const d = new Date(dateToStr);
            if (!isNaN(d.getTime())) {
                // Set time to end of day to include all tickets from that date
                d.setHours(23, 59, 59, 999);
                dateQuery.$lte = d;
            }
        }
        if (Object.keys(dateQuery).length > 0) {
            sensitiveFilters.push({ created: dateQuery });
        }
    }

    const badges = asStringArray(badge);
    if (badges.length > 0) {
        sensitiveFilters.push({ badges: { $in: badges } });
    }

    // Fulltext search across key fields
    const searchStr = asString(search);
    if (searchStr) {
        const escapedSearch = escapeRegex(searchStr);
        const searchConditions = [
            { title: { $regex: escapedSearch, $options: 'i' } },
            { id: { $regex: escapedSearch, $options: 'i' } },
            { description: { $regex: escapedSearch, $options: 'i' } },
            { creator: { $regex: escapedSearch, $options: 'i' } },
            { assignee: { $regex: escapedSearch, $options: 'i' } },
            { badges: { $regex: escapedSearch, $options: 'i' } },
            { summary: { $regex: escapedSearch, $options: 'i' } }
        ];

        // Also match by user display names
        try {
            const allUsers = await loadAllUsers();
            const searchRegex = new RegExp(escapedSearch, 'i');
            const matchedUsernames = allUsers
                .filter(u => searchRegex.test(u.displayName))
                .map(u => u.username);
            if (matchedUsernames.length > 0) {
                searchConditions.push({ creator: { $in: matchedUsernames } });
                searchConditions.push({ assignee: { $in: matchedUsernames } });
            }
        } catch (e) {
            // Ignore display name resolution errors
        }

        sensitiveFilters.push({ $or: searchConditions });
    }

    if (sensitiveFilters.length > 0) {
        if (Object.keys(baseQuery).length > 0) {
            finalQuery = {
                $and: [
                    baseQuery,
                    ...sensitiveFilters
                ]
            };
        } else if (sensitiveFilters.length === 1) {
            finalQuery = sensitiveFilters[0];
        } else {
            finalQuery = {
                $and: sensitiveFilters
            };
        }
    }

    const docTickets = await Ticket.find(finalQuery).sort({ created: -1 }).limit(200);
        const tickets = docTickets.map(t => t.toObject());

        // Load subtickets efficiently (filter details by read permission - M15)
        const ticketIds = tickets.map(t => t.id).filter(id => id);
        if (ticketIds.length > 0) {
            const allSubTickets = await Ticket.find({ parentTicket: { $in: ticketIds } }).lean();
            if (allSubTickets.length > 0) {
                const subTicketsByParent = {};
                allSubTickets.forEach(sub => {
                    if (!subTicketsByParent[sub.parentTicket]) subTicketsByParent[sub.parentTicket] = [];
                    const visibleSub = canReadTicket(sub, req.user)
                        ? sub
                        : { id: sub.id, type: sub.type, state: sub.state, parentTicket: sub.parentTicket };
                    subTicketsByParent[sub.parentTicket].push(visibleSub);
                });
                tickets.forEach(t => {
                    if (subTicketsByParent[t.id]) {
                        t.subTickets = subTicketsByParent[t.id];
                    }
                });
            }

            await attachRelatedTickets(tickets, ticketIds, req.user);
        }

        res.json(tickets);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.post('/tickets', verifyToken, async (req, res) => {
    try {
        const type = typeof req.body.type === 'string' && req.body.type.trim()
            ? req.body.type
            : (typeof req.body.typ === 'string' && req.body.typ.trim() ? req.body.typ : '');

        const wf = workflowEngine.getWorkflowForType(type);
        if (!wf) {
            return res.status(400).json({ message: 'Invalid or unknown ticket type' });
        }

        // Reopen: the new ticket is a copy of a closed predecessor. Permission is granted
        // by the predecessor's `reopen` action instead of the generic `create` access.
        let predecessor = null;
        let reopenAction = null;
        if (req.body.reopenOf) {
            if (typeof req.body.reopenOf !== 'string') {
                return res.status(400).json({ message: 'Invalid reopenOf parameter' });
            }
            predecessor = await Ticket.findOne({ id: req.body.reopenOf });
            if (!predecessor) {
                return res.status(400).json({ message: 'Ticket to reopen not found' });
            }
            if (predecessor.type !== type) {
                return res.status(400).json({ message: 'A reopened ticket must have the same type as its predecessor' });
            }
            reopenAction = findReopenAction(predecessor);
            if (!reopenAction) {
                return res.status(409).json({ message: `Ticket ${predecessor.id} kann im Status '${predecessor.state}' nicht wiedereröffnet werden.` });
            }
            if (!matchesActionGroups(reopenAction.groups, predecessor, req.user)) {
                return res.status(403).json({ message: 'Not authorized to reopen this ticket' });
            }
        }

        // Access Control
        if (!reopenAction && !workflowEngine.canCreate(type, req.user.groups || [])) {
            return res.status(403).json({ message: 'Not authorized to create tickets of this type' });
        }

        let validatedParentId;
        if (req.body.parentTicket !== undefined && req.body.parentTicket !== null && req.body.parentTicket !== '' && !reopenAction) {
            if (typeof req.body.parentTicket !== 'string') {
                return res.status(400).json({ message: 'Invalid parentTicket parameter' });
            }
            const cleanParentId = sanitizeSingleLine(req.body.parentTicket);
            const parent = await Ticket.findOne({ id: cleanParentId });
            if (!parent) {
                return res.status(400).json({ message: 'Parent ticket not found' });
            }
            const parentWf = workflowEngine.getWorkflowForType(parent.type);
            const parentMatchingBlocks = parentWf?.workflow?.filter(w => w.states.includes(parent.state)) || [];

            // Actions without groups allow everyone to create the subticket
            const allowed = parentMatchingBlocks.some(block => (block.actions || []).some(a =>
                a.subTickets && a.subTickets.includes(type) &&
                ((a.groups || []).length === 0 || matchesActionGroups(a.groups, parent, req.user))
            ));

            if (!allowed) {
                return res.status(400).json({ message: 'This ticket type is not allowed as a subticket for the given parent in its current state or you do not have permission' });
            }
            validatedParentId = parent.id;
        }

        const body = filterWritableFields(req.body, wf, {
            ticketContext: { ...req.body, id: undefined, state: undefined, type, creator: req.user.username },
            user: req.user
        });
        if (reopenAction) REOPEN_EXCLUDED_FIELDS.forEach(f => delete body[f]);

        // Validation
        const { validateTicket } = require('./validation');
        const validationResult = await validateTicket(body, wf, null, req.user, 'create');
        if (!validationResult.isValid) {
            return res.status(400).json({
                message: `Validation failed: ${validationResult.errors.join(', ')}`
            });
        }

        if (body.attachments !== undefined) {
            const existingAttachments = predecessor ? predecessor.attachments : [];
            const attachmentsAllowed = await verifyAttachmentOwnership(body.attachments, existingAttachments, req.user);
            if (!attachmentsAllowed) {
                return res.status(403).json({ message: 'Not authorized to attach one or more specified files' });
            }
        }

        // N7: Recompute hidden `computed` fields (e.g. Krankmeldung/Mahnverfahren title) server-side
        const effectiveCreator = reopenAction ? predecessor.creator : req.user.username;
        const hiddenComputed = (wf.fields || []).filter(f => f?.visible === false && typeof f.computed === 'string' && f.computed.includes('{{'));
        if (hiddenComputed.length > 0) {
            if (getBackendDisplayName(effectiveCreator) === effectiveCreator) {
                const allUsers = await require('./auth').getUsers().catch(() => []);
                const doc = allUsers.find(u => (u.username || '').toLowerCase() === String(effectiveCreator).toLowerCase());
                if (doc?.displayName) seedUserDisplayName(effectiveCreator, doc.displayName);
            }
            const computedCtx = { ...body, type, creator: effectiveCreator };
            for (const cf of hiddenComputed) {
                const derived = evaluateTemplate(cf.computed, computedCtx, req.user);
                if (typeof derived === 'string' && derived.trim()) body[cf.name] = sanitizeSingleLine(derived);
            }
        }

        const ticketData = {
            ...body,
            ...(validatedParentId ? { parentTicket: validatedParentId } : {}),
            type: type,
            title: body.title,
            description: body.description,
            creator: req.user.username,
            created: new Date(),
            state: 'offen.neu'
        };

        let predecessorBefore = null;
        if (reopenAction) {
            // The original creator keeps ownership (rights + notifications);
            // the reopening user follows the ticket via starredBy and is recorded
            // as creator of the 'follows' link.
            ticketData.creator = predecessor.creator;
            ticketData.starredBy = predecessor.creator !== req.user.username ? [req.user.username] : [];
            ticketData.links = [{ type: 'follows', ticket: predecessor.id, created: new Date(), creator: req.user.username }];

            // Atomically move the predecessor out of its reopenable state. A concurrent
            // second reopen fails here because the state no longer matches.
            predecessorBefore = predecessor.toObject();
            const claimed = await Ticket.findOneAndUpdate(
                { _id: predecessor._id, state: predecessor.state },
                { $set: { state: REOPEN_STATE } },
                { returnDocument: 'after' }
            );
            if (!claimed) {
                return res.status(409).json({ message: `Ticket ${predecessor.id} wurde bereits wiedereröffnet.` });
            }
            predecessor = claimed;
        }

        let newTicket;
        try {
            // Generate ID if abbreviation exists
            if (wf && wf.abbreviation) {
                try {
                    const counter = await Counter.findByIdAndUpdate(
                        wf.abbreviation,
                        { $inc: { seq: 1 } },
                        { returnDocument: 'after', upsert: true }
                    );
                    ticketData.id = `${wf.abbreviation}-${counter.seq}`;
                } catch (err) {
                    console.error('Error generating ticket ID:', err);
                    // Continue without ID or handle error? 
                    // Better to log and maybe fail if ID is critical, but for now let's proceed or maybe fallback?
                    // If ID is required by business logic, we should probably fail. 
                    // But schema didn't mark it required.
                }
            }

            newTicket = new Ticket(ticketData);
            newTicket.summary = computeSummary(newTicket, wf) || '';
            await newTicket.save();
        } catch (err) {
            // Roll back the predecessor's state if the copy could not be created
            if (predecessorBefore) {
                await Ticket.updateOne({ _id: predecessorBefore._id }, { $set: { state: predecessorBefore.state } });
            }
            throw err;
        }

        // Run bots immediately
        await runBotsForTicket(newTicket);

        // Log creation
        const log = new Log({
            ticket: newTicket._id,
            action: predecessor ? `Ticket erstellt (Wiedereröffnung von ${predecessor.id})` : 'Ticket erstellt',
            editor: req.user.username, // Changed from 'user' to 'editor' to match existing log structure
            timestamp: new Date(),
            dataAfter: newTicket.toObject() // Added dataAfter to match existing log structure
        });
        await log.save();

        if (predecessor) {
            await new Log({
                ticket: predecessor._id,
                action: `${REOPEN_LOG_PREFIX} ${newTicket.id}`,
                editor: req.user.username,
                timestamp: new Date(),
                dataBefore: predecessorBefore,
                dataAfter: predecessor.toObject()
            }).save();
        }

        res.status(201).json(newTicket);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.post('/tickets/:id/action', verifyToken, async (req, res) => {
    try {
        const { actionName, formData, formButtonName } = req.body || {};
        if (typeof actionName !== 'string' || !actionName.trim()) {
            return res.status(400).json({ message: 'Invalid action' });
        }

        if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ message: 'Ticket not found' });
        const ticket = await Ticket.findById(req.params.id);

        if (!ticket) return res.status(404).json({ message: 'Ticket not found' });

        const dataBefore = ticket.toObject();

        const wf = workflowEngine.getWorkflowForType(ticket.type);
        // Robustness fix: Handle if ticket.state doesn't match any workflow state (e.g. old data)
        const currentStates = wf.workflow.filter(s => s.states.includes(ticket.state));

        if (currentStates.length === 0) {
            console.log(`Debug: Invalid ticket state. Ticket: ${ticket.state}, Workflow States: ${wf.workflow.map(s => s.states.join(','))}`);
            // return res.status(400).json({ message: `Invalid ticket state: ${ticket.state}` });
        }

        // Search for the action in ALL matching state blocks
        let action = null;
        for (const stateBlock of currentStates) {
            const found = stateBlock.actions.find(a => a.name === actionName);
            if (found) {
                action = found;
                break;
            }
        }

        if (action && (action.link === 'reopen' || action.reopen)) {
            return res.status(400).json({ message: `Aktion '${actionName}' erzeugt ein neues Ticket und wird über POST /tickets mit 'reopenOf' ausgeführt.` });
        }

        if (!action) {
            // Check for generic 'edit' permission if action not found in state
            // This allows global actions like 'Bearbeiten' to work in any state
            // provided the user has 'edit' access.

            // Fix: Enforce that only explicit generic actions (like 'editieren') fall back to edit rights.
            // Invalid workflow transitions are strictly rejected.
            if (actionName !== 'editieren') {
                return res.status(400).json({ message: `Aktion '${actionName}' ist im aktuellen Status (${ticket.state}) nicht verfügbar.` });
            }

            // N24: Closed tickets (geschlossen.*) are final and cannot be edited (use reopen instead)
            if (isClosedState(ticket.state)) {
                return res.status(409).json({ message: 'Geschlossene Tickets können nicht bearbeitet werden.' });
            }

            const { canEdit } = require('./workflow');
            if (canEdit(ticket.type, req.user.groups)) {
                action = {
                    name: actionName,
                    groups: req.user.groups, // Implicitly allowed
                    script: '' // No state transition by default, just data update
                };
            } else {
                console.log(`Debug: Action not found. Requested: ${actionName}, Available in blocks: ${currentStates.map(block => block.actions.map(a => a.name).join(', ')).join(' | ')}`);
                return res.status(400).json({ message: 'Invalid action' });
            }
        }

        // Check permission
        if (!matchesActionGroups(action.groups, ticket, req.user)) return res.status(403).json({ message: 'Not authorized' });

        // Optimistic concurrency check (H6)
        const expectedVersion = req.body?.__v !== undefined ? req.body.__v : formData?.__v;
        if (expectedVersion !== undefined && expectedVersion !== null) {
            const parsedVersion = Number(expectedVersion);
            if (!Number.isInteger(parsedVersion) || parsedVersion !== (ticket.__v ?? 0)) {
                return res.status(409).json({
                    message: 'Das Ticket wurde zwischenzeitlich geändert. Bitte Seite neu laden.'
                });
            }
        }

        if (action.link === 'duplicate' || action.duplicate) {
            const { targetTicketId, comment, starTarget = true } = req.body || {};
            if (typeof targetTicketId !== 'string' || !targetTicketId.trim()) {
                return res.status(400).json({ message: 'Ziel-Ticket fehlt.' });
            }

            const target = await Ticket.findOne({ id: targetTicketId });
            if (!target) {
                return res.status(404).json({ message: `Ziel-Ticket ${targetTicketId} nicht gefunden.` });
            }

            if (target.id === ticket.id) {
                return res.status(400).json({ message: 'Ein Ticket kann nicht Duplikat von sich selbst sein.' });
            }

            if (!canReadTicket(target, req.user)) {
                return res.status(403).json({ message: 'Keine Leseberechtigung für das Ziel-Ticket.' });
            }

            const dataBefore = ticket.toObject();

            ticket.state = 'geschlossen.redundant';
            if (!Array.isArray(ticket.links)) {
                ticket.links = [];
            }
            if (!ticket.links.some(l => l.type === 'duplicates' && l.ticket === target.id)) {
                ticket.links.push({
                    type: 'duplicates',
                    ticket: target.id,
                    created: new Date(),
                    creator: req.user.username
                });
            }
            ticket.markModified('links');

            const currentWfForSummary = workflowEngine.getWorkflowForType(ticket.type);
            const newSummary = computeSummary(ticket, currentWfForSummary);
            if (newSummary !== undefined) ticket.summary = newSummary;

            ticket.increment();
            await ticket.save();

            // Optional comment on duplicate
            if (comment && typeof comment === 'string' && comment.trim()) {
                await new Comment({
                    ticket: ticket._id,
                    text: comment.trim(),
                    creator: req.user.username,
                    created: new Date()
                }).save();
            }

            // Star target ticket for creator if requested
            if (starTarget && ticket.creator) {
                await Ticket.findByIdAndUpdate(
                    target._id,
                    { $addToSet: { starredBy: ticket.creator } }
                );
            }

            // Log on duplicate ticket
            await new Log({
                ticket: ticket._id,
                editor: req.user.username,
                action: `${actionName} (${target.id})`,
                dataBefore: dataBefore,
                dataAfter: ticket.toObject()
            }).save();

            // Log on target ticket
            await new Log({
                ticket: target._id,
                editor: req.user.username,
                action: `Ticket ${ticket.id} als Duplikat markiert`,
                timestamp: new Date()
            }).save();

            // Trigger bots
            await runBotsForTicket(ticket);

            const responseObj = ticket.toObject();
            await attachRelatedTickets([responseObj], [responseObj.id], req.user);
            return res.json(responseObj);
        }

        // Determine Script to run and validate form button (H3)
        let scriptToRun = null;
        let formDef = null;

        if (action.form) {
            formDef = wf.forms?.find(f => f.name === action.form) || null;
            if (!formDef) {
                return res.status(400).json({ message: `Formular '${action.form}' nicht gefunden.` });
            }
            if (Array.isArray(formDef.actions) && formDef.actions.length > 0) {
                if (typeof formButtonName !== 'string' || !formButtonName.trim()) {
                    return res.status(400).json({ message: 'Formular-Aktion erfordert einen gültigen Button (formButtonName).' });
                }
                const btn = formDef.actions.find(b => b.name === formButtonName);
                if (!btn) {
                    return res.status(400).json({ message: `Ungültiger Formular-Button '${formButtonName}'.` });
                }
                scriptToRun = btn.script;
            }
        } else {
            // Regular action without form
            scriptToRun = action.script;
        }

        if (formData && typeof formData === 'object' && !Array.isArray(formData)) {
            let writableFormData = {};

            if (action.form || actionName === 'editieren') {
                const baseObj = ticket.toObject();
                writableFormData = filterWritableFields(formData, wf, {
                    formFields: formDef?.fields || null,
                    ticketContext: { ...baseObj, ...formData, id: baseObj.id, type: baseObj.type, state: baseObj.state, creator: baseObj.creator },
                    user: req.user,
                    forceAllVisible: actionName === 'editieren'
                });
            } else if (action.inline === 'assign' && Object.prototype.hasOwnProperty.call(formData, 'assignee')) {
                writableFormData = { assignee: sanitizeSingleLine(formData.assignee) };
            }

            if (Object.prototype.hasOwnProperty.call(writableFormData, 'attachments')) {
                const attachmentsAllowed = await verifyAttachmentOwnership(
                    writableFormData.attachments,
                    ticket.get('attachments'),
                    req.user
                );
                if (!attachmentsAllowed) {
                    return res.status(403).json({ message: 'Not authorized to attach one or more specified files' });
                }
            }

            for (const [key, val] of Object.entries(writableFormData)) {
                if (!PROTECTED_ACTION_FIELDS.has(key)) {
                    ticket.set(key, val);
                    ticket.markModified(key);
                }
            }
        }

        // Execute Script
        if (scriptToRun) {
            const { evaluateTemplate } = require('./validation');
            const sandbox = {
                ticket,
                evaluateTemplate,
                currentWorkflow: wf,
                ...workflowEngine.getWorkflowScriptExports(wf)
            };

            vm.createContext(sandbox);
            try {
                vm.runInContext(scriptToRun, sandbox);
            } catch (e) {
                console.error(`Error executing action script '${scriptToRun}':`, e);
                return res.status(500).json({ message: 'Error executing action script.' });
            }
        }

        // Validate modified ticket (including formDef fields and validations - H3-Rest).
        // Only apply field-value allowlists / H5 to fields actually modified by this action.
        const currentWf = workflowEngine.getWorkflowForType(ticket.type) || wf;
        const mergedActionFields = formDef?.fields
            ? Array.from(mergeWorkflowFields(currentWf, formDef.fields).values())
            : null;
        const effectiveWf = Array.isArray(formDef?.validations) && formDef.validations.length > 0
            ? { ...currentWf, validations: [...(currentWf.validations || []), ...formDef.validations] }
            : currentWf;
        const afterObj = ticket.toObject();
        const modifiedFields = new Set(
            Object.keys(afterObj).filter(k => JSON.stringify(afterObj[k]) !== JSON.stringify(dataBefore[k]))
        );
        const { validateTicket } = require('./validation');
        const validationResult = await validateTicket(afterObj, effectiveWf, mergedActionFields, req.user, actionName, { modifiedFields });
        if (!validationResult.isValid) {
            return res.status(400).json({
                message: `Validation failed: ${validationResult.errors.join(', ')}`
            });
        }

        if (ticket.isModified()) {
            const currentWfForSummary = workflowEngine.getWorkflowForType(ticket.type);
            const newSummary = computeSummary(ticket, currentWfForSummary);
            if (newSummary !== undefined) ticket.summary = newSummary;
            ticket.increment();
            await ticket.save();
        }

        // Subticket -> Parent Logging
        if (ticket.parentTicket && dataBefore.state !== ticket.state) {
            const parent = await Ticket.findOne({ id: ticket.parentTicket });
            if (parent) {
                const workflowEngine = require('./workflow');
                const parentWf = workflowEngine.getWorkflowForType(parent.type);
                if (parentWf && Array.isArray(parentWf.subTickets)) {
                    const subTicketConfig = parentWf.subTickets.find(st => st.type === ticket.type);
                    if (subTicketConfig && subTicketConfig.logStatusToParent) {
                        const Log = require('./models/log');
                        await new Log({
                            ticket: parent._id,
                            editor: 'system',
                            action: `Subticket ${ticket.id} ist nun im Status: ${ticket.state}`,
                            timestamp: new Date(),
                            dataAfter: parent.toObject()
                        }).save();

                        // Asynchronously trigger bots for the parent
                        const { runBotsForTicket } = require('./bots');
                        runBotsForTicket(parent).catch(e => console.error("Error running bots for parent:", e));
                    }
                }
            }
        }

        // Run bots immediately
        await runBotsForTicket(ticket);

        // Create Log
        await new Log({
            ticket: ticket._id,
            editor: req.user.username,
            action: actionName + (formButtonName ? ` (${formButtonName})` : ''),
            dataBefore: dataBefore,
            dataAfter: ticket.toObject()
        }).save();

        res.json(ticket);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: err.message });
    }
});


router.delete('/tickets/:id', verifyToken, async (req, res) => {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) {
            return res.status(404).json({ message: 'Ticket not found' });
        }
        const ticket = await Ticket.findById(req.params.id);
        if (!ticket) return res.status(404).json({ message: 'Ticket not found' });

        if (!canDelete(ticket.type, req.user.groups)) {
            return res.status(403).json({ message: 'Not authorized to delete' });
        }

        const ticketAttachments = ticket.get('attachments');
        await Ticket.findByIdAndDelete(req.params.id);
        await Comment.deleteMany({ ticket: req.params.id });
        await Log.deleteMany({ ticket: req.params.id });

        // M3: Remove GridFS attachment files that are no longer referenced by any ticket
        const { deleteUnreferencedAttachmentFiles } = require('./attachments');
        if (typeof deleteUnreferencedAttachmentFiles === 'function') {
            await deleteUnreferencedAttachmentFiles(ticketAttachments);
        }

        res.json({ message: 'Ticket deleted' });
    } catch (err) {
        res.status(500).json({ message: 'Internal Server Error' });
    }
});

// Star / Unstar ticket
router.post('/tickets/:id/star', verifyToken, async (req, res) => {
    try {
        let ticket;
        if (mongoose.isValidObjectId(req.params.id)) {
            ticket = await Ticket.findById(req.params.id);
        }
        if (!ticket) {
            ticket = await Ticket.findOne({ id: req.params.id });
        }
        if (!ticket) return res.status(404).json({ message: 'Ticket not found' });
        // Only readable tickets can be bookmarked (avoids leaking titles/notifications)
        if (!canReadTicket(ticket, req.user)) return res.status(403).json({ message: 'Forbidden' });

        const updatedTicket = await Ticket.findByIdAndUpdate(
            ticket._id,
            { $addToSet: { starredBy: req.user.username } },
            { returnDocument: 'after' }
        );

        res.json({
            message: 'Ticket starred',
            starred: true,
            starredBy: updatedTicket.starredBy || []
        });
    } catch (err) {
        console.error('Error starring ticket:', err);
        res.status(500).json({ error: err.message });
    }
});

router.delete('/tickets/:id/star', verifyToken, async (req, res) => {
    try {
        let ticket;
        if (mongoose.isValidObjectId(req.params.id)) {
            ticket = await Ticket.findById(req.params.id);
        }
        if (!ticket) {
            ticket = await Ticket.findOne({ id: req.params.id });
        }
        if (!ticket) return res.status(404).json({ message: 'Ticket not found' });
        if (!canReadTicket(ticket, req.user)) return res.status(403).json({ message: 'Forbidden' });

        const updatedTicket = await Ticket.findByIdAndUpdate(
            ticket._id,
            { $pull: { starredBy: req.user.username } },
            { returnDocument: 'after' }
        );

        res.json({
            message: 'Ticket unstarred',
            starred: false,
            starredBy: updatedTicket.starredBy || []
        });
    } catch (err) {
        console.error('Error unstarring ticket:', err);
        res.status(500).json({ error: err.message });
    }
});

// Comments
// Reading comments follows ticket read access.
router.get('/tickets/:id/comments', verifyToken, async (req, res) => {

    try {
        if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ message: 'Ticket not found' });
        const ticket = await Ticket.findById(req.params.id);
        if (!ticket) return res.status(404).json({ message: 'Ticket not found' });
        if (!canReadTicket(ticket, req.user)) return res.status(403).json({ message: 'Not authorized to read comments' });

        const comments = await Comment.find({ ticket: req.params.id }).sort({ created: 1 });
        res.json(comments);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.post('/tickets/:id/comments', verifyToken, async (req, res) => {
    try {
        const { text, silent } = req.body;

        if (!text) return res.status(400).json({ message: 'Text required' });

        if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ message: 'Ticket not found' });
        const ticket = await Ticket.findById(req.params.id);
        if (!ticket) return res.status(404).json({ message: 'Ticket not found' });

        // Closed tickets are final and cannot be commented (use reopen instead)
        if (isClosedState(ticket.state)) {
            return res.status(409).json({ message: 'Geschlossene Tickets können nicht kommentiert werden.' });
        }

        // Access Control
        let authorized = false;
        if (ticket.creator === req.user.username) authorized = true;
        if (ticket.assignee === req.user.username) authorized = true;

        // Check group access via workflow config
        if (!authorized && canComment(ticket.type, req.user.groups)) {
            authorized = true;
        }

        if (!authorized) return res.status(403).json({ message: 'Not authorized to comment' });

        // Extract @mentions from comment text (plus explicitly selected users)
        const mentionMatches = [...text.matchAll(/(?:^|[\s(])@([a-zA-Z0-9_]+(?:[.-][a-zA-Z0-9_]+)*)/g)];
        const candidateMentions = mentionMatches.map(m => m[1].toLowerCase());
        if (Array.isArray(req.body.mentions)) {
            for (const m of req.body.mentions) {
                if (typeof m === 'string' && m.trim()) {
                    candidateMentions.push(m.trim().toLowerCase());
                }
            }
        }
        const mentions = [...new Set(candidateMentions)];

        const comment = new Comment({
            ticket: ticket._id,
            text,
            creator: req.user.username,
            created: new Date(),
            mentions
        });
        await comment.save();

        // Create Log (if not silent)
        if (!silent) {
            await new Log({
                ticket: ticket._id,
                editor: req.user.username,
                action: 'Kommentar hinzugefügt',
                timestamp: new Date(),
                dataAfter: ticket.toObject() // Snapshot (unchanged, but current state)
            }).save();

            // Immediately notify mentioned users who are allowed to read this ticket
            const targetMentions = mentions.filter(username => username !== req.user.username.toLowerCase());
            if (targetMentions.length > 0) {
                const { getUsers } = require('./auth');
                const { notifyMentionedUser } = require('./publisher');
                const [allUsers, dbMentionUsers, substitutedUsers] = await Promise.all([
                    getUsers().catch(() => []),
                    User.find({ username: { $in: targetMentions } }, { username: 1, groups: 1 }).lean(),
                    User.find({ substitutedBy: { $in: targetMentions } }, { groups: 1, substitutedBy: 1 }).lean()
                ]);

                const groupsByUser = new Map();
                for (const u of allUsers) {
                    if (u && u.username) {
                        groupsByUser.set(u.username.toLowerCase(), [...(u.groups || [])]);
                    }
                }
                for (const u of dbMentionUsers) {
                    const key = (u.username || '').toLowerCase();
                    if (!key) continue;
                    const existing = groupsByUser.get(key) || [];
                    for (const g of (u.groups || [])) {
                        if (!existing.includes(g)) existing.push(g);
                    }
                    groupsByUser.set(key, existing);
                }
                for (const sub of substitutedUsers) {
                    const subGroups = (sub.groups || []).filter(g => g !== 'Administration');
                    for (const s of (sub.substitutedBy || [])) {
                        const key = String(s).toLowerCase();
                        if (!targetMentions.includes(key)) continue;
                        const existing = groupsByUser.get(key) || [];
                        for (const g of subGroups) {
                            if (!existing.includes(g)) existing.push(g);
                        }
                        groupsByUser.set(key, existing);
                    }
                }

                for (const username of targetMentions) {
                    const targetGroups = groupsByUser.get(username) || [];
                    if (!canReadTicket(ticket, { username, groups: targetGroups })) {
                        continue;
                    }
                    notifyMentionedUser(username, {
                        ticket,
                        editor: req.user.username,
                        commentText: text
                    }).catch(err => console.error(`[Comment] Error notifying mentioned user ${username}:`, err.message));
                }
            }
        }

        res.status(201).json(comment);

    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});


// LIST LOGS
router.get('/logs', verifyToken, async (req, res) => {
    try {
        const user = req.user;
        const workflowEngine = require('./workflow');
        const wfConfig = workflowEngine.getWorkflows();
        const { type, editor, dateFrom, dateTo } = req.query;

        // 1. Get Accessible Ticket IDs (filtered by type if provided)
        let ticketBaseQuery = {};
        const logTypeStr = asString(type);
        if (logTypeStr) {
            ticketBaseQuery.type = logTypeStr;
        }

        let finalTicketQuery;
        const logUserGroups = user.groups || [];
        if (logUserGroups.includes('Administration')) {
            finalTicketQuery = ticketBaseQuery;
        } else {
            const accessOr = [];
            Object.values(wfConfig).forEach(wf => {
                if (workflowEngine.canRead(wf.type, logUserGroups)) {
                    accessOr.push({ type: wf.type });
                }
            });

            accessOr.push({ creator: user.username });
            accessOr.push({ assignee: user.username });

            finalTicketQuery = {
                $and: [
                    ticketBaseQuery,
                    { $or: accessOr }
                ]
            };
        }

        // Fetch only the _id field using lean projection to prevent Out-Of-Memory crashes
        const accessibleDocs = await Ticket.find(finalTicketQuery).select('_id').lean();
        const accessibleTicketIds = accessibleDocs.map(doc => doc._id);

        // 2. Build Log Query
        let logQuery = { ticket: { $in: accessibleTicketIds } };

        const editorStr = asString(editor);
        if (editorStr) {
            const escapedEditor = escapeRegex(editorStr);
            try {
                const { getUsers } = require('./auth');
                const allUsers = await getUsers();
                const searchRegex = new RegExp(escapedEditor, 'i');
                const matchedUsernames = allUsers
                    .filter(u => searchRegex.test(u.username) || searchRegex.test(u.displayName))
                    .map(u => u.username);

                if (matchedUsernames.length > 0) {
                    logQuery.editor = { $in: matchedUsernames };
                } else {
                    logQuery.editor = '___NO_MATCH___';
                }
            } catch (e) {
                logQuery.editor = { $regex: escapedEditor, $options: 'i' };
            }
        }

        const logDateFromStr = asString(dateFrom);
        const logDateToStr = asString(dateTo);
        if (logDateFromStr || logDateToStr) {
            const tsQuery = {};
            if (logDateFromStr) {
                const dFrom = new Date(logDateFromStr);
                if (!isNaN(dFrom.getTime())) tsQuery.$gte = dFrom;
            }
            if (logDateToStr) {
                // Set to end of day
                const endDate = new Date(logDateToStr);
                if (!isNaN(endDate.getTime())) {
                    endDate.setHours(23, 59, 59, 999);
                    tsQuery.$lte = endDate;
                }
            }
            if (Object.keys(tsQuery).length > 0) {
                logQuery.timestamp = tsQuery;
            }
        }

        // 3. Fetch Logs
        const logs = await Log.find(logQuery)
            .select('-dataBefore -dataAfter -published')
            .populate('ticket', 'id title type')
            .sort({ timestamp: -1 })
            .limit(100);

        res.json(logs);

    } catch (err) {
        console.error(err);
        res.status(500).json({ error: err.message });
    }
});


// GET TICKET LOGS
router.get('/tickets/:id/logs', verifyToken, async (req, res) => {
    try {
        const ticketId = req.params.id;
        const user = req.user;
        const workflowEngine = require('./workflow');

        // 1. Fetch Ticket
        if (!mongoose.isValidObjectId(ticketId)) {
            return res.status(404).json({ message: 'Ticket not found' });
        }
        const ticket = await Ticket.findById(ticketId);
        if (!ticket) return res.status(404).json({ message: 'Ticket not found' });

        // 2. Access Control
        if (!canReadTicket(ticket, user)) {
            return res.status(403).json({ message: 'Forbidden' });
        }

        // 3. Fetch Logs
        const logs = await Log.find({ ticket: ticketId })
            .select('-published')
            .sort({ timestamp: -1 });

        res.json(logs);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: err.message });
    }
});


// Undo Check
router.get('/tickets/:id/undoable', verifyToken, async (req, res) => {
    try {
        const ticketId = req.params.id;
        const user = req.user;
        const workflowEngine = require('./workflow');
        const wfConfig = workflowEngine.getWorkflows();

        // 1. Fetch Ticket
        if (!mongoose.isValidObjectId(ticketId)) return res.status(404).json({ message: 'Ticket not found' });
        const ticket = await Ticket.findById(ticketId);
        if (!ticket) return res.status(404).json({ message: 'Ticket not found' });

        // 2. Fetch Latest Log
        const latestLog = await Log.findOne({ ticket: ticketId }).sort({ timestamp: -1 });

        // Checks
        if (!latestLog) return res.json(null); // No actions yet
        if (latestLog.published) return res.json(null); // Already published
        if (isUndoBlocked(latestLog)) return res.json(null);

        // 3. User undo permission
        const wf = wfConfig[ticket.type];
        if (!wf) return res.json(null);

        if (!workflowEngine.canUndo(ticket.type, user.groups || [])) {
            return res.json(null); // User has no undo permission
        }

        // 4. Action ownership/permission check
        // "wenn er die action selbst hätte ausführen können bzw. selbst ausgeführt hat"

        let canUndo = false;
        if (latestLog.editor === user.username || workflowEngine.isAdmin(user.groups)) {
            canUndo = true;
        } else {
            // Check if user could have executed this action
            // relying on state BEFORE action
            const stateBefore = latestLog.dataBefore ? latestLog.dataBefore.state : null;
            if (stateBefore) {
                // Find the action definition in that state
                const workflowState = wf.workflow.find(s => s.states.includes(stateBefore));
                if (workflowState) {
                    // The action name is in latestLog.action. 
                    // However, log.action might contain suffixes like " (ButtonName)".
                    // We need to parse or match it loosely, or ideally store actionName separately.
                    // Current Log format: "actionName" or "actionName (ButtonName)" or "Ticket erstellt" or "Kommentar hinzugefügt"



                    // If it was "Ticket erstellt" (creation), can we undo it? 
                    // Usually undo is for transitions. "Ticket erstellt" implies deletion? 
                    // Requirement implies "letzte action", so maybe yes.
                    // But creation access is generic.

                    // Let's matching against available actions in that state.
                    // Note: We don't have exact action ID/name in log if it was formatted.
                    // But usually action starts with...

                    // Simplification: Check if user is in groups allowed for ANY action that matches start of log string?
                    // Or better: We assume standard actions only.

                    const actionName = latestLog.action.split(' (')[0]; // simple heuristic
                    const actionDef = workflowState.actions.find(a => a.name === actionName);

                    if (actionDef && matchesActionGroups(actionDef.groups, latestLog.dataBefore, user)) {
                        canUndo = true; // dynamic roles are checked against the snapshot before the action
                    }
                }
            }
        }

        if (canUndo) {
            return res.json(latestLog);
        } else {
            return res.json(null);
        }

    } catch (err) {
        console.error(err);
        res.status(500).json({ error: err.message });
    }
});


// Undo Execute
router.post('/tickets/:id/undo', verifyToken, async (req, res) => {
    try {
        const ticketId = req.params.id;
        const user = req.user;
        const workflowEngine = require('./workflow');
        const wfConfig = workflowEngine.getWorkflows();

        // 1. Fetch Ticket
        if (!mongoose.isValidObjectId(ticketId)) return res.status(404).json({ message: 'Ticket not found' });
        const ticket = await Ticket.findById(ticketId);
        if (!ticket) return res.status(404).json({ message: 'Ticket not found' });

        // 2. Fetch Latest Log
        const latestLog = await Log.findOne({ ticket: ticketId }).sort({ timestamp: -1 });

        // Checks
        if (!latestLog) return res.status(400).json({ message: 'No actions to undo' });
        if (latestLog.published) return res.status(400).json({ message: 'Kann nicht mehr rückgängig gemacht werden' });
        if (isUndoBlocked(latestLog)) {
            return res.status(400).json({ message: 'Diese Aktion kann nicht rückgängig gemacht werden' });
        }

        // Ensure no new actions appeared (trivial since we fetched latestLog just now, 
        // effectively checking if "latestLog" IS the one user wants to undo? 
        // User intention is matches if we undo the *current* latest. 
        // If user sees log A, but B happened, doing undo now undoes B.
        // User might be surprised. But current requirement says: "check if... no further action executed".
        // This effectively means "Is this log entry valid for undo?".
        // If we want to be strict, we could pass the log ID we want to undo.
        // But the requirement says "checking ... if no further action". 
        // Implicitly means: Proceed only if the latest log is still undoable.
        // We re-verify permissions on THIS latest log.

        // 3. User undo permission
        const wf = wfConfig[ticket.type];
        if (!wf) return res.status(500).json({ message: 'Workflow config missing' });

        if (!workflowEngine.canUndo(ticket.type, user.groups || [])) {
            return res.status(403).json({ message: 'Not authorized to undo' });
        }

        // 4. Action ownership/permission check
        let canUndo = false;
        if (latestLog.editor === user.username || workflowEngine.isAdmin(user.groups)) {
            canUndo = true;
        } else {
            const stateBefore = latestLog.dataBefore ? latestLog.dataBefore.state : null;
            if (stateBefore) {
                const workflowState = wf.workflow.find(s => s.states.includes(stateBefore));
                if (workflowState) {
                    const actionName = latestLog.action.split(' (')[0];
                    const actionDef = workflowState.actions.find(a => a.name === actionName);

                    if (actionDef && matchesActionGroups(actionDef.groups, latestLog.dataBefore, user)) canUndo = true;
                }
            }
        }

        if (!canUndo) {
            return res.status(403).json({ message: 'Not authorized to undo this specific action' });
        }

        // 5. Execution
        if (!latestLog.dataBefore) return res.status(400).json({ message: 'No restore data available' });

        // Restore Ticket
        // We must be careful not to overwrite things that shouldn't change (like internal IDs if they were in dataBefore?)
        // dataBefore is a Mongoose object output.
        // Let's replace the fields that matter.
        // Actually, requirement says "dataBefore ... ins ticket übernommen".
        // Simple approach: set all fields from dataBefore.

        const restoreData = latestLog.dataBefore;
        delete restoreData._id; // Ensure we don't overwrite ID (though it should be same)
        delete restoreData.__v;

        // Fields that the undone action added (absent in dataBefore) must be removed,
        // otherwise e.g. a freshly set assignee would survive the undo.
        const UNDO_PROTECTED_FIELDS = new Set(['_id', '__v', 'id', 'type', 'created', 'updated']);
        for (const key of Object.keys(ticket.toObject())) {
            if (!UNDO_PROTECTED_FIELDS.has(key) && !(key in restoreData)) {
                ticket.set(key, undefined);
            }
        }

        // Mongoose 'set' or overwrite
        ticket.set(restoreData);

        // Force the state specifically if it wasn't captured correctly? 
        // dataBefore should have the old state.

        // Recompute summary after restoring data
        const undoWf = workflowEngine.getWorkflowForType(ticket.type);
        const newSummary = computeSummary(ticket, undoWf);
        if (newSummary !== undefined) ticket.summary = newSummary;

        ticket.increment();
        await ticket.save();

        // 6. Delete Log
        await Log.findByIdAndDelete(latestLog._id);

        res.json({ message: 'Undo successful', ticket });

    } catch (err) {
        console.error(err);
        res.status(500).json({ error: err.message });
    }
});

// --- Subscriptions API ---

// Get all subscriptions for the current user
router.get('/settings/subscriptions', verifyToken, async (req, res) => {
    try {
        const username = req.user.username.toLowerCase();
        const subscriptions = await Subscription.find({ userId: username });
        res.json(subscriptions);
    } catch (error) {
        console.error('[API] Error fetching subscriptions:', error);
        res.status(500).json({ message: 'Internal Server Error' });
    }
});

// Create a new subscription
router.post('/settings/subscriptions', verifyToken, async (req, res) => {
    try {
        const { name, filter } = req.body || {};
        const cleanName = typeof name === 'string' ? sanitizeSingleLine(name) : '';
        if (!cleanName || !filter) {
            return res.status(400).json({ message: 'Name and filter are required' });
        }
        if (cleanName.length > 100) {
            return res.status(400).json({ message: 'Abonnement-Name darf maximal 100 Zeichen lang sein.' });
        }

        const sanitizedFilter = sanitizeSubscriptionFilter(filter);
        if (!sanitizedFilter) {
            return res.status(400).json({ message: 'Invalid subscription filter' });
        }

        const username = req.user.username.toLowerCase();
        const existingCount = await Subscription.countDocuments({ userId: username });
        if (existingCount >= 25) {
            return res.status(400).json({ message: 'Maximale Anzahl von 25 Abonnements erreicht.' });
        }

        const newSubscription = new Subscription({
            userId: username,
            name: cleanName,
            filter: sanitizedFilter,
            lastMatchingTickets: [] // Initial empty state
        });

        const savedSubscription = await newSubscription.save();
        res.status(201).json(savedSubscription);
    } catch (error) {
        console.error('[API] Error creating subscription:', error);
        res.status(500).json({ message: 'Internal Server Error' });
    }
});

// Delete a subscription
router.delete('/settings/subscriptions/:id', verifyToken, async (req, res) => {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) {
            return res.status(404).json({ message: 'Subscription not found' });
        }
        const subscription = await Subscription.findById(req.params.id);
        if (!subscription) {
            return res.status(404).json({ message: 'Subscription not found' });
        }

        const username = req.user.username.toLowerCase();
        if (subscription.userId.toLowerCase() !== username) {
            return res.status(403).json({ message: 'Not authorized' });
        }

        await Subscription.findByIdAndDelete(req.params.id);
        res.json({ message: 'Subscription deleted' });
    } catch (error) {
        console.error('[API] Error deleting subscription:', error);
        res.status(500).json({ message: 'Internal Server Error' });
    }
});

// --- CalDAV API ---
router.get('/caldav/availability', verifyToken, async (req, res) => {
    try {
        const { date } = req.query;
        if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
            return res.status(400).json({ message: 'Date parameter is required (YYYY-MM-DD)' });
        }

        const rrConfig = workflowEngine.getWorkflowForType('Raumreservierung');
        const terminField = rrConfig?.fields?.find(f => f.type === 'Termin');
        const allowedRooms = terminField?.rooms || null;

        const { getAllAvailability } = require('./caldav');
        const availability = await getAllAvailability(date, allowedRooms, null, req.user);
        res.json(availability);
    } catch (error) {
        console.error('[API] Error fetching CalDAV availability:', error.message || error);
        res.status(503).json({ message: 'Kalender-Server nicht erreichbar' });
    }
});

// --- Web Push API ---

router.get('/push/public-key', verifyToken, (req, res) => {
    try {
        const { getPublicKey } = require('./utils/push');
        res.status(200).send(getPublicKey());
    } catch (err) {
        console.error('[API] Error getting public key:', err);
        res.status(500).json({ message: 'Internal Server Error' });
    }
});

router.post('/push/subscribe', verifyToken, async (req, res) => {
    try {
        const subscription = req.body;
        if (!subscription || typeof subscription !== 'object' || Array.isArray(subscription)) {
            return res.status(400).json({ message: 'Invalid push subscription' });
        }
        if (!isValidPushEndpoint(subscription.endpoint)) {
            return res.status(400).json({ message: 'Invalid push subscription endpoint' });
        }

        const sanitizedSub = {
            endpoint: subscription.endpoint,
            ...(subscription.expirationTime !== undefined ? { expirationTime: subscription.expirationTime } : {}),
            ...(subscription.keys && typeof subscription.keys === 'object' ? { keys: subscription.keys } : {})
        };

        const PushSubscription = require('./models/pushSubscription');

        // Check if subscription already exists (using exact string endpoint as unique identifier)
        const existing = await PushSubscription.findOne({ 'subscription.endpoint': sanitizedSub.endpoint });

        if (existing) {
            // If user changed on the same browser endpoint or we want to ensure it's up to date
            existing.userId = req.user.username;
            existing.subscription = sanitizedSub;
            await existing.save();
            console.log(`[API] Web Push subscription updated for ${req.user.username}`);
            return res.status(200).json({ message: 'Subscription updated' });
        }

        const newSub = new PushSubscription({
            userId: req.user.username,
            subscription: sanitizedSub
        });

        await newSub.save();
        console.log(`[API] New Web Push subscription stored for ${req.user.username}`);
        res.status(201).json({ message: 'Subscription saved' });
    } catch (error) {
        console.error('[API] Error saving push subscription:', error);
        res.status(500).json({ message: 'Internal Server Error' });
    }
});

// N4: Remove push subscription on logout so shared devices do not deliver notifications to previous user
router.post('/push/unsubscribe', verifyToken, async (req, res) => {
    try {
        const endpoint = typeof req.body?.endpoint === 'string' ? req.body.endpoint.trim() : '';
        if (!endpoint) {
            return res.status(400).json({ message: 'Push endpoint is required' });
        }
        const PushSubscription = require('./models/pushSubscription');
        await PushSubscription.deleteMany({
            userId: req.user.username,
            'subscription.endpoint': endpoint
        });
        res.status(200).json({ message: 'Subscription removed' });
    } catch (error) {
        console.error('[API] Error removing push subscription:', error);
        res.status(500).json({ message: 'Internal Server Error' });
    }
});

// Attachments
router.use(require('./attachments'));

module.exports = router;
