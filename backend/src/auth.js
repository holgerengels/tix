const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const ldap = require('ldapjs');
const User = require('./models/user');
const { settings } = require('./settings');

const escapeLDAP = (str) => {
    if (!str) return '';
    return str.replace(/[\*\(\)\\\0]/g, function (char) {
        switch (char) {
            case '*': return '\\2a';
            case '(': return '\\28';
            case ')': return '\\29';
            case '\\': return '\\5c';
            case '\0': return '\\00';
            default: return char;
        }
    });
};

// RFC 4514 characters that carry structural meaning in DNs and must remain escaped after UTF-8 decoding (M8)
const RFC4514_ESCAPED_ASCII = new Set(['"', '+', ',', ';', '<', '>', '\\', '=', '#', ' ']);

const decodeDN = (dn) => {
    if (!dn) return '';
    const str = String(dn);
    return str.replace(/\\\\|(?:\\[0-9a-fA-F]{2})+|\\./g, (token) => {
        if (token.length === 2) {
            return token;
        }
        const hexBytes = token.slice(1).split('\\').map(h => parseInt(h, 16));
        const decoded = Buffer.from(hexBytes).toString('utf8');
        let out = '';
        for (let i = 0; i < decoded.length; i++) {
            const ch = decoded[i];
            const code = ch.charCodeAt(0);
            if (code === 0) {
                out += '\\00';
            } else if (RFC4514_ESCAPED_ASCII.has(ch)) {
                out += '\\' + ch;
            } else if (code < 0x20 || code === 0x7f) {
                out += '\\' + code.toString(16).padStart(2, '0');
            } else {
                out += ch;
            }
        }
        return out;
    });
};


// Load Settings
console.log(`[Auth] Settings loaded. DevMode: ${settings.devmode}`);

// Allow mock users only when devmode is strictly boolean `true`, or in tests without LDAP config (M28)
const isMockAuthMode = () => Boolean(
    settings.devmode === true || (process.env.NODE_ENV === 'test' && (!settings.server || !settings.server.ldap))
);

const MOCK_USERS = [
    { username: 'admin', password: 'password', groups: ['Administration'], displayName: 'Holger Engels', employeeId: 'h.engels' },
    { username: 'lehrer1', password: 'password', groups: ['Lehrkräfte'], displayName: 'Max Mustermann', employeeId: 'm.mustermann' },
    { username: 'lehrer2', password: 'password', groups: ['Lehrkräfte', 'Mensateam'], displayName: 'Sabine Keller', employeeId: 's.keller' },
    { username: 'schulleiter', password: 'password', groups: ['Schulleitung', 'Lehrkräfte'], displayName: 'Thomas Braun', employeeId: 't.braun' },
    { username: 'abteilungsleiter', password: 'password', groups: ['Abteilungsleitung', 'Lehrkräfte'], displayName: 'Claudia Richter', employeeId: 'c.richter' },
    { username: 'stundenplaner', password: 'password', groups: ['Stundenplanung', 'Lehrkräfte'], displayName: 'Stefan Hoffmann', employeeId: 's.hoffmann' },
    { username: 'vertretungsplaner', password: 'password', groups: ['Vertretungsplanung', 'Lehrkräfte'], displayName: 'Stefan Hoffmann', employeeId: 's.hoffmann' },
    { username: 'hausmeister', password: 'password', groups: ['Hausmeister'], displayName: 'Max Grau', employeeId: 'm.grau' },
    { username: 'netzwerker', password: 'password', groups: ['Netzwerkteam', 'Lehrkräfte'], displayName: 'Jens Schreiber', employeeId: 'j.schreiber' },
];

const JWT_SECRETS_PATH = path.join(__dirname, '../../config/jwt.json');
const JWT_ALGORITHM = 'HS256';

