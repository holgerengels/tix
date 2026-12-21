const { format, formatDistance, addDays, subDays } = require('date-fns');
const { de } = require('date-fns/locale');
const mongoose = require('mongoose');
const sanitizeHtml = require('sanitize-html');

const RICH_TEXT_SANITIZE_OPTS = {
    allowedTags: [
        'p', 'br', 'strong', 'b', 'em', 'i', 'u', 's', 'sub', 'sup',
        'ol', 'ul', 'li', 'blockquote', 'pre', 'code',
        'h1', 'h2', 'h3', 'h4', 'a', 'span', 'div'
    ],
    allowedAttributes: {
        a: ['href', 'target', 'rel']
    },
    allowedSchemes: ['http', 'https', 'mailto'],
    disallowedTagsMode: 'discard'
};

function sanitizeSingleLine(val) {
    if (typeof val !== 'string') return val;
    return val.replace(/\0/g, '').replace(/[\r\n]+/g, ' ').trim();
}

function normalizeTimeStr(val) {
    if (typeof val !== 'string') return val;
    const s = sanitizeSingleLine(val).replace(/^(\d{1,2}:\d{2}):00$/, '$1');
    return /^\d:\d{2}$/.test(s) ? `0${s}` : s;
}

function coerceInteger(val) {
    if (val === '') return '';
    if (typeof val === 'boolean') return val;
    const cleaned = typeof val === 'string' ? sanitizeSingleLine(val) : val;
    if (cleaned === '') return '';
    const n = Number(cleaned);
    return Number.isFinite(n) ? Math.trunc(n) : cleaned;
}

function coerceDecimal(val) {
    if (val === '') return '';
    if (typeof val === 'boolean') return val;
    const cleaned = typeof val === 'string' ? sanitizeSingleLine(val) : val;
    if (cleaned === '') return '';
    const n = Number(typeof cleaned === 'string' ? cleaned.replace(',', '.') : cleaned);
    return Number.isFinite(n) ? n : cleaned;
}

