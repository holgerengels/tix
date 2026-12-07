import { format, formatDistance, addDays, subDays } from 'date-fns';
import { de } from 'date-fns/locale';
import { useUsersStore } from '../stores/users';

// Lazy-initialized users store instance for lookupUserEmail helper
let _usersStore = null;
const getUsersStore = () => {
    if (!_usersStore) {
        try {
            _usersStore = useUsersStore();
        } catch (e) {
            // May fail if called outside Vue/Pinia context
        }
    }
    return _usersStore;
};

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

const MAX_EVALUATOR_CACHE_SIZE = 500;
const evaluatorCache = new Map();

/**
 * Compile and cache a function by key with bounded cache size to avoid repeated JIT compilation.
 */
export function getCachedFunction(cacheKey, compileFn) {
    let func = evaluatorCache.get(cacheKey);
    if (!func) {
        func = compileFn();
        if (evaluatorCache.size >= MAX_EVALUATOR_CACHE_SIZE) {
            evaluatorCache.delete(evaluatorCache.keys().next().value);
        }
        evaluatorCache.set(cacheKey, func);
    }
    return func;
}

export function getEvaluatorCacheSize() {
    return evaluatorCache.size;
}

export function clearEvaluatorCache() {
    evaluatorCache.clear();
}

const createSafeEvaluator = (expr, ticketData, action = null) => {
    // We cannot just use Object.keys(ticketData) because Vue needs to track GET requests
    // for specific properties inside the expression, even if they don't exist on the object yet.
    // By passing 'ticket' as the proxy itself, evaluating `ticket.breakfast` will trigger
    // Vue's reactive getter for 'breakfast' and correctly register the dependency!

    // Wait, some expressions use variables directly without 'ticket.', so we must still inject them.
    // But to preserve reactivity on missing keys, we can use a `with (ticketData)` block 
    // inside the evaluator function! A `with` statement will intercept all variable reads 
    // and route them through the proxy getter.

    // Inject helpers
    const helpers = {
        format: (date, fmt) => date ? format(new Date(date), fmt, { locale: de }) : '',
        formatDistance: (d1, d2) => d1 && d2 ? formatDistance(new Date(d1), new Date(d2), { locale: de }) : '',
        addDays: (date, amount) => date ? addDays(new Date(date), amount) : null,
        subDays: (date, amount) => date ? subDays(new Date(date), amount) : null,
        now: new Date(),
        currentUser: () => {
            try {
                return JSON.parse(localStorage.getItem('user') || '{}');
            } catch (e) {
                return {};
            }
        },
        context: { 
            get user() {
                try {
                    return JSON.parse(localStorage.getItem('user') || '{}').username;
                } catch (e) {
                    return null;
                }
            }
        },
        lookupUserEmail: (username) => {
            if (!username) return null;
            const store = getUsersStore();
            if (!store) return null;
            const userData = store.getUserData(username);
            if (userData && userData.employeeId) {
                return `${userData.employeeId}@valckenburgschule.de`;
            }
            return null;
        },
        lookupGroupUsers: (groups) => {
            const store = getUsersStore();
            if (!store || typeof store.getUsersForGroups !== 'function') return [];
            const users = store.getUsersForGroups(groups);
            return users.map(u => {
                const email = u.employeeId ? `${u.employeeId}@valckenburgschule.de` : undefined;
                return {
                    name: u.username,
                    ...(email ? { email } : {}),
                    status: 'eingeladen'
                };
            });
        },
        firstName: (username) => {
            if (!username) return '';
            const store = getUsersStore();
            const displayName = store ? store.getDisplayName(username) : username;
            return getFirstNameFromDisplayName(displayName);
        },
        lastName: (username) => {
            if (!username) return '';
            const store = getUsersStore();
            const displayName = store ? store.getDisplayName(username) : username;
            return getLastNameFromDisplayName(displayName);
        },
        action: action || null,
        isAvailable: () => true
    };

    const funcBody = `
        with(helpers) {
            with(ticket) {
                return ${expr};
            }
        }
    `;

    const func = getCachedFunction(`eval\0${expr}`, () => new Function('ticket', 'helpers', funcBody));
    const ticketArg = ticketData || {};
    return () => func(ticketArg, helpers);
};

export function evaluateTemplate(templateStr, ticketData) {
    if (typeof templateStr !== 'string') return templateStr;

    // Check if the string perfectly matches a single expression
    const singleMatch = templateStr.match(/^\{\{((?:[^}]|\}(?!\}))+)\}\}$/);
    if (singleMatch) {
        const expr = singleMatch[1];
        try {
            const evaluate = createSafeEvaluator(expr, ticketData);
            return evaluate(); // Return actual evaluated value instead of coercing to boolean
        } catch (e) {
            console.warn(`Failed to evaluate expression: ${expr}`, e);
            return templateStr;
        }
    }

    return templateStr.replace(/\{\{(.+?)\}\}/g, (match, expr) => {
        try {
            const evaluate = createSafeEvaluator(expr, ticketData);
            const result = evaluate();
            return result === undefined || result === null ? '' : result;
        } catch (e) {
            console.warn(`Failed to evaluate expression: ${expr}`, e);
            return match; // Keep original on error
        }
    });
}