function loadJwtSecrets() {
    let jwtSecret = process.env.JWT_SECRET || settings.server?.jwtSecret || '';
    let refreshSecret = process.env.JWT_REFRESH_SECRET || settings.server?.refreshSecret || '';

    if (jwtSecret && refreshSecret) {
        return { jwtSecret, refreshSecret };
    }

    // In tests, avoid touching config/jwt.json on disk; use ephemeral random secrets per process
    if (process.env.NODE_ENV === 'test') {
        return {
            jwtSecret: jwtSecret || crypto.randomBytes(64).toString('hex'),
            refreshSecret: refreshSecret || crypto.randomBytes(64).toString('hex')
        };
    }

    // Try loading persisted secrets from config/jwt.json
    let persisted = {};
    try {
        if (fs.existsSync(JWT_SECRETS_PATH)) {
            persisted = JSON.parse(fs.readFileSync(JWT_SECRETS_PATH, 'utf8')) || {};
        }
    } catch (err) {
        console.error(`[Auth] Error reading ${JWT_SECRETS_PATH}:`, err.message);
    }

    let generated = false;
    if (!jwtSecret) {
        if (typeof persisted.jwtSecret === 'string' && persisted.jwtSecret.length >= 32) {
            jwtSecret = persisted.jwtSecret;
        } else {
            jwtSecret = crypto.randomBytes(64).toString('hex');
            generated = true;
        }
    }
    if (!refreshSecret) {
        if (typeof persisted.refreshSecret === 'string' && persisted.refreshSecret.length >= 32) {
            refreshSecret = persisted.refreshSecret;
        } else {
            refreshSecret = crypto.randomBytes(64).toString('hex');
            generated = true;
        }
    }

    if (generated) {
        try {
            fs.mkdirSync(path.dirname(JWT_SECRETS_PATH), { recursive: true });
            fs.writeFileSync(
                JWT_SECRETS_PATH,
                JSON.stringify({ jwtSecret, refreshSecret }, null, 2),
                { mode: 0o600 }
            );
            console.log('[Auth] Generated and persisted new JWT secrets in config/jwt.json.');
        } catch (err) {
            console.warn(`[Auth] Could not persist JWT secrets to ${JWT_SECRETS_PATH} (${err.message}); using ephemeral secrets for this process.`);
        }
    }

    return { jwtSecret, refreshSecret };
}

const { jwtSecret: SECRET_KEY, refreshSecret: REFRESH_SECRET_KEY } = loadJwtSecrets();
const ACCESS_TOKEN_EXPIRY = '1h';
const REFRESH_TOKEN_EXPIRY = (settings.server && settings.server.refreshTokenExpiry) || '30d';
const MAX_SESSION_EXTEND_SECONDS = 12 * 60 * 60; // Cap /extend sliding session at 12 hours without re-auth/refresh

const LDAP_CONNECT_TIMEOUT = 5000;
const LDAP_TIMEOUT = 10000;
const LDAP_HARD_TIMEOUT = 15000;

const createLdapClient = (ldapConfig) => ldap.createClient({
    url: ldapConfig.url,
    connectTimeout: LDAP_CONNECT_TIMEOUT,
    timeout: LDAP_TIMEOUT,
    idleTimeout: LDAP_TIMEOUT
});

const safeUnbind = (client) => {
    if (!client) return;
    try { client.unbind(); } catch (_) {}
};

const safeDestroy = (client) => {
    if (!client) return;
    try {
        if (typeof client.destroy === 'function') client.destroy();
        else client.unbind();
    } catch (_) {}
};

const mergeSubstituteGroups = async (username, groups) => {
    try {
        const substitutedUsers = await User.find({ substitutedBy: username });
        if (substitutedUsers.length > 0) {
            const extraGroups = substitutedUsers
                .flatMap(u => u.groups || [])
                .filter(g => g !== 'Administration' && !groups.includes(g));
            if (extraGroups.length > 0) {
                groups.push(...extraGroups);
                const substitutedNames = substitutedUsers.map(u => u.username).join(', ');
                console.log(`[Auth] Merged substitute groups for ${username} (substituting ${substitutedNames}): +${extraGroups.join(', ')}`);
            }
        }
    } catch (e) {
        console.error('[Auth] Error merging substitute groups:', e.message);
    }
    return groups;
};