function isValidIsoDate(val) {
    if (typeof val !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(val)) return false;
    const y = +val.slice(0, 4), m = +val.slice(5, 7), d = +val.slice(8, 10);
    const dt = new Date(Date.UTC(y, m - 1, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

const isValidTimeHHMM = (val) => typeof val === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(val);

function sanitizeRichText(val) {
    if (typeof val !== 'string') return '';
    return sanitizeHtml(val, RICH_TEXT_SANITIZE_OPTS).trim();
}

const TERMIN_SUBKEYS = ['date', 'start', 'end', 'room'];
const ATTACHMENT_STR_KEYS = ['fileId', 'filename', 'contentType', 'uploadedBy', 'uploadedAt'];
const canonicalFieldKey = (k) => (k === 'titel' ? 'title' : (k === 'beschreibung' ? 'description' : k));

function sanitizeTerminObject(obj) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return obj;
    const clean = {};
    for (const k of TERMIN_SUBKEYS) {
        if (obj[k] !== undefined) {
            clean[k] = (k === 'start' || k === 'end') ? normalizeTimeStr(obj[k]) : sanitizeSingleLine(obj[k]);
        }
    }
    return clean;
}

function sanitizeAttachmentObject(obj) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return obj;
    const clean = {};
    for (const k of ATTACHMENT_STR_KEYS) {
        if (obj[k] !== undefined) clean[k] = sanitizeSingleLine(obj[k]);
    }
    if (obj.size !== undefined) clean.size = coerceInteger(obj.size);
    return clean;
}

function sanitizeFieldValue(field, value) {
    if (value === null || value === undefined) return value;
    const type = field?.type || 'Text';

    if (type === 'RichText') return typeof value === 'string' ? sanitizeRichText(value) : '';
    if (type === 'Boolean') {
        if (typeof value === 'boolean') return value;
        if (typeof value === 'string') {
            const s = value.trim().toLowerCase();
            if (s === 'false' || s === '0' || s === '') return false;
            if (s === 'true' || s === '1') return true;
        }
        return Boolean(value);
    }
    if (type === 'Integer' || type === 'Lesson') return coerceInteger(value);
    if (type === 'Decimal') return coerceDecimal(value);
    if (type === 'Time') return normalizeTimeStr(value);
    if (type === 'Termin') return sanitizeTerminObject(value);
    if (type === 'Attachments') {
        return Array.isArray(value)
            ? value.filter(v => v && typeof v === 'object' && !Array.isArray(v)).map(sanitizeAttachmentObject)
            : [];
    }
    if (type === 'Lessons') {
        if (Array.isArray(value)) return value.map(coerceInteger);
        if (value && typeof value === 'object') {
            return {
                ...(value.min !== undefined ? { min: coerceInteger(value.min) } : {}),
                ...(value.max !== undefined ? { max: coerceInteger(value.max) } : {})
            };
        }
        return null;
    }
    if (type === 'ObjectArray') {
        if (!Array.isArray(value)) return [];
        const declared = field.items?.fields;
        const hasDeclared = Array.isArray(declared) && declared.length > 0;
        const subMap = new Map((declared || []).map(sf => [sf.name, sf]));
        return value
            .filter(row => row && typeof row === 'object' && !Array.isArray(row))
            .map(row => Object.fromEntries(
                Object.entries(row)
                    .filter(([k]) => !hasDeclared || subMap.has(k))
                    .map(([k, v]) => [k, sanitizeFieldValue(subMap.get(k) || { type: 'Text' }, v)])
            ));
    }
    if (type === 'Array' || type === 'Badges' || field?.multiple === true) {
        if (!Array.isArray(value)) return [];
        const itemField = field?.items || { type: 'Text' };
        return value.map(item => sanitizeFieldValue(itemField, item));
    }

    return typeof value === 'string' ? sanitizeSingleLine(value) : value;
}

function mergeWorkflowFields(wf = null, formFields = null) {
    const fieldMap = new Map();
    for (const f of (wf?.fields || [])) fieldMap.set(f.name, f);
    for (const f of (formFields || [])) {
        if (fieldMap.has(f.name)) {
            const prev = fieldMap.get(f.name);
            const merged = { ...prev, ...f };
            if (Array.isArray(prev.items?.fields) && Array.isArray(f.items?.fields)) {
                const subMap = new Map(prev.items.fields.map(sf => [sf.name, sf]));
                for (const sf of f.items.fields) {
                    subMap.set(sf.name, subMap.has(sf.name) ? { ...subMap.get(sf.name), ...sf } : sf);
                }
                merged.items = { ...prev.items, ...f.items, fields: Array.from(subMap.values()) };
            }
            fieldMap.set(f.name, merged);
        } else {
            fieldMap.set(f.name, f);
        }
    }
    return fieldMap;
}

function sanitizeEntry(fieldMap, rawKey, val, onlyKnown = false) {
    const key = canonicalFieldKey(rawKey);
    if (fieldMap.has(key)) return [key, sanitizeFieldValue(fieldMap.get(key), val)];
    if (key.includes('.')) {
        const parts = key.split('.');
        if (parts.length === 2 && fieldMap.get(parts[0])?.type === 'Termin' && TERMIN_SUBKEYS.includes(parts[1])) {
            const cleanVal = (parts[1] === 'start' || parts[1] === 'end') ? normalizeTimeStr(val) : sanitizeSingleLine(val);
            return [key, typeof val === 'string' ? cleanVal : val];
        }
    }
    return onlyKnown ? null : [rawKey, sanitizeFieldValue({ type: 'Text' }, val)];
}

function sanitizeTicketInput(rawData, wf = null, formFields = null) {
    if (!rawData || typeof rawData !== 'object' || Array.isArray(rawData)) return {};
    const fieldMap = mergeWorkflowFields(wf, formFields);
    return Object.fromEntries(Object.entries(rawData).map(([k, v]) => sanitizeEntry(fieldMap, k, v, false)));
}

/**
 * Sanitizes and filters client input against evaluated workflow/form field definitions in one pass.
 * Only visible, non-readonly (or `computed`) fields are accepted.
 */
function filterWritableFields(
    rawData,
    wf = null,
    { formFields = null, ticketContext = {}, user = null, forceAllVisible = false } = {}
) {
    if (!rawData || typeof rawData !== 'object' || Array.isArray(rawData)) return {};
    const evaluated = evaluateFields(Array.from(mergeWorkflowFields(wf, formFields).values()), ticketContext, user);
    const writableMap = new Map();
    for (const f of evaluated) {
        if (f?.name && f.name !== 'state' && (((forceAllVisible || f.visible !== false) && f.readonly !== true) || f.computed)) {
            writableMap.set(f.name, f);
        }
    }
    const filtered = {};
    for (const [k, v] of Object.entries(rawData)) {
        const entry = sanitizeEntry(writableMap, k, v, true);
        if (!entry) continue;
        const [ek, ev] = entry;
        if (ek.includes('.')) {
            const [parent, sub] = ek.split('.');
            const base = (filtered[parent] && typeof filtered[parent] === 'object')
                ? filtered[parent]
                : ((ticketContext?.[parent] && typeof ticketContext[parent] === 'object' && !Array.isArray(ticketContext[parent]))
                    ? sanitizeTerminObject(ticketContext[parent])
                    : {});
            filtered[parent] = { ...base, [sub]: ev };
        } else {
            filtered[ek] = ev;
        }
    }
    return filtered;
}

const USER_CACHE_TTL = 5 * 60 * 1000; // 5 minutes
const PRELOAD_RETRY_COOLDOWN = 5 * 1000; // 5 seconds
const MAX_EVALUATOR_CACHE_SIZE = 1000;
const IDENTIFIER_REGEX = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/;

const userCache = new Map(); // cleanUsername -> { displayName, timestamp }
const pendingUserFetches = new Set();
let preloadPromise = null;
let lastBulkPreload = 0;
let lastBulkAttempt = 0;

const evaluatorCache = new Map();

function pruneExpiredUsers(now = Date.now()) {
    for (const [key, entry] of userCache.entries()) {
        if (now - entry.timestamp >= USER_CACHE_TTL) {
            userCache.delete(key);
        }
    }
}

async function preloadUserCache() {
    if (!mongoose.connection || mongoose.connection.readyState !== 1) return;
    if (preloadPromise) return preloadPromise;

    lastBulkAttempt = Date.now();

    preloadPromise = (async () => {
        try {
            const User = require('./models/user');
            const query = User.find({}, 'username displayName');
            const users = typeof query?.lean === 'function' ? await query.lean() : await query;
            const now = Date.now();
            pruneExpiredUsers(now);
            for (const u of (users || [])) {
                if (u.username && u.displayName) {
                    userCache.set(u.username.toLowerCase(), {
                        displayName: u.displayName,
                        timestamp: now
                    });
                }
            }
            lastBulkPreload = now;
        } catch (err) {
            // Connection or query might fail on immediate startup; background fetch will handle
        } finally {
            preloadPromise = null;
        }
    })();

    return preloadPromise;
}

function refreshUserInBackground(cleanUsername, fallbackUsername) {
    if (!mongoose.connection || mongoose.connection.readyState !== 1) return;

    const now = Date.now();
    if (now - lastBulkPreload >= USER_CACHE_TTL && now - lastBulkAttempt >= PRELOAD_RETRY_COOLDOWN) {
        preloadUserCache();
        return;
    }

    if (pendingUserFetches.has(cleanUsername)) return;
    pendingUserFetches.add(cleanUsername);

    try {
        const User = require('./models/user');
        const query = User.findOne({ username: cleanUsername }, 'username displayName');
        const promise = typeof query?.lean === 'function' ? query.lean() : query;
        Promise.resolve(promise).then(u => {
            const displayName = (u && u.displayName) ? u.displayName : fallbackUsername;
            userCache.set(cleanUsername, { displayName, timestamp: Date.now() });
        }).catch(err => {
            console.error(`[Validation] Error fetching user ${fallbackUsername} in background:`, err);
        }).finally(() => {
            pendingUserFetches.delete(cleanUsername);
        });
    } catch (e) {
        pendingUserFetches.delete(cleanUsername);
        // Model import or mongoose fetch could fail if not fully initialized or in test scripts
    }
}

// Helper to lookup user displayName from TTL cache with background refresh
function getBackendDisplayName(username) {
    if (!username) return '';
    const cleanUsername = username.toLowerCase();
    const now = Date.now();
    const cached = userCache.get(cleanUsername);

    if (cached) {
        if (now - cached.timestamp < USER_CACHE_TTL) {
            return cached.displayName;
        }
        // Stale-while-revalidate: avoid flashing raw username while refreshing expired entry
        refreshUserInBackground(cleanUsername, username);
        return cached.displayName;
    }

    refreshUserInBackground(cleanUsername, username);
    return username;
}

// Pre-populate user cache once DB connection is active (no buffering queries during unit tests)
if (mongoose.connection) {
    if (mongoose.connection.readyState === 1) {
        preloadUserCache();
    }
    if (typeof mongoose.connection.on === 'function') {
        mongoose.connection.on('connected', () => {
            preloadUserCache();
        });
    }
}

function getFirstNameFromDisplayName(displayName) {
    if (!displayName) return '';
    if (displayName.includes(',')) {
        const parts = displayName.split(',');
        return parts[1] ? parts[1].trim() : parts[0].trim();
    }
    const parts = displayName.trim().split(/\s+/);
    return parts[0] || '';
}

function getLastNameFromDisplayName(displayName) {
    if (!displayName) return '';
    if (displayName.includes(',')) {
        const parts = displayName.split(',');
        return parts[0].trim();
    }
    const parts = displayName.trim().split(/\s+/);
    if (parts.length <= 1) return '';
    return parts.slice(1).join(' ');
}

const AsyncFunction = Object.getPrototypeOf(async function(){}).constructor;

function getCompiledEvaluator(expr, validKeys, isAsync) {
    const cacheKey = `${isAsync ? 'A' : 'S'}\0${validKeys.join(',')}\0${expr}`;
    let func = evaluatorCache.get(cacheKey);
    if (!func) {
        func = isAsync
            ? new AsyncFunction(...validKeys, `return await (${expr})`)
            : new Function(...validKeys, `return ${expr}`);
        if (evaluatorCache.size >= MAX_EVALUATOR_CACHE_SIZE) {
            evaluatorCache.delete(evaluatorCache.keys().next().value);
        }
        evaluatorCache.set(cacheKey, func);
    }
    return func;
}

const createSafeEvaluator = (expr, ticketData, user = null, action = null, isAsync = false) => {
    const data = ticketData || {};

    // Inject helpers (defined first so ticketData keys cannot shadow helper names)
    const helpers = {
        format: (date, fmt) => date ? format(new Date(date), fmt, { locale: de }) : '',
        formatDistance: (d1, d2) => d1 && d2 ? formatDistance(new Date(d1), new Date(d2), { locale: de }) : '',
        addDays: (date, amount) => date ? addDays(new Date(date), amount) : null,
        subDays: (date, amount) => date ? subDays(new Date(date), amount) : null,
        now: new Date(),
        action: action || null,
        context: { user: user ? user.username : null },
        currentUser: () => user || {},
        firstName: (username) => {
            const displayName = getBackendDisplayName(username);
            return getFirstNameFromDisplayName(displayName);
        },
        lastName: (username) => {
            const displayName = getBackendDisplayName(username);
            return getLastNameFromDisplayName(displayName);
        },
        isAvailable: async (termin, date, excludeTicketId = null) => {
            if (!termin || !termin.room || !termin.start || !termin.end || !date) return true;
            const { checkRoomAvailability } = require('./caldav');
            return await checkRoomAvailability(termin.room, date, termin.start, termin.end, excludeTicketId);
        }
    };

    const validKeys = [];
    const validValues = [];
    for (const [k, v] of Object.entries(data)) {
        if (k !== 'ticket' && !Object.prototype.hasOwnProperty.call(helpers, k) && IDENTIFIER_REGEX.test(k)) {
            validKeys.push(k);
            validValues.push(v);
        }
    }

    validKeys.push('ticket');
    validValues.push(data);

    for (const [key, val] of Object.entries(helpers)) {
        validKeys.push(key);
        validValues.push(val);
    }

    const func = getCompiledEvaluator(expr, validKeys, isAsync);
    return () => func(...validValues);
};

function shouldRunValidation(validationDef, action = null) {
    if (!validationDef) return false;

    if (validationDef.actions) {
        const allowed = Array.isArray(validationDef.actions) ? validationDef.actions : [validationDef.actions];
        if (!action || !allowed.includes(action)) {
            return false;
        }
    }

    if (validationDef.exceptActions) {
        const excluded = Array.isArray(validationDef.exceptActions) ? validationDef.exceptActions : [validationDef.exceptActions];
        if (action && excluded.includes(action)) {
            return false;
        }
    }

    return true;
}

function evaluateTemplate(templateStr, ticketData, user = null) {
    if (typeof templateStr !== 'string') return templateStr;

    const singleMatch = templateStr.match(/^\{\{((?:[^}]|\}(?!\}))+)\}\}$/);
    if (singleMatch) {
        const expr = singleMatch[1];
        try {
            const evaluate = createSafeEvaluator(expr, ticketData, user);
            return evaluate();
        } catch (e) {
            console.warn(`Failed to evaluate expression: ${expr}`, e);
            return templateStr;
        }
    }

    return templateStr.replace(/\{\{(.+?)\}\}/g, (match, expr) => {
        try {
            const evaluate = createSafeEvaluator(expr, ticketData, user);
            const result = evaluate();
            return result === undefined || result === null ? '' : result;
        } catch (e) {
            console.warn(`Failed to evaluate expression: ${expr}`, e);
            return match;
        }
    });
}