const HIGHLIGHT_LEVELS = ['danger', 'warning', 'info', 'success'];

function evaluateHighlight(config, ticketData) {
    if (!config || typeof config !== 'object' || Array.isArray(config)) return null;
    return HIGHLIGHT_LEVELS.find(level => {
        const rule = config[level];
        return rule === true || (typeof rule === 'string' && rule.includes('{{') && !!evaluateTemplate(rule, ticketData));
    }) || null;
}

export function evaluateFields(fields, ticketData) {
    if (!fields) return [];

    return fields.map(field => {
        const evaluatedField = { ...field };

        // Evaluate all string properties of the field (except 'default' and 'computed', which are evaluated by computeFills)
        for (const [key, value] of Object.entries(evaluatedField)) {
            if (key === 'default' || key === 'computed') continue;
            if (key === 'highlight') {
                evaluatedField.highlight = evaluateHighlight(value, ticketData);
                continue;
            }
            if (typeof value === 'string' && value.includes('{{')) {
                let val = evaluateTemplate(value, ticketData);
                // Coerce boolean properties to handle undefined properly (e.g., v-if="undefined !== false" shows field)
                if (['visible', 'readonly', 'required', 'optional', 'fixedLength', 'fixedOrder'].includes(key)) {
                    val = !!val;
                }
                evaluatedField[key] = val;
            }
        }

        return evaluatedField;
    });
}
/**
 * Evaluates 'default' and 'computed' expressions on fields and returns derived values.
 * - default: only applied when the target field is currently empty
 * - computed: always applied, overwriting any existing value
 *
 * @param {Array} fields - Field definitions (may contain 'default' or 'computed' properties)
 * @param {Object} context - The data context (ticket data or row data for ObjectArrays)
 * @param {String|null} changedField - Optional name of the field that just changed; if provided,
 *                                     computed expressions are only evaluated if they reference changedField
 * @returns {Object} { defaults, computeds } maps of { fieldName: derivedValue }
 */
export function computeFills(fields, context, changedField = null) {
    if (!fields) return { defaults: {}, computeds: {} };

    const defaults = {};
    const computeds = {};
    for (const field of fields) {
        const isComputed = !!field.computed;
        const expr = field.computed || field.default;
        if (expr !== undefined && expr !== null) {
            if (isComputed && changedField) {
                if (field.name === changedField) continue;
                if (typeof expr === 'string') {
                    const depRegex = new RegExp(`\\b${changedField.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`);
                    if (!depRegex.test(expr)) continue;
                }
            }
            try {
                const value = typeof expr === 'string' ? evaluateTemplate(expr, context) : expr;
                if (value !== undefined && value !== null && value !== '') {
                    if (isComputed) {
                        computeds[field.name] = value;
                    } else {
                        defaults[field.name] = value;
                    }
                }
            } catch (e) {
                console.warn(`Failed to evaluate ${isComputed ? 'computed' : 'default'} for field ${field.name}:`, e);
            }
        }
    }
    return { defaults, computeds };
}

export function shouldRunValidation(validationDef, action = null) {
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

export function validateTicket(ticketData, workflow, formFields = null, action = null) {
    const errors = [];

    // 1. Validate required fields
    const fieldsToValidate = formFields || workflow.fields || [];
    const evaluatedFields = evaluateFields(fieldsToValidate, ticketData);

    evaluatedFields.forEach(field => {
        // Field is required AND it's not explicitly hidden
        if (field.required && field.visible !== false) {
            const val = ticketData[field.name];
            if (val === undefined || val === null || val === '') {
                errors.push(`Das Feld '${field.label || field.name}' ist ein Pflichtfeld.`);
            }
        }

        // Field-specific validation
        if (field.validation && field.visible !== false && shouldRunValidation(field.validation, action)) {
            try {
                const evaluate = createSafeEvaluator(field.validation.expression, ticketData, action);
                const passed = evaluate();
                if (!passed) {
                    errors.push(field.validation.message || `Validierung fehlgeschlagen für '${field.label || field.name}'`);
                }
            } catch (e) {
                console.error(`Error evaluating field validation for ${field.name}:`, e);
                errors.push(`Interner Fehler bei Validierung von '${field.label || field.name}'`);
            }
        }
    });

    // 2. Cross-field validations
    if (workflow.validations && Array.isArray(workflow.validations)) {
        workflow.validations.forEach(validation => {
            if (shouldRunValidation(validation, action)) {
                try {
                    const evaluate = createSafeEvaluator(validation.expression, ticketData, action);
                    const passed = evaluate();
                    if (!passed) {
                        errors.push(validation.message || `Validation failed: ${validation.name}`);
                    }
                } catch (e) {
                    console.error(`Error evaluating validation ${validation.name}:`, e);
                    errors.push(`Interner Fehler bei Validierung: ${validation.name}`);
                }
            }
        });
    }

    return {
        isValid: errors.length === 0,
        errors
    };
}