const login = async (username, password, isPwa) => {
    // Strictly reject missing, non-string, oversized, or control-char credentials before logging or LDAP lookup (K2 & N20).
    if (typeof username !== 'string' || typeof password !== 'string') {
        return null;
    }
    if (/[\r\n\0]/.test(username) || password.length === 0 || password.length > 1024) {
        return null;
    }
    username = username.trim().toLowerCase();
    if (!username || username.length > 128) {
        return null;
    }
    console.log(`[Auth] Attempting login for user: ${JSON.stringify(username)} (PWA: ${!!isPwa})`);

    // 1. DevMode / Mock Check
    if (isMockAuthMode()) {
        const user = MOCK_USERS.find(u => u.username === username && u.password === password);
        if (user) {
            console.log(`[Auth] Mock login successful for ${username}`);

            // Auto create/update in MongoDB
            try {
                await User.findOneAndUpdate(
                    { username: user.username },
                    {
                        username: user.username,
                        displayName: user.displayName,
                        employeeId: user.employeeId || '',
                        groups: user.groups,
                        lastSeenInLdap: new Date()
                    },
                    { upsert: true }
                );
            } catch (err) {
                console.error(`[Auth] Error auto-creating mock user ${user.username} in Mongo:`, err.message);
            }

            const groups = [...user.groups];
            await mergeSubstituteGroups(user.username, groups);

            const lowerUsername = user.username.toLowerCase();
            const sessionStart = Math.floor(Date.now() / 1000);
            const token = jwt.sign({ username: lowerUsername, groups, sessionStart }, SECRET_KEY, { algorithm: JWT_ALGORITHM, expiresIn: ACCESS_TOKEN_EXPIRY });
            const result = { token, user: { username: lowerUsername, groups } };
            if (isPwa) result.refreshToken = generateRefreshToken(lowerUsername, groups);
            return result;
        }
    }

    // 2. LDAP Auth
    if (!settings.server || !settings.server.ldap) {
        console.error('[Auth] LDAP settings missing');
        return null;
    }

    const ldapConfig = settings.server.ldap;

    return new Promise((resolve) => {
        let settled = false;
        let userClient = null;
        const client = createLdapClient(ldapConfig);

        const finish = (value) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(value);
        };

        const timer = setTimeout(() => {
            console.error(`[Auth] LDAP Login timeout for ${username}`);
            safeDestroy(userClient);
            safeDestroy(client);
            finish(null);
        }, LDAP_HARD_TIMEOUT);
        if (typeof timer.unref === 'function') timer.unref();

        client.on('error', (err) => {
            console.error('[Auth] LDAP Client Error:', err);
            safeDestroy(userClient);
            safeDestroy(client);
            finish(null);
        });

        // A. Bind with Service Account
        client.bind(ldapConfig.binddn, ldapConfig.bindpw, (err) => {
            if (settled) return;
            if (err) {
                console.error('[Auth] LDAP Bind Error:', err);
                safeUnbind(client);
                return finish(null);
            }

            // B. Search for User
            // Filter: (&(userfilter)(sAMAccountName=username))
            const escapedUsername = escapeLDAP(username);
            const filter = `(&${ldapConfig.userfilter}(sAMAccountName=${escapedUsername}))`;
            const opts = {
                filter: filter,
                scope: 'sub',
                attributes: ['dn', 'memberOf', 'givenName', 'sn', 'givenname', 'employeeID']
            };

            try {
                client.search(ldapConfig.basedn, opts, (err, searchRes) => {
                if (settled) return;
                if (err) {
                    console.error('[Auth] LDAP Search Error:', err);
                    safeUnbind(client);
                    return finish(null);
                }

                let userEntry = null;

                searchRes.on('searchEntry', (entry) => {
                    if (entry.object) {
                        userEntry = entry.object;
                    } else {
                        // Fallback: Parse attributes manually
                        userEntry = { dn: entry.objectName.toString() };
                        if (entry.attributes) {
                            entry.attributes.forEach(attr => {
                                // attr.type is the name
                                const values = attr.values;
                                userEntry[attr.type] = values;
                                if (attr.type === 'distinguishedName') {
                                    userEntry.dn = Array.isArray(values) ? values[0] : values;
                                }
                            });
                        }
                    }
                });

                searchRes.on('end', (result) => {
                    if (settled) return;
                    if (result.status !== 0) {
                        console.error('[Auth] LDAP Search Status:', result.status);
                        safeUnbind(client);
                        return finish(null);
                    }

                    if (!userEntry) {
                        console.log(`[Auth] User ${username} not found in LDAP`);
                        safeUnbind(client);
                        return finish(null);
                    }

                    // C. Verify Password (Bind as User)
                    const bindDn = decodeDN(userEntry.dn);
                    if (!bindDn || typeof password !== 'string' || password.length === 0) {
                        safeUnbind(client);
                        return finish(null);
                    }

                    userClient = createLdapClient(ldapConfig);
                    userClient.on('error', (userErr) => {
                        console.error(`[Auth] LDAP User Client Error for ${username}:`, userErr);
                        safeDestroy(userClient);
                        safeUnbind(client);
                        finish(null);
                    });

                    try {
                        userClient.bind(bindDn, password, async (err) => {
                        if (settled) return;
                        try {
                            if (err) {
                                console.log(`[Auth] Password check failed for ${username}`);
                                safeUnbind(userClient);
                                safeUnbind(client);
                                return finish(null);
                            }

                            // Success! Process Groups
                            safeUnbind(userClient);
                            safeUnbind(client);

                            let employeeId = userEntry.employeeID || userEntry.employeeid || '';
                            if (Array.isArray(employeeId)) employeeId = employeeId[0];

                            const groups = [];
                            const rawGroups = Array.isArray(userEntry.memberOf) ? userEntry.memberOf : [userEntry.memberOf];

                            // memberOf format: CN=Groupname,OU=...,DC=...
                            // We need to parse CN, check prefix, and strip it.
                            const prefix = ldapConfig.groupprefix || '';

                            if (rawGroups) {
                                rawGroups.forEach(groupDn => {
                                    if (!groupDn) return;
                                    // Extract CN
                                    const match = groupDn.match(/^CN=([^,]+)/i);
                                    if (match) {
                                        const cn = match[1];
                                        if (cn.startsWith(prefix)) {
                                            groups.push(cn.substring(prefix.length));
                                        }
                                    }
                                });
                            }

                            // Resolve displayName
                            let givenName = userEntry.givenName || userEntry.givenname || '';
                            let sn = userEntry.sn || '';
                            if (Array.isArray(givenName)) givenName = givenName[0];
                            if (Array.isArray(sn)) sn = sn[0];
                            const displayName = [givenName, sn].filter(Boolean).join(' ') || username;

                            console.log(`[Auth] LDAP Login successful for ${username}. Groups: ${groups.join(', ')}`);

                            // Auto create/update in MongoDB
                            try {
                                await User.findOneAndUpdate(
                                    { username: username },
                                    {
                                        username: username,
                                        displayName: displayName,
                                        employeeId: employeeId,
                                        groups: groups,
                                        lastSeenInLdap: new Date()
                                    },
                                    { upsert: true }
                                );
                            } catch (mongoErr) {
                                console.error(`[Auth] Error auto-creating LDAP user ${username} in Mongo:`, mongoErr.message);
                            }

                            await mergeSubstituteGroups(username, groups);

                            const lowerUsername = username.toLowerCase();
                            const sessionStart = Math.floor(Date.now() / 1000);
                            const token = jwt.sign({ username: lowerUsername, groups: groups, sessionStart }, SECRET_KEY, { algorithm: JWT_ALGORITHM, expiresIn: ACCESS_TOKEN_EXPIRY });
                            const result = { token, user: { username: lowerUsername, groups: groups } };
                            if (isPwa) result.refreshToken = generateRefreshToken(lowerUsername, groups);
                            finish(result);
                        } catch (bindCallbackErr) {
                            console.error(`[Auth] Unexpected error after LDAP bind for ${username}:`, bindCallbackErr);
                            safeUnbind(userClient);
                            safeUnbind(client);
                            finish(null);
                        }
                        });
                    } catch (bindSyncErr) {
                        console.error(`[Auth] Synchronous LDAP user bind error:`, bindSyncErr.message);
                        safeDestroy(userClient);
                        safeUnbind(client);
                        finish(null);
                    }
                });

                searchRes.on('error', (err) => {
                    console.error('[Auth] LDAP Search Event Error:', err);
                    safeUnbind(client);
                    finish(null);
                });
                });
            } catch (searchSyncErr) {
                console.error('[Auth] Synchronous LDAP search error:', searchSyncErr.message);
                safeUnbind(client);
                finish(null);
            }
        });
    });
};