function evaluateFields(fields, ticketData, user = null) {
    if (!fields) return [];

    return fields.map(field => {
        const evaluatedField = { ...field };

        for (const [key, value] of Object.entries(evaluatedField)) {
            if (key === 'default' || key === 'computed') continue;
            if (typeof value === 'string' && value.includes('{{')) {
                let val = evaluateTemplate(value, ticketData, user);
                if (['visible', 'readonly', 'required', 'optional', 'fixedLength', 'fixedOrder'].includes(key)) {
                    val = !!val;
                }
                evaluatedField[key] = val;
            }
        }

        return evaluatedField;
    });
}

function validateTicket(ticketData, workflow, formFields = null, user = null, action = null, options = {}) {
    const errors = [];
    const modifiedFields = options?.modifiedFields instanceof Set ? options.modifiedFields : null;

    const fieldsToValidate = formFields || workflow.fields || [];
    const evaluatedFields = evaluateFields(fieldsToValidate, ticketData, user);
    const asyncTasks = [];
    let cachedAllUsersPromise = null;
    const loadAllUsersOnce = () => {
        if (!cachedAllUsersPromise) {
            const { getUsers } = require('./auth');
            cachedAllUsersPromise = getUsers().catch(() => []);
        }
        return cachedAllUsersPromise;
    };

    for (const field of evaluatedFields) {
        const val = ticketData[field.name];
        const hasVal = val !== undefined && val !== null && val !== '';
        const shouldCheckValue = modifiedFields === null || modifiedFields.has(field.name);

        if (field.required && field.visible !== false && !hasVal) {
            errors.push(`Das Feld '${field.label || field.name}' ist ein Pflichtfeld.`);
        }

        // M2 / N18: Server-side Date, Time & numeric format validation
        if (shouldCheckValue && hasVal && field.type === 'Date' && !isValidIsoDate(val)) {
            errors.push(`Ungültiges Datum für '${field.label || field.name}' (erwartet YYYY-MM-DD).`);
        }
        if (shouldCheckValue && hasVal && field.type === 'Time' && !isValidTimeHHMM(val)) {
            errors.push(`Ungültige Uhrzeit für '${field.label || field.name}' (erwartet HH:mm).`);
        }
        if (shouldCheckValue && hasVal && (field.type === 'Integer' || field.type === 'Lesson') && (typeof val !== 'number' || !Number.isInteger(val))) {
            errors.push(`Ungültige Ganzzahl für '${field.label || field.name}'.`);
        }
        if (shouldCheckValue && hasVal && field.type === 'Decimal' && (typeof val !== 'number' || !Number.isFinite(val))) {
            errors.push(`Ungültige Zahl für '${field.label || field.name}'.`);
        }

        // H3-Rest: Server-side Select options allowlist
        if (shouldCheckValue && hasVal && field.type === 'Select' && Array.isArray(field.options) && field.options.length > 0) {
            const allowedOpts = new Set(field.options.map(o => (o && typeof o === 'object') ? o.value : o));
            const invalid = field.multiple === true
                ? (!Array.isArray(val) || val.some(v => !allowedOpts.has(v)))
                : !allowedOpts.has(val);
            if (invalid) {
                errors.push(`Ungültige Auswahl für '${field.label || field.name}'.`);
            }
        }

        // H3-Rest / N37: Server-side Termin room allowlist and time range check
        if (shouldCheckValue && hasVal && field.type === 'Termin') {
            if (typeof val !== 'object' || Array.isArray(val)) {
                errors.push(`Ungültiger Termin für '${field.label || field.name}'.`);
            } else {
                if (Array.isArray(field.rooms) && field.rooms.length > 0 && (!val.room || !field.rooms.includes(val.room))) {
                    errors.push(`Ungültiger Raum '${val.room || ''}' für '${field.label || field.name}'.`);
                }
                if (!isValidTimeHHMM(val.start) || !isValidTimeHHMM(val.end) || val.start >= val.end) {
                    errors.push(`Ungültiger Zeitraum für '${field.label || field.name}'.`);
                }
            }
        }

        // ObjectArray sub-field Select allowlist (e.g. Konferenz participant status)
        if (shouldCheckValue && hasVal && field.type === 'ObjectArray' && Array.isArray(val) && Array.isArray(field.items?.fields)) {
            for (const sf of field.items.fields) {
                if (sf.type === 'Select' && Array.isArray(sf.options) && sf.options.length > 0) {
                    const allowedSub = new Set(sf.options.map(o => (o && typeof o === 'object') ? o.value : o));
                    if (val.some(row => row && row[sf.name] !== undefined && row[sf.name] !== null && row[sf.name] !== '' && !allowedSub.has(row[sf.name]))) {
                        errors.push(`Ungültige Auswahl für '${sf.label || sf.name}' in '${field.label || field.name}'.`);
                    }
                }
            }
        }

        // H5: Server-side group membership check for User fields with configured groups
        if (
            shouldCheckValue &&
            field.type === 'User' &&
            Array.isArray(field.groups) &&
            field.groups.length > 0 &&
            !(field.allowFreetext === true || field.freetext === true)
        ) {
            const rawUserVal = ticketData[field.name];
            if (typeof rawUserVal === 'string' && rawUserVal.trim() !== '') {
                const targetUsername = rawUserVal.trim().toLowerCase();
                const allowedGroups = new Set([
                    ...field.groups,
                    'Administration',
                    ...(field.groups.includes('Abteilungsleitung') ? ['Schulleitung'] : [])
                ]);
                asyncTasks.push(
                    loadAllUsersOnce().then(allUsers => {
                        if (!Array.isArray(allUsers) || allUsers.length === 0) return;
                        const matched = allUsers.find(u => (u.username || '').toLowerCase() === targetUsername);
                        if (!matched || !(matched.groups || []).some(g => allowedGroups.has(g))) {
                            errors.push(`Benutzer '${rawUserVal}' gehört keiner zulässigen Gruppe für '${field.label || field.name}' an.`);
                        }
                    })
                );
            }
        }

        if (field.validation && field.visible !== false && shouldRunValidation(field.validation, action)) {
            try {
                const expr = field.validation.expression;
                const isAsync = expr && (expr.includes('isAvailable') || expr.includes('await'));
                const evaluate = createSafeEvaluator(expr, ticketData, user, action, isAsync);
                const res = evaluate();
                if (res instanceof Promise || (res && typeof res.then === 'function')) {
                    asyncTasks.push(
                        res.then(passed => {
                            if (!passed) {
                                errors.push(field.validation.message || `Validierung fehlgeschlagen für '${field.label || field.name}'`);
                            }
                        }).catch(e => {
                            console.error(`Error evaluating field validation for ${field.name}:`, e.message || e);
                            const isUserFacing = e.isValidationError || (e.message && e.message.startsWith('Kalender-Server'));
                            const msg = isUserFacing ? e.message : `Interner Fehler bei Validierung von '${field.label || field.name}'`;
                            errors.push(msg);
                        })
                    );
                } else {
                    if (!res) {
                        errors.push(field.validation.message || `Validierung fehlgeschlagen für '${field.label || field.name}'`);
                    }
                }
            } catch (e) {
                console.error(`Error evaluating field validation for ${field.name}:`, e.message || e);
                const isUserFacing = e.isValidationError || (e.message && e.message.startsWith('Kalender-Server'));
                const msg = isUserFacing ? e.message : `Interner Fehler bei Validierung von '${field.label || field.name}'`;
                errors.push(msg);
            }
        }
    }

    if (workflow.validations && Array.isArray(workflow.validations)) {
        for (const validation of workflow.validations) {
            if (shouldRunValidation(validation, action)) {
                try {
                    const expr = validation.expression;
                    const isAsync = expr && (expr.includes('isAvailable') || expr.includes('await'));
                    const evaluate = createSafeEvaluator(expr, ticketData, user, action, isAsync);
                    const res = evaluate();
                    if (res instanceof Promise || (res && typeof res.then === 'function')) {
                        asyncTasks.push(
                            res.then(passed => {
                                if (!passed) {
                                    errors.push(validation.message || `Validierung fehlgeschlagen: ${validation.name}`);
                                }
                            }).catch(e => {
                                console.error(`Error evaluating validation ${validation.name}:`, e.message || e);
                                const isUserFacing = e.isValidationError || (e.message && e.message.startsWith('Kalender-Server'));
                                const msg = isUserFacing ? e.message : `Interner Fehler bei Validierung: ${validation.name}`;
                                errors.push(msg);
                            })
                        );
                    } else {
                        if (!res) {
                            errors.push(validation.message || `Validierung fehlgeschlagen: ${validation.name}`);
                        }
                    }
                } catch (e) {
                    console.error(`Error evaluating validation ${validation.name}:`, e.message || e);
                    const isUserFacing = e.isValidationError || (e.message && e.message.startsWith('Kalender-Server'));
                    const msg = isUserFacing ? e.message : `Interner Fehler bei Validierung: ${validation.name}`;
                    errors.push(msg);
                }
            }
        }
    }

    if (asyncTasks.length > 0) {
        return Promise.all(asyncTasks).then(() => {
            const uniqueErrors = [...new Set(errors)];
            return { isValid: uniqueErrors.length === 0, errors: uniqueErrors };
        });
    }

    const uniqueErrors = [...new Set(errors)];
    return {
        isValid: uniqueErrors.length === 0,
        errors: uniqueErrors
    };
}