const verifyToken = (req, res, next) => {
    const authHeader = req.headers['authorization'];
    if (!authHeader) return res.status(401).json({ message: 'No token provided' });

    const parts = authHeader.split(' ');
    if (parts.length !== 2 || parts[0] !== 'Bearer') {
        return res.status(401).json({ message: 'Invalid token format' });
    }

    jwt.verify(parts[1], SECRET_KEY, { algorithms: [JWT_ALGORITHM] }, (err, decoded) => {
        if (err || !decoded || typeof decoded.exp !== 'number' || decoded.type === 'refresh') {
            return res.status(401).json({ message: 'Failed to authenticate token' });
        }
        if (decoded.username) {
            decoded.username = decoded.username.toLowerCase();
        }
        req.user = decoded;
        next();
    });
};

const ldapCache = new Map();
const CACHE_TTL = 5 * 60 * 1000; // 5 minutes
const ALL_LDAP_USERS_CACHE_KEY = '__all__';
let pendingLdapFetch = null;

// M24: Only accept explicit employeeId stored from LDAP/Admin, never derive from self-editable notificationUri
const resolveEmployeeIdFromUserDoc = (u) => (u && u.employeeId ? String(u.employeeId).trim() : '');

const filterUsersByGroups = (users, filterGroups) => {
    if (filterGroups && filterGroups.length > 0) {
        return users.filter(u => u.groups && u.groups.some(g => filterGroups.includes(g)));
    }
    return users;
};

const fetchUsersFromLdap = (ldapConfig) => new Promise((resolve) => {
    let settled = false;
    const client = createLdapClient(ldapConfig);

    const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
    };

    const fail = (label, err) => {
        safeDestroy(client);
        console.error(`[Auth] ${label}:`, err);
        finish({ users: [], failed: true });
    };

    const timer = setTimeout(() => {
        fail('LDAP Timeout (getUsers)', new Error(`Timed out after ${LDAP_HARD_TIMEOUT}ms`));
    }, LDAP_HARD_TIMEOUT);
    if (typeof timer.unref === 'function') timer.unref();

    client.on('error', (err) => fail('LDAP Client Error (getUsers)', err));

    client.bind(ldapConfig.binddn, ldapConfig.bindpw, (err) => {
        if (settled) return;
        if (err) return fail('LDAP Bind Error (getUsers)', err);

        const opts = {
            filter: ldapConfig.userfilter,
            scope: 'sub',
            attributes: ['sAMAccountName', 'memberOf', 'givenName', 'sn', 'employeeID'],
            paged: { pageSize: 500 }
        };

        client.search(ldapConfig.basedn, opts, (err, searchRes) => {
            if (settled) return;
            if (err) return fail('LDAP Search Error (getUsers)', err);

            const foundUsers = [];
            searchRes.on('searchEntry', (entry) => {
                let userAttributes = entry.object;
                if (!userAttributes) {
                    userAttributes = {};
                    if (entry.attributes) {
                        entry.attributes.forEach(attr => {
                            const values = attr.values;
                            userAttributes[attr.type] = Array.isArray(values) && values.length === 1 ? values[0] : values;
                            if (attr.type === 'sAMAccountName' && Array.isArray(values) && values.length > 0) {
                                userAttributes.sAMAccountName = values[0];
                            }
                        });
                    }
                }

                if (!userAttributes) return;

                let username = userAttributes.sAMAccountName || userAttributes.samaccountname;
                if (Array.isArray(username)) username = username[0];
                if (!username) return;
                username = String(username).toLowerCase();

                let givenName = userAttributes.givenName || userAttributes.givenname || '';
                let sn = userAttributes.sn || '';
                if (Array.isArray(givenName)) givenName = givenName[0];
                if (Array.isArray(sn)) sn = sn[0];
                const displayName = [givenName, sn].filter(Boolean).join(' ') || username;

                let employeeId = userAttributes.employeeID || userAttributes.employeeid || '';
                if (Array.isArray(employeeId)) employeeId = employeeId[0];

                const groups = [];
                let rawGroups = userAttributes.memberOf || userAttributes.memberof;
                if (rawGroups) {
                    if (!Array.isArray(rawGroups)) rawGroups = [rawGroups];
                    const prefix = ldapConfig.groupprefix || '';
                    rawGroups.forEach(groupDn => {
                        const match = groupDn.match(/^CN=([^,]+)/i);
                        if (match && match[1].startsWith(prefix)) {
                            groups.push(match[1].substring(prefix.length));
                        }
                    });
                }

                foundUsers.push({ username, groups, displayName, employeeId: employeeId || '' });
            });

            searchRes.on('end', () => {
                safeUnbind(client);
                finish({ users: foundUsers, failed: false });
            });

            searchRes.on('error', (err) => fail('LDAP Search Stream Error', err));
        });
    });
});