/**
 * Compute summary string from workflow template for search/display purposes.
 * Should be called before every ticket.save() to keep summary in sync.
 */
function computeSummary(ticketData, wf) {
    if (!wf || !wf.template) return undefined;
    try {
        const data = typeof ticketData.toObject === 'function' ? ticketData.toObject() : ticketData;
        const result = evaluateTemplate(wf.template, data);
        return typeof result === 'string' ? result.trim() : String(result || '').trim();
    } catch (e) {
        console.warn('[computeSummary] Error:', e.message);
        return undefined;
    }
}

function seedUserDisplayName(username, displayName) {
    if (!username || !displayName) return;
    userCache.set(String(username).toLowerCase(), {
        displayName: String(displayName),
        timestamp: Date.now()
    });
}

function clearValidationCaches() {
    userCache.clear();
    evaluatorCache.clear();
    pendingUserFetches.clear();
    lastBulkPreload = 0;
    lastBulkAttempt = 0;
}

module.exports = {
    createSafeEvaluator,
    shouldRunValidation,
    evaluateTemplate,
    evaluateFields,
    validateTicket,
    computeSummary,
    sanitizeSingleLine,
    sanitizeRichText,
    sanitizeFieldValue,
    sanitizeTicketInput,
    mergeWorkflowFields,
    filterWritableFields,
    preloadUserCache,
    getBackendDisplayName,
    seedUserDisplayName,
    getEvaluatorCacheSize: () => evaluatorCache.size,
    getUserCacheSize: () => userCache.size,
    clearValidationCaches
};