const getUsers = async (filterGroups = [], forceFetch = false) => {
    // 1. LDAP query with caching when not in DevMode (forceFetch bypasses cache)
    if (settings.devmode !== true && settings.server && settings.server.ldap) {
        const now = Date.now();
        const cached = ldapCache.get(ALL_LDAP_USERS_CACHE_KEY);

        if (!forceFetch && cached && (now - cached.timestamp < CACHE_TTL)) {
            return filterUsersByGroups(cached.users, filterGroups);
        }

        const ldapConfig = settings.server.ldap;
        try {
            let result;
            if (!forceFetch && pendingLdapFetch) {
                result = await pendingLdapFetch;
            } else {
                const promise = fetchUsersFromLdap(ldapConfig);
                if (!forceFetch) pendingLdapFetch = promise;
                try {
                    result = await promise;
                } finally {
                    if (pendingLdapFetch === promise) pendingLdapFetch = null;
                }
            }

            if (!result.failed && result.users.length > 0) {
                // Enrich missing employeeId from MongoDB (e.g. derived from notificationUri)
                try {
                    const dbUsers = await User.find({}, 'username employeeId notificationUri').lean();
                    const dbMap = new Map(dbUsers.map(u => [String(u.username || '').toLowerCase(), u]));
                    for (const u of result.users) {
                        if (!u.employeeId) {
                            const dbUser = dbMap.get(u.username);
                            if (dbUser) {
                                u.employeeId = resolveEmployeeIdFromUserDoc(dbUser);
                            }
                        }
                    }
                } catch (dbErr) {
                    console.error('[Auth] Error enriching LDAP users from MongoDB:', dbErr.message);
                }

                ldapCache.set(ALL_LDAP_USERS_CACHE_KEY, {
                    users: result.users,
                    timestamp: Date.now()
                });

                return filterUsersByGroups(result.users, filterGroups);
            }

            if (forceFetch) {
                return [];
            }
        } catch (err) {
            console.error('[Auth] General Error in getUsers:', err);
            if (forceFetch) {
                return [];
            }
        }
    }

    // 2. Fallback / DevMode: Load from MongoDB
    let users = [];
    try {
        const dbUsers = await User.find({}).lean();
        users = dbUsers.map(u => ({
            username: u.username,
            displayName: u.displayName || u.username,
            employeeId: resolveEmployeeIdFromUserDoc(u),
            groups: u.groups || []
        }));
    } catch (err) {
        console.error('[Auth] Error fetching users from MongoDB:', err.message);
    }

    // 3. In DevMode / test mock mode, merge with MOCK_USERS to ensure they are always visible
    if (isMockAuthMode()) {
        MOCK_USERS.forEach(mockUser => {
            const existing = users.find(u => u.username === mockUser.username);
            if (existing) {
                if (!existing.displayName || existing.displayName === existing.username) {
                    existing.displayName = mockUser.displayName;
                }
                if (!existing.groups || existing.groups.length === 0) {
                    existing.groups = mockUser.groups;
                }
                existing.employeeId = mockUser.employeeId || '';
            } else {
                users.push({
                    username: mockUser.username,
                    displayName: mockUser.displayName,
                    employeeId: mockUser.employeeId || '',
                    groups: mockUser.groups
                });
            }
        });
    }

    // 4. Apply group filtering
    return filterUsersByGroups(users, filterGroups);
};

const getGroups = async () => {
    const allUsers = await getUsers([], false);
    const groupSet = new Set();
    allUsers.forEach(u => {
        (u.groups || []).forEach(g => groupSet.add(g));
    });
    return Array.from(groupSet).sort((a, b) => a.localeCompare(b, 'de'));
};

const getUser = async (username) => {
    username = username.toLowerCase();

    // 1. Try to find in MongoDB first
    try {
        const mongoUser = await User.findOne({ username });
        if (mongoUser) {
            let displayName = mongoUser.displayName || mongoUser.username;
            if (isMockAuthMode() && displayName === mongoUser.username) {
                const mockUser = MOCK_USERS.find(u => u.username === username);
                if (mockUser) displayName = mockUser.displayName;
            }
            return {
                username: mongoUser.username,
                displayName,
                employeeId: resolveEmployeeIdFromUserDoc(mongoUser)
            };
        }
    } catch (err) {
        console.error(`[Auth] Error finding user ${username} in MongoDB:`, err.message);
    }

    // 2. DevMode / Mock Check
    if (settings.devmode === true || !settings.server || !settings.server.ldap) {
        const user = MOCK_USERS.find(u => u.username === username);
        if (user) {
            return { username: user.username, displayName: user.displayName || user.username, employeeId: user.employeeId || '' };
        }
        return { username, displayName: username, employeeId: '' };
    }

    // 3. LDAP fallback
    const ldapConfig = settings.server.ldap;
    try {
        return await new Promise((resolve) => {
            let settled = false;
            const client = createLdapClient(ldapConfig);
            const fallbackUser = { username, displayName: username, employeeId: '' };

            const finish = (value) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolve(value);
            };

            const timer = setTimeout(() => {
                console.error(`[Auth] LDAP Timeout (getUser: ${username})`);
                safeDestroy(client);
                finish(fallbackUser);
            }, LDAP_HARD_TIMEOUT);
            if (typeof timer.unref === 'function') timer.unref();

            client.on('error', (err) => {
                console.error('[Auth] LDAP Client Error (getUser):', err);
                safeDestroy(client);
                finish(fallbackUser);
            });

            client.bind(ldapConfig.binddn, ldapConfig.bindpw, (err) => {
                if (settled) return;
                if (err) {
                    safeUnbind(client);
                    console.error('[Auth] LDAP Bind Error (getUser):', err);
                    return finish(fallbackUser);
                }

                const escapedUsername = escapeLDAP(username);
                const filter = `(&${ldapConfig.userfilter}(sAMAccountName=${escapedUsername}))`;
                const opts = {
                    filter: filter,
                    scope: 'sub',
                    attributes: ['sAMAccountName', 'givenName', 'sn', 'employeeID']
                };

                try {
                    client.search(ldapConfig.basedn, opts, (err, searchRes) => {
                        if (settled) return;
                        if (err) {
                            safeUnbind(client);
                            return finish(fallbackUser);
                        }

                        let result = { ...fallbackUser };

                        searchRes.on('searchEntry', (entry) => {
                            let userAttributes = entry.object;
                            if (!userAttributes) {
                                userAttributes = {};
                                if (entry.attributes) {
                                    entry.attributes.forEach(attr => {
                                        const values = attr.values;
                                        userAttributes[attr.type] = Array.isArray(values) && values.length === 1 ? values[0] : values;
                                    });
                                }
                            }

                            let givenName = userAttributes.givenName || userAttributes.givenname || '';
                            let sn = userAttributes.sn || '';
                            if (Array.isArray(givenName)) givenName = givenName[0];
                            if (Array.isArray(sn)) sn = sn[0];
                            result.displayName = [givenName, sn].filter(Boolean).join(' ') || username;

                            let empId = userAttributes.employeeID || userAttributes.employeeid || '';
                            if (Array.isArray(empId)) empId = empId[0];
                            result.employeeId = empId || '';
                        });

                        searchRes.on('end', () => {
                            safeUnbind(client);
                            finish(result);
                        });

                        searchRes.on('error', () => {
                            safeUnbind(client);
                            finish(result);
                        });
                    });
                } catch (syncErr) {
                    safeUnbind(client);
                    finish(fallbackUser);
                }
            });
        });
    } catch (err) {
        console.error('[Auth] General Error in getUser:', err);
        return { username, displayName: username };
    }
};


const generateRefreshToken = (username, groups) => {
    const lowerUsername = (username || '').toLowerCase();
    return jwt.sign({ username: lowerUsername, groups, type: 'refresh' }, REFRESH_SECRET_KEY, { algorithm: JWT_ALGORITHM, expiresIn: REFRESH_TOKEN_EXPIRY });
};

const refreshAccessToken = async (refreshToken) => {
    try {
        if (typeof refreshToken !== 'string' || !refreshToken) return null;
        const decoded = jwt.verify(refreshToken, REFRESH_SECRET_KEY, { algorithms: [JWT_ALGORITHM] });
        if (decoded.type !== 'refresh') {
            console.log('[Auth] Token is not a refresh token');
            return null;
        }
        const lowerUsername = (decoded.username || '').toLowerCase();
        let groups = Array.isArray(decoded.groups) ? [...decoded.groups] : [];

        // In LDAP mode, revalidate user existence and current group membership instead of trusting stale 30d token groups
        if (!isMockAuthMode() && settings.server && settings.server.ldap) {
            const currentUsers = await getUsers([], false);
            if (currentUsers.length > 0) {
                const liveUser = currentUsers.find(u => (u.username || '').toLowerCase() === lowerUsername);
                if (!liveUser) {
                    console.warn(`[Auth] Refresh denied: user ${lowerUsername} no longer present in LDAP.`);
                    return null;
                }
                groups = Array.isArray(liveUser.groups) ? [...liveUser.groups] : [];
            }
        }

        await mergeSubstituteGroups(lowerUsername, groups);
        const sessionStart = Math.floor(Date.now() / 1000);
        const newAccessToken = jwt.sign(
            { username: lowerUsername, groups, sessionStart },
            SECRET_KEY,
            { algorithm: JWT_ALGORITHM, expiresIn: ACCESS_TOKEN_EXPIRY }
        );
        return { token: newAccessToken, user: { username: lowerUsername, groups } };
    } catch (err) {
        console.log('[Auth] Refresh token invalid or expired:', err.message);
        return null;
    }
};

const extendAccessToken = (username, groups, sessionStart = null) => {
    const nowSec = Math.floor(Date.now() / 1000);
    const effectiveStart = typeof sessionStart === 'number' ? sessionStart : nowSec;
    if (nowSec - effectiveStart > MAX_SESSION_EXTEND_SECONDS) {
        return null;
    }
    const lowerUsername = (username || '').toLowerCase();
    const token = jwt.sign(
        { username: lowerUsername, groups: groups, sessionStart: effectiveStart },
        SECRET_KEY,
        { algorithm: JWT_ALGORITHM, expiresIn: ACCESS_TOKEN_EXPIRY }
    );
    return { token, user: { username: lowerUsername, groups } };
};

const isDevMode = () => settings.devmode === true;


const getUserSettings = async (username) => {
    username = username.toLowerCase();
    try {
        const user = await User.findOne({ username });
        return {
            notificationUri: user ? user.notificationUri || '' : '',
            substitutedBy: user ? user.substitutedBy || [] : []
        };
    } catch (err) {
        console.error(`[Auth] Error fetching user settings for ${username}:`, err.message);
        return { notificationUri: '', substitutedBy: [] };
    }
};

const MAX_NOTIFICATION_CHANNELS = 3;
const MAX_NOTIFICATION_URI_LENGTH = 500;

function validationErr(message) {
    const err = new Error(message);
    err.statusCode = 400;
    err.isValidationError = true;
    return err;
}

function normalizeNotificationUri(uri) {
    if (!uri || typeof uri !== 'string' || uri.trim() === '') return '';
    if (uri.length > MAX_NOTIFICATION_URI_LENGTH || /[\r\n\0]/.test(uri)) {
        throw validationErr('Benachrichtigungskanal ist zu lang oder enthält unzulässige Steuerzeichen.');
    }

    const allowedProtocols = process.env.NODE_ENV === 'test' ? ['mailto', 'nctalk', 'test'] : ['mailto', 'nctalk'];
    const normalized = [];

    for (const rawItem of uri.split(',')) {
        const trimmed = rawItem.trim();
        if (!trimmed) continue;
        const colonIndex = trimmed.indexOf(':');
        if (colonIndex === -1) {
            throw validationErr(`Ungültiger Benachrichtigungskanal '${trimmed}': Protokoll-Präfix fehlt (z. B. 'mailto:' oder 'nctalk:').`);
        }
        const protocol = trimmed.substring(0, colonIndex).toLowerCase();
        const address = trimmed.substring(colonIndex + 1).trim();

        if (!allowedProtocols.includes(protocol)) {
            throw validationErr(`Unbekanntes Protokoll '${protocol}:' im Benachrichtigungskanal. Erlaubt sind: mailto, nctalk.`);
        }
        if (!address || /[;\s]/.test(address)) {
            throw validationErr(`Ungültige Adresse für Kanal '${protocol}:'. Einzeladresse ohne Leerzeichen oder Semikolon erforderlich.`);
        }
        if (protocol === 'mailto' && !/^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(address)) {
            throw validationErr(`Ungültige E-Mail-Adresse '${address}' für mailto: Kanal.`);
        }

        const entry = `${protocol}:${address}`;
        if (!normalized.includes(entry)) normalized.push(entry);
    }

    if (normalized.length > MAX_NOTIFICATION_CHANNELS) {
        throw validationErr(`Maximal ${MAX_NOTIFICATION_CHANNELS} Benachrichtigungskanäle erlaubt.`);
    }

    return normalized.join(', ');
}

const updateUserSettings = async (username, newSettings) => {
    username = username.toLowerCase();
    try {
        const update = {};
        if (newSettings.notificationUri !== undefined) {
            update.notificationUri = normalizeNotificationUri(newSettings.notificationUri);
        }
        if (newSettings.substitutedBy !== undefined) {
            if (!Array.isArray(newSettings.substitutedBy) || !newSettings.substitutedBy.every(u => typeof u === 'string')) {
                const err = new Error('substitutedBy must be an array of usernames');
                err.statusCode = 400;
                err.isValidationError = true;
                throw err;
            }
            update.substitutedBy = newSettings.substitutedBy.map(u => u.trim().toLowerCase()).filter(Boolean);
        }
        await User.findOneAndUpdate(
            { username },
            { $set: update },
            { upsert: true }
        );
        console.log(`[Auth] Settings updated in Mongo for ${username}:`, newSettings);
    } catch (err) {
        console.error(`[Auth] Error updating user settings for ${username}:`, err.message);
        throw err;
    }
};

module.exports = {
    login,
    verifyToken,
    getUsers,
    getGroups,
    getUser,
    isDevMode,
    getUserSettings,
    updateUserSettings,
    normalizeNotificationUri,
    refreshAccessToken,
    extendAccessToken,
    generateRefreshToken,
    decodeDN,
    ...(process.env.NODE_ENV === 'test' ? { _testSecrets: { SECRET_KEY, REFRESH_SECRET_KEY } } : {})
};
