const request = require('supertest');
const app = require('../src/server');
const mongoose = require('mongoose');
const { getTokens, clearDatabase, closeDatabase } = require('./setup');
const { loadBots } = require('../src/bots');

let tokens;

beforeAll(async () => {
    if (mongoose.connection.readyState !== 1) {
        await new Promise(resolve => mongoose.connection.once('connected', resolve));
    }
    await new Promise(resolve => setTimeout(resolve, 500));
    tokens = getTokens();
    loadBots();
});

beforeEach(async () => {
    await clearDatabase();
});

afterAll(async () => {
    await closeDatabase();
});

describe('Security and Authorization', () => {
    let ticketId;

    beforeEach(async () => {
        // Create a Stundenplan-Ticket as stundenplaner
        const res = await request(app)
            .post('/api/tickets')
            .set('Authorization', `Bearer ${tokens.stundenplaner}`)
            .send({
                type: 'Stundenplan-Ticket',
                title: 'Security Test Ticket',
                description: 'Testticket',
                day: 'Montag',
                dateFrom: '2025-01-01',
                lessons: { min: 1, max: 2 }
            });
        
        expect(res.status).toBe(201);
        ticketId = res.body._id;
    });

    it('should prevent reading and writing tickets for unauthorized users', async () => {
        // First verify that authorized user (stundenplaner) CAN read the ticket in the list.
        const readAuthorizedRes = await request(app)
            .get(`/api/tickets`)
            .set('Authorization', `Bearer ${tokens.stundenplaner}`);
        expect(readAuthorizedRes.status).toBe(200);
        const authorizedTickets = readAuthorizedRes.body.tickets || readAuthorizedRes.body;
        expect(authorizedTickets.some(t => t._id === ticketId)).toBe(true);

        // A Stundenplan-Ticket created by stundenplaner shouldn't be accessible by hausmeister
        // Test reading the ticket in the list
        const readRes = await request(app)
            .get(`/api/tickets`)
            .set('Authorization', `Bearer ${tokens.hausmeister}`);
        
        expect(readRes.status).toBe(200);
        const unauthorizedTickets = readRes.body.tickets || readRes.body;
        expect(unauthorizedTickets.some(t => t._id === ticketId)).toBe(false);

        // Test writing a comment to the ticket
        const writeRes = await request(app)
            .post(`/api/tickets/${ticketId}/comments`)
            .set('Authorization', `Bearer ${tokens.hausmeister}`)
            .send({ text: 'Unauthorized comment' });
            
        expect(writeRes.status).toBe(403);
    });

    it('should prevent performing unauthorized actions on tickets', async () => {
        // To process (bearbeiten) a Stundenplan-Ticket, the user must be in Stundenplanung
        // hausmeister shouldn't be able to process it
        const actionRes = await request(app)
            .post(`/api/tickets/${ticketId}/action`)
            .set('Authorization', `Bearer ${tokens.hausmeister}`)
            .send({
                actionName: 'bearbeiten',
                formData: { assignee: 'stundenplaner' }
            });
            
        expect(actionRes.status).toBe(403);

        // verify that stundenplaner can process it
        const actionAuthorizedRes = await request(app)
            .post(`/api/tickets/${ticketId}/action`)
            .set('Authorization', `Bearer ${tokens.stundenplaner}`)
            .send({
                actionName: 'bearbeiten',
                formButtonName: 'in Arbeit',
                formData: { assignee: 'stundenplaner' }
            });
            
        expect(actionAuthorizedRes.status).toBe(200);
    });

    it('should enforce security on attachment downloads', async () => {
        // 1. Upload attachment as stundenplaner
        const uploadRes = await request(app)
            .post('/api/attachments')
            .set('Authorization', `Bearer ${tokens.stundenplaner}`)
            .set('x-filename', encodeURIComponent('test.txt'))
            .set('x-content-type', 'text/plain')
            .set('content-length', '12')
            .send('test content');

        expect(uploadRes.status).toBe(201);
        const fileId = uploadRes.body.fileId;

        // 2. Unassociated file access checks
        // Uploader can access
        const dlUploaderRes = await request(app)
            .get(`/api/attachments/${fileId}`)
            .set('Authorization', `Bearer ${tokens.stundenplaner}`);
        expect(dlUploaderRes.status).toBe(200);
        expect(dlUploaderRes.text).toBe('test content');

        // Other non-admin user cannot access
        const dlOtherRes = await request(app)
            .get(`/api/attachments/${fileId}`)
            .set('Authorization', `Bearer ${tokens.hausmeister}`);
        expect(dlOtherRes.status).toBe(403);

        // 3. Associate attachment with the ticket
        const Ticket = require('../src/models/ticket');
        await Ticket.findByIdAndUpdate(ticketId, {
            $push: { attachments: { fileId, filename: 'test.txt' } }
        });

        // 4. Ticket-associated file access checks
        // User who can read ticket can download attachment
        const dlAuthorizedRes = await request(app)
            .get(`/api/attachments/${fileId}`)
            .set('Authorization', `Bearer ${tokens.stundenplaner}`);
        expect(dlAuthorizedRes.status).toBe(200);
        expect(dlAuthorizedRes.text).toBe('test content');

        // User who cannot read ticket cannot download attachment
        const dlUnauthorizedRes = await request(app)
            .get(`/api/attachments/${fileId}`)
            .set('Authorization', `Bearer ${tokens.hausmeister}`);
        expect(dlUnauthorizedRes.status).toBe(403);
    });

    it('should return 401 when no token is provided to protected routes', async () => {
        const resTickets = await request(app).get('/api/tickets');
        expect(resTickets.status).toBe(401);
        expect(resTickets.body.message).toBe('No token provided');

        const resConfig = await request(app).get('/api/config');
        expect(resConfig.status).toBe(401);
        expect(resConfig.body.message).toBe('No token provided');
    });

    it('should return 401 when invalid token format or signature is provided', async () => {
        // Missing "Bearer " prefix
        const resNoBearer = await request(app)
            .get('/api/tickets')
            .set('Authorization', 'InvalidFormatToken');
        expect(resNoBearer.status).toBe(401);
        expect(resNoBearer.body.message).toBe('Invalid token format');

        // Invalid signature
        const resInvalidSig = await request(app)
            .get('/api/tickets')
            .set('Authorization', 'Bearer invalid.jwt.token');
        expect(resInvalidSig.status).toBe(401);
        expect(resInvalidSig.body.message).toBe('Failed to authenticate token');

        // Hardcoded legacy secret must never be accepted (C-02)
        const jwt = require('jsonwebtoken');
        const legacyForged = jwt.sign({ username: 'admin', groups: ['Administration'] }, 'supersecretkey');
        const resLegacy = await request(app)
            .get('/api/tickets')
            .set('Authorization', `Bearer ${legacyForged}`);
        expect(resLegacy.status).toBe(401);
    });

    it('should reject empty, missing, or non-string passwords on login (C-01)', async () => {
        const payloads = [
            { username: 'admin', password: '' },
            { username: 'admin', password: null },
            { username: 'admin' },
            { username: 'admin', password: { $ne: '' } },
            { username: '', password: 'password' },
            { username: null, password: 'password' }
        ];

        for (const payload of payloads) {
            const res = await request(app)
                .post('/api/login')
                .send(payload);
            expect(res.status).toBe(401);
            expect(res.body.token).toBeUndefined();
        }
    });

    it('should block filter=admin and unknown filter values for non-admins on GET /api/tickets (C-03)', async () => {
        // Non-admin trying filter=admin must receive 403
        const resAdminFilter = await request(app)
            .get('/api/tickets?filter=admin')
            .set('Authorization', `Bearer ${tokens.hausmeister}`);
        expect(resAdminFilter.status).toBe(403);

        // Non-admin passing an unknown filter must NOT bypass read access control
        const resUnknownFilter = await request(app)
            .get('/api/tickets?filter=bypass')
            .set('Authorization', `Bearer ${tokens.hausmeister}`);
        expect(resUnknownFilter.status).toBe(200);
        const tickets = resUnknownFilter.body.tickets || resUnknownFilter.body;
        expect(tickets.some(t => t._id === ticketId)).toBe(false);

        // Real admin can still use filter=admin
        const resRealAdmin = await request(app)
            .get('/api/tickets?filter=admin')
            .set('Authorization', `Bearer ${tokens.admin}`);
        expect(resRealAdmin.status).toBe(200);
        expect(resRealAdmin.body.some(t => t._id === ticketId)).toBe(true);
    });

    it('should prevent mass assignment of protected fields and unknown ticket types (C-04)', async () => {
        // 1. Unknown ticket type must be rejected with 400 (cannot bypass canCreate/validation)
        const unknownTypeRes = await request(app)
            .post('/api/tickets')
            .set('Authorization', `Bearer ${tokens.hausmeister}`)
            .send({ type: 'NonExistentType', title: 'Evil' });
        expect(unknownTypeRes.status).toBe(400);

        // 2. Shadowing type via typ must not bypass access control
        const shadowedTypeRes = await request(app)
            .post('/api/tickets')
            .set('Authorization', `Bearer ${tokens.hausmeister}`)
            .send({
                type: 'Krankmeldung',
                typ: 'NonExistentType',
                dateFrom: '2026-12-25',
                dateUntil: '2026-12-25',
                who: 'Ich selbst'
            });
        expect(shadowedTypeRes.status).toBe(403);

        // 3. Action formData must not overwrite protected system fields (state, creator, type, starredBy)
        const actionRes = await request(app)
            .post(`/api/tickets/${ticketId}/action`)
            .set('Authorization', `Bearer ${tokens.stundenplaner}`)
            .send({
                actionName: 'bearbeiten',
                formButtonName: 'in Arbeit',
                formData: {
                    state: 'geschlossen.erledigt',
                    creator: 'admin',
                    type: 'IT-Ticket',
                    starredBy: ['admin'],
                    assignee: 'stundenplaner'
                }
            });
        expect(actionRes.status).toBe(200);
        expect(actionRes.body.state).toBe('offen.inArbeit');
        expect(actionRes.body.creator).toBe('stundenplaner');
        expect(actionRes.body.type).toBe('Stundenplan-Ticket');
        expect(actionRes.body.starredBy || []).not.toContain('admin');

        // 4. Attaching another user's uploaded fileId to own ticket must be rejected with 403
        const uploadRes = await request(app)
            .post('/api/attachments')
            .set('Authorization', `Bearer ${tokens.stundenplaner}`)
            .set('x-filename', encodeURIComponent('secret.txt'))
            .set('x-content-type', 'text/plain')
            .set('content-length', '6')
            .send('secret');
        expect(uploadRes.status).toBe(201);

        const hijackRes = await request(app)
            .post('/api/tickets')
            .set('Authorization', `Bearer ${tokens.hausmeister}`)
            .send({
                type: 'IT-Ticket',
                title: 'Hijack attempt',
                description: 'Attempt',
                category: 'Hardware',
                location: 'Raum 100',
                attachments: [{ fileId: uploadRes.body.fileId, filename: 'secret.txt' }]
            });
        expect(hijackRes.status).toBe(403);
    });

    it('should reject NoSQL operator objects in subscription filters (C-05)', async () => {
        const badSubRes = await request(app)
            .post('/api/settings/subscriptions')
            .set('Authorization', `Bearer ${tokens.lehrer1}`)
            .send({
                name: 'Operator injection',
                filter: { type: { $ne: null } }
            });
        expect(badSubRes.status).toBe(400);
    });

    it('should only notify @mentioned users who have read access to the ticket (H-03)', async () => {
        const { updateUserSettings } = require('../src/auth');
        const { getTestNotifications, clearTestNotifications } = require('../src/publisher');

        await updateUserSettings('hausmeister', { notificationUri: 'test:hausmeister@local' });
        await updateUserSettings('vertretungsplaner', { notificationUri: 'test:vertretungsplaner@local' });
        clearTestNotifications();

        const today = new Date().toISOString().slice(0, 10);
        const krmRes = await request(app)
            .post('/api/tickets')
            .set('Authorization', `Bearer ${tokens.lehrer1}`)
            .send({
                type: 'Krankmeldung',
                title: 'Krankmeldung Test',
                dateFrom: today,
                dateUntil: today,
                who: 'Ich selbst'
            });
        expect(krmRes.status).toBe(201);

        const commentRes = await request(app)
            .post(`/api/tickets/${krmRes.body._id}/comments`)
            .set('Authorization', `Bearer ${tokens.lehrer1}`)
            .send({ text: 'Bitte prüfen @hausmeister und @vertretungsplaner' });
        expect(commentRes.status).toBe(201);

        // Allow async notifyMentionedUser calls to settle
        await new Promise(resolve => setTimeout(resolve, 100));

        const notifs = getTestNotifications();
        expect(notifs.some(n => n.targetUser === 'vertretungsplaner')).toBe(true);
        expect(notifs.some(n => n.targetUser === 'hausmeister')).toBe(false);
    });

    it('should block NoSQL operators and regex special chars in query parameters (H-01)', async () => {
        // Nested NoSQL operator in ?id[$ne]=x must not match anything (treated as non-string)
        const idOpRes = await request(app)
            .get('/api/tickets?id[$ne]=nonexistent')
            .set('Authorization', `Bearer ${tokens.stundenplaner}`);
        expect(idOpRes.status).toBe(200);

        // Regex metacharacters in creator/status/editor must not throw 500 or cause ReDoS
        const regexRes = await request(app)
            .get('/api/tickets?creator=(a+)+$&status=[invalid.*')
            .set('Authorization', `Bearer ${tokens.stundenplaner}`);
        expect(regexRes.status).toBe(200);

        const logsRegexRes = await request(app)
            .get('/api/logs?editor=(a+)+$&type[$ne]=x')
            .set('Authorization', `Bearer ${tokens.stundenplaner}`);
        expect(logsRegexRes.status).toBe(200);

        // Invalid date format on CalDAV availability must return 400
        const badDateRes = await request(app)
            .get('/api/caldav/availability?date[$ne]=2026-01-01')
            .set('Authorization', `Bearer ${tokens.lehrer1}`);
        expect(badDateRes.status).toBe(400);
    });

    it('should harden attachment download headers and validate fileId (H-02)', async () => {
        // Invalid ObjectId must return 400 instead of 500
        const badIdRes = await request(app)
            .get('/api/attachments/not-an-object-id')
            .set('Authorization', `Bearer ${tokens.stundenplaner}`);
        expect(badIdRes.status).toBe(400);

        // Dangerous HTML/SVG content-type must be downgraded to application/octet-stream with nosniff
        const htmlUpload = await request(app)
            .post('/api/attachments')
            .set('Authorization', `Bearer ${tokens.stundenplaner}`)
            .set('x-filename', encodeURIComponent('evil.html'))
            .set('x-content-type', 'text/html')
            .set('content-length', '25')
            .send('<script>alert(1)</script>');
        expect(htmlUpload.status).toBe(201);
        expect(htmlUpload.body.contentType).toBe('application/octet-stream');

        const dlRes = await request(app)
            .get(`/api/attachments/${htmlUpload.body.fileId}`)
            .set('Authorization', `Bearer ${tokens.stundenplaner}`);
        expect(dlRes.status).toBe(200);
        expect(dlRes.headers['x-content-type-options']).toBe('nosniff');
        expect(dlRes.headers['content-type']).toContain('application/octet-stream');
    });

    it('should enforce access controls on config/reload, DELETE /star, and push/subscribe SSRF (H-03)', async () => {
        // 1. POST /api/config/reload requires Administration
        const reloadDenied = await request(app)
            .post('/api/config/reload')
            .set('Authorization', `Bearer ${tokens.lehrer1}`);
        expect(reloadDenied.status).toBe(403);

        const reloadOk = await request(app)
            .post('/api/config/reload')
            .set('Authorization', `Bearer ${tokens.admin}`);
        expect(reloadOk.status).toBe(200);

        // 2. DELETE /api/tickets/:id/star must not leak starredBy to unauthorized users
        const unstarDenied = await request(app)
            .delete(`/api/tickets/${ticketId}/star`)
            .set('Authorization', `Bearer ${tokens.hausmeister}`);
        expect(unstarDenied.status).toBe(403);
        expect(unstarDenied.body.starredBy).toBeUndefined();

        // 3. POST /api/push/subscribe must block internal/non-HTTPS endpoints and NoSQL operators
        for (const badEndpoint of [
            'http://fcm.googleapis.com/fcm/send/abc',
            'https://localhost/internal',
            'https://127.0.0.1/admin',
            'https://192.168.1.10/secret',
            'https://10.0.0.5/internal',
            'https://printer.local/hook',
            { $ne: null }
        ]) {
            const subRes = await request(app)
                .post('/api/push/subscribe')
                .set('Authorization', `Bearer ${tokens.lehrer1}`)
                .send({ endpoint: badEndpoint, keys: { p256dh: 'k', auth: 'a' } });
            expect(subRes.status).toBe(400);
        }

        // Valid external HTTPS push endpoint is accepted
        const okSub = await request(app)
            .post('/api/push/subscribe')
            .set('Authorization', `Bearer ${tokens.lehrer1}`)
            .send({ endpoint: 'https://fcm.googleapis.com/fcm/send/test-endpoint-1', keys: { p256dh: 'k', auth: 'a' } });
        expect([200, 201]).toContain(okSub.status);
    });

    it('should cap /api/extend session lifetime and enforce rate limiting (H-04)', async () => {
        const jwt = require('jsonwebtoken');
        const { _testSecrets } = require('../src/auth');
        const { createRateLimiter } = require('../src/utils/rateLimit');

        // Token whose sessionStart is older than 12 hours must be rejected by /api/extend
        const staleStart = Math.floor(Date.now() / 1000) - (13 * 60 * 60);
        const staleToken = jwt.sign(
            { username: 'lehrer1', groups: ['Lehrkräfte'], sessionStart: staleStart },
            _testSecrets.SECRET_KEY,
            { algorithm: 'HS256', expiresIn: '1h' }
        );
        const extendRes = await request(app)
            .post('/api/extend')
            .set('Authorization', `Bearer ${staleToken}`);
        expect(extendRes.status).toBe(401);

        // Rate limiter blocks after max attempts when enabled
        const origEnv = process.env.ENABLE_RATE_LIMIT;
        process.env.ENABLE_RATE_LIMIT = 'true';
        try {
            const limiter = createRateLimiter({ windowMs: 60_000, max: 2 });
            const req = { ip: '1.2.3.4', body: {} };
            const makeRes = () => ({
                statusCode: 200,
                headers: {},
                set(k, v) { this.headers[k] = v; },
                status(c) { this.statusCode = c; return this; },
                json(b) { this.body = b; return this; }
            });
            const next = jest.fn();
            limiter(req, makeRes(), next);
            limiter(req, makeRes(), next);
            expect(next).toHaveBeenCalledTimes(2);

            const blockedRes = makeRes();
            limiter(req, blockedRes, next);
            expect(blockedRes.statusCode).toBe(429);
            expect(blockedRes.headers['Retry-After']).toBeDefined();
        } finally {
            if (origEnv === undefined) delete process.env.ENABLE_RATE_LIMIT;
            else process.env.ENABLE_RATE_LIMIT = origEnv;
        }
    });

    it('should sanitize RichText XSS, strip newlines from single-line fields, and send CSP headers (K4)', async () => {
        const res = await request(app)
            .post('/api/tickets')
            .set('Authorization', `Bearer ${tokens.lehrer1}`)
            .send({
                type: 'IT-Ticket',
                title: 'Drucker\nkaputt\r\nRaum 101',
                category: 'Hardware',
                location: 'Raum\n101',
                description: '<p><b>Dringend</b></p><img src=x onerror=alert(1)><script>evil()</script><a href="javascript:alert(2)">link</a>'
            });

        expect(res.status).toBe(201);
        expect(res.headers['content-security-policy']).toContain("script-src 'self'");
        expect(res.headers['x-content-type-options']).toBe('nosniff');

        expect(res.body.title).toBe('Drucker kaputt Raum 101');
        expect(res.body.location).toBe('Raum 101');
        expect(res.body.description).toContain('<b>Dringend</b>');
        expect(res.body.description).not.toContain('onerror');
        expect(res.body.description).not.toContain('<script');
        expect(res.body.description).not.toContain('javascript:');
    });

    it('should enforce field whitelist, visible/readonly constraints, and formButtonName while allowing action scripts (H3 & K5)', async () => {
        // 1. Non-Netzwerkteam user creating IT-Ticket cannot inject hidden badges, readonly assignee, or arbitrary keys
        const createRes = await request(app)
            .post('/api/tickets')
            .set('Authorization', `Bearer ${tokens.lehrer1}`)
            .send({
                type: 'IT-Ticket',
                title: 'Maus fehlt',
                category: 'Hardware',
                location: 'R101',
                description: '<p>Keine Maus</p>',
                badges: ['eskaliert'],
                assignee: 'lehrer1',
                injectedSecretField: 'hacked'
            });

        expect(createRes.status).toBe(201);
        expect(createRes.body.badges).toEqual([]);
        expect(createRes.body.assignee).toBeUndefined();
        expect(createRes.body.injectedSecretField).toBeUndefined();

        // 2. Form action without formButtonName or with invalid formButtonName is rejected with 400
        const missingBtnRes = await request(app)
            .post(`/api/tickets/${createRes.body._id}/action`)
            .set('Authorization', `Bearer ${tokens.netzwerker}`)
            .send({
                actionName: 'bearbeiten',
                formData: { title: 'Manipuliert ohne Button' }
            });
        expect(missingBtnRes.status).toBe(400);

        const invalidBtnRes = await request(app)
            .post(`/api/tickets/${createRes.body._id}/action`)
            .set('Authorization', `Bearer ${tokens.netzwerker}`)
            .send({
                actionName: 'bearbeiten',
                formButtonName: 'NichtExistierenderButton',
                formData: { title: 'Manipuliert' }
            });
        expect(invalidBtnRes.status).toBe(400);

        // 3. Formless action ignores injected formData completely
        const stornoRes = await request(app)
            .post(`/api/tickets/${createRes.body._id}/action`)
            .set('Authorization', `Bearer ${tokens.lehrer1}`)
            .send({
                actionName: 'stornieren',
                formData: { title: 'Sollte ignoriert werden', badges: ['eskaliert'] }
            });
        expect(stornoRes.status).toBe(200);
        expect(stornoRes.body.state).toBe('geschlossen.storniert');
        expect(stornoRes.body.title).toBe('Maus fehlt');
        expect(stornoRes.body.badges).toEqual([]);

        // 4. Readonly form fields cannot be overwritten by client, while server-side action script CAN write readonly fields
        const futureDate = new Date(Date.now() + 86400000).toISOString().split('T')[0];
        const knfRes = await request(app)
            .post('/api/tickets')
            .set('Authorization', `Bearer ${tokens.schulleiter}`)
            .send({
                type: 'Konferenz',
                title: 'GLK',
                date: futureDate,
                timeStart: '14:00',
                timeEnd: '15:00',
                calendarMode: 'none',
                protocol: '<p>Beim Erstellen eingeschleust</p>',
                protocolApproved: true
            });
        expect(knfRes.status).toBe(201);
        // protocol and protocolApproved are hidden/readonly on create
        expect(knfRes.body.protocol).toBeUndefined();
        expect(knfRes.body.protocolApproved).toBeUndefined();

        await request(app)
            .post(`/api/tickets/${knfRes.body._id}/action`)
            .set('Authorization', `Bearer ${tokens.schulleiter}`)
            .send({ actionName: 'durchführen' });

        const protoRes = await request(app)
            .post(`/api/tickets/${knfRes.body._id}/action`)
            .set('Authorization', `Bearer ${tokens.schulleiter}`)
            .send({
                actionName: 'protokollieren',
                formButtonName: 'Protokoll finalisieren',
                formData: {
                    protocol: '<p>Offizielles Protokoll</p>',
                    protocolApproved: true // readonly in protokollieren!
                }
            });
        expect(protoRes.status).toBe(200);
        expect(protoRes.body.state).toBe('offen.protokolliert');
        expect(protoRes.body.protocolFinalized).toBe(true); // set by action script
        expect(protoRes.body.protocolApproved).toBeUndefined(); // blocked because readonly

        // In absegnen, protocol is readonly, while action script sets protocolApproved = true
        const approveRes = await request(app)
            .post(`/api/tickets/${knfRes.body._id}/action`)
            .set('Authorization', `Bearer ${tokens.schulleiter}`)
            .send({
                actionName: 'absegnen',
                formButtonName: 'Absegnen & abschließen',
                formData: {
                    protocol: '<p>Nachträglich verfälscht</p>'
                }
            });
        expect(approveRes.status).toBe(200);
        expect(approveRes.body.state).toBe('geschlossen.ok');
        expect(approveRes.body.protocol).toBe('<p>Offizielles Protokoll</p>');
        expect(approveRes.body.protocolApproved).toBe(true);
    });

    it('should redact unreadable subTickets and relatedTickets titles in GET /api/tickets (M15)', async () => {
        const Ticket = require('../src/models/ticket');
        const futureDate = new Date(Date.now() + 86400000).toISOString().split('T')[0];

        // Konferenz is readable by all Lehrkräfte
        const knfRes = await request(app)
            .post('/api/tickets')
            .set('Authorization', `Bearer ${tokens.schulleiter}`)
            .send({
                type: 'Konferenz',
                title: 'Abteilungskonferenz',
                date: futureDate,
                timeStart: '14:00',
                timeEnd: '15:00',
                calendarMode: 'none'
            });
        expect(knfRes.status).toBe(201);
        const knf = knfRes.body;

        // Create a confidential Bewirtungsauftrag subticket (readable only by @creator, Schulleitung, Mensateam — NOT lehrer1)
        const subDoc = await Ticket.create({
            id: 'BEW-901',
            type: 'Bewirtungsauftrag',
            state: 'offen.neu',
            title: 'Vertrauliche Bewirtung Personalgespräch',
            description: 'Geheime Details',
            creator: 'schulleiter',
            parentTicket: knf.id,
            links: [{ type: 'relates', ticket: knf.id, creator: 'schulleiter' }]
        });

        // lehrer1 (ordinary Lehrkraft, not in Mensateam or Schulleitung) fetches Konferenz
        const teacherRes = await request(app)
            .get(`/api/tickets?id=${knf.id}`)
            .set('Authorization', `Bearer ${tokens.lehrer1}`);
        expect(teacherRes.status).toBe(200);
        expect(teacherRes.body).toHaveLength(1);

        const teacherKnf = teacherRes.body[0];
        expect(teacherKnf.subTickets).toHaveLength(1);
        expect(teacherKnf.subTickets[0]).toEqual({
            id: 'BEW-901',
            type: 'Bewirtungsauftrag',
            state: 'offen.neu',
            parentTicket: knf.id
        });
        expect(teacherKnf.subTickets[0].title).toBeUndefined();
        expect(teacherKnf.subTickets[0].description).toBeUndefined();

        expect(teacherKnf.relatedTickets).toHaveLength(1);
        expect(teacherKnf.relatedTickets[0].id).toBe(subDoc.id);
        expect(teacherKnf.relatedTickets[0].title).toBeUndefined();

        // schulleiter (authorized reader) still sees full subticket and relatedTicket title
        const slRes = await request(app)
            .get(`/api/tickets?id=${knf.id}`)
            .set('Authorization', `Bearer ${tokens.schulleiter}`);
        expect(slRes.status).toBe(200);
        expect(slRes.body[0].subTickets[0].title).toBe('Vertrauliche Bewirtung Personalgespräch');
        expect(slRes.body[0].relatedTickets[0].title).toBe('Vertrauliche Bewirtung Personalgespräch');
    });

    it('should reject concurrent modifications with stale __v via 409 Conflict (H6)', async () => {
        const createRes = await request(app)
            .post('/api/tickets')
            .set('Authorization', `Bearer ${tokens.lehrer1}`)
            .send({
                type: 'IT-Ticket',
                title: 'Beamer flackert',
                category: 'Medien',
                location: 'R202',
                description: '<p>Initial</p>'
            });
        expect(createRes.status).toBe(201);
        const initialVersion = createRes.body.__v;

        // Another user modifies the ticket in the meantime (moves it to offen.inArbeit)
        const workRes = await request(app)
            .post(`/api/tickets/${createRes.body._id}/action`)
            .set('Authorization', `Bearer ${tokens.netzwerker}`)
            .send({ actionName: 'bearbeiten', formButtonName: 'in Arbeit' });
        expect(workRes.status).toBe(200);
        expect(workRes.body.__v).toBeGreaterThan(initialVersion);

        // Stale edit from EditView carrying old __v must fail with 409 instead of reverting state/data
        const staleEditRes = await request(app)
            .post(`/api/tickets/${createRes.body._id}/action`)
            .set('Authorization', `Bearer ${tokens.netzwerker}`)
            .send({
                actionName: 'editieren',
                __v: initialVersion,
                formData: {
                    title: 'Veraltete Bearbeitung',
                    state: 'offen.neu'
                }
            });
        expect(staleEditRes.status).toBe(409);

        // Fresh edit with current __v succeeds on open ticket (and still cannot overwrite state)
        const freshEditRes = await request(app)
            .post(`/api/tickets/${createRes.body._id}/action`)
            .set('Authorization', `Bearer ${tokens.netzwerker}`)
            .send({
                actionName: 'editieren',
                __v: workRes.body.__v,
                formData: {
                    title: 'Aktuelle Bearbeitung',
                    state: 'offen.neu'
                }
            });
        expect(freshEditRes.status).toBe(200);
        expect(freshEditRes.body.title).toBe('Aktuelle Bearbeitung');
        expect(freshEditRes.body.state).toBe('offen.inArbeit');

        // N24: Once closed (geschlossen.*), editieren is blocked with 409 even with fresh __v
        const cancelRes = await request(app)
            .post(`/api/tickets/${createRes.body._id}/action`)
            .set('Authorization', `Bearer ${tokens.lehrer1}`)
            .send({ actionName: 'stornieren' });
        expect(cancelRes.status).toBe(200);

        const closedEditRes = await request(app)
            .post(`/api/tickets/${createRes.body._id}/action`)
            .set('Authorization', `Bearer ${tokens.admin}`)
            .send({
                actionName: 'editieren',
                __v: cancelRes.body.__v,
                formData: { title: 'Nachträgliche Änderung' }
            });
        expect(closedEditRes.status).toBe(409);
    });

    it('should enforce assignee group membership on Außerunterrichtliche Veranstaltung while allowing AL/SL self-applications (H5)', async () => {
        const futureDate = new Date(Date.now() + 7 * 86400000).toISOString().split('T')[0];
        const baseAuv = {
            type: 'Außerunterrichtliche Veranstaltung',
            title: 'Museumsbesuch',
            dateFrom: futureDate,
            lessonFrom: 1,
            dateUntil: futureDate,
            lessonUntil: 6,
            location: 'Ulm',
            estimatedCosts: '0 €',
            estimatedCostsPerStudent: '5 €',
            students: '10a (24 SuS)',
            colleaguesAgree: true,
            acrossDepartments: false
        };

        // Ordinary teacher cannot set themselves (or another non-AL/SL teacher) as approver
        const selfTeacherRes = await request(app)
            .post('/api/tickets')
            .set('Authorization', `Bearer ${tokens.lehrer1}`)
            .send({ ...baseAuv, assignee: 'lehrer1' });
        expect(selfTeacherRes.status).toBe(400);
        expect(selfTeacherRes.body.message).toContain('zulässigen Gruppe');

        // Ordinary teacher naming an actual Abteilungsleitung user succeeds
        const validTeacherRes = await request(app)
            .post('/api/tickets')
            .set('Authorization', `Bearer ${tokens.lehrer1}`)
            .send({ ...baseAuv, assignee: 'abteilungsleiter' });
        expect(validTeacherRes.status).toBe(201);

        // Abteilungsleitung and Schulleitung MAY submit applications with themselves as assignee
        const alSelfRes = await request(app)
            .post('/api/tickets')
            .set('Authorization', `Bearer ${tokens.abteilungsleiter}`)
            .send({ ...baseAuv, assignee: 'abteilungsleiter' });
        expect(alSelfRes.status).toBe(201);

        const slSelfRes = await request(app)
            .post('/api/tickets')
            .set('Authorization', `Bearer ${tokens.schulleiter}`)
            .send({ ...baseAuv, assignee: 'schulleiter' });
        expect(slSelfRes.status).toBe(201);
    });

    it('should preserve archived attachments on reopened tickets and clean up GridFS on ticket deletion (M3 & M4)', async () => {
        // 1. Upload attachment and create an IT-Ticket
        const uploadRes = await request(app)
            .post('/api/attachments')
            .set('Authorization', `Bearer ${tokens.lehrer1}`)
            .set('x-filename', encodeURIComponent('beleg.pdf'))
            .set('x-content-type', 'application/pdf')
            .set('content-length', '9')
            .send('pdf-bytes');
        expect(uploadRes.status).toBe(201);
        const attachment = {
            fileId: uploadRes.body.fileId,
            filename: 'beleg.pdf',
            contentType: 'application/pdf'
        };

        const createRes = await request(app)
            .post('/api/tickets')
            .set('Authorization', `Bearer ${tokens.lehrer1}`)
            .send({
                type: 'IT-Ticket',
                title: 'Mit Anhang',
                category: 'Hardware',
                location: 'R101',
                description: '<p>Siehe Anhang</p>',
                attachments: [attachment]
            });
        expect(createRes.status).toBe(201);
        const original = createRes.body;

        // Close original and reopen it (sharing the same fileId)
        await request(app)
            .post(`/api/tickets/${original._id}/action`)
            .set('Authorization', `Bearer ${tokens.netzwerker}`)
            .send({ actionName: 'ablehnen' });

        const reopenRes = await request(app)
            .post('/api/tickets')
            .set('Authorization', `Bearer ${tokens.lehrer1}`)
            .send({
                type: 'IT-Ticket',
                title: 'Mit Anhang',
                category: 'Hardware',
                location: 'R101',
                description: '<p>Wiedereröffnet</p>',
                attachments: [attachment],
                reopenOf: original.id
            });
        expect(reopenRes.status).toBe(201);
        const reopened = reopenRes.body;

        // M4: Deleting the attachment on the reopened ticket unlinks it from reopened,
        // WITHOUT deleting the GridFS blob or mutating the closed predecessor!
        const delOnReopened = await request(app)
            .delete(`/api/attachments/${attachment.fileId}?ticketId=${reopened._id}`)
            .set('Authorization', `Bearer ${tokens.lehrer1}`);
        expect(delOnReopened.status).toBe(200);

        const dlStillAlive = await request(app)
            .get(`/api/attachments/${attachment.fileId}`)
            .set('Authorization', `Bearer ${tokens.lehrer1}`);
        expect(dlStillAlive.status).toBe(200);
        expect(dlStillAlive.body.toString()).toBe('pdf-bytes');

        // M3: Deleting the remaining referencing ticket now deletes the orphaned GridFS file
        const deleteOriginalRes = await request(app)
            .delete(`/api/tickets/${original._id}`)
            .set('Authorization', `Bearer ${tokens.schulleiter}`);
        expect(deleteOriginalRes.status).toBe(200);

        const dlAfterTicketDelete = await request(app)
            .get(`/api/attachments/${attachment.fileId}`)
            .set('Authorization', `Bearer ${tokens.admin}`);
        expect(dlAfterTicketDelete.status).toBe(404);
    });

    it('should harden CalDAV ICS escaping, DURATION/folding parsing, and DB collision checks with human-readable IDs (M1, M2, N9)', async () => {
        const caldav = require('../src/caldav');
        const Ticket = require('../src/models/ticket');

        // M1: Escaping & strict time/date validation
        expect(caldav.escapeIcsText('Zeile 1\r\nSUMMARY:Injected;a,b\\c')).toBe('Zeile 1\\nSUMMARY:Injected\\;a\\,b\\\\c');
        expect(caldav.sanitizeIcsQuotedParam('Max "Evil"\r\nATTENDEE:mailto:x@y')).toBe('Max Evil ATTENDEE:mailto:x@y');
        await expect(
            caldav.addEvent('Raum 101', 'RES-1', '2026-12-25', '14:00\r\nRRULE:FREQ=DAILY', '15:00', 'Test')
        ).rejects.toThrow(/Ungültiges Zeitformat/);

        // M2: Unfolding + DURATION + all-day event without DTEND
        const parsed = caldav.parseIcs([
            'BEGIN:VCALENDAR',
            'BEGIN:VEVENT',
            'UID:folded-\r\n 123',
            'DTSTART:20260504T080000Z',
            'DURATION:PT90M',
            'END:VEVENT',
            'BEGIN:VEVENT',
            'UID:allday-1',
            'DTSTART;VALUE=DATE:20260506',
            'END:VEVENT',
            'END:VCALENDAR'
        ].join('\r\n'));
        expect(parsed).toHaveLength(2);
        expect(parsed[0].uid).toBe('folded-123');
        expect(parsed[0].end).toBe('20260504T093000Z');
        expect(parsed[1].end).toBe('20260507');

        // N9: DB collision check must NOT silently skip due to CastError when excludeTicketId is "RES-12"
        await Ticket.create({
            id: 'RES-11',
            type: 'Raumreservierung',
            state: 'offen.eingetragen',
            title: 'Bestehende Buchung',
            creator: 'lehrer1',
            date: '2026-12-28',
            termin: { room: 'Raum 318 (Konferenz)', start: '10:00', end: '11:00' }
        });

        const fs = require('fs');
        const origExistsSync = fs.existsSync.bind(fs);
        const origReadFileSync = fs.readFileSync.bind(fs);
        const existsSpy = jest.spyOn(fs, 'existsSync').mockImplementation((p) => (
            String(p).endsWith('settings.json') ? true : origExistsSync(p)
        ));
        const readSpy = jest.spyOn(fs, 'readFileSync').mockImplementation((p, enc) => (
            String(p).endsWith('settings.json')
                ? JSON.stringify({ calendar: { server: 'https://caldav.example.local/SOGo/dav/', login: 'u', password: 'p' } })
                : origReadFileSync(p, enc)
        ));

        const axios = require('axios');
        const createSpy = jest.spyOn(axios, 'create').mockReturnValue({
            defaults: { baseURL: 'https://caldav.example.local' },
            request: jest.fn(async ({ method }) => {
                if (method === 'PROPFIND') {
                    return {
                        data: `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:href>/SOGo/dav/raeume/Calendar/318/</d:href><d:propstat><d:prop><d:displayname>Raum 318 (Konferenz)</d:displayname><d:resourcetype><d:collection/><c:calendar/></d:resourcetype></d:prop></d:propstat></d:response></d:multistatus>`
                    };
                }
                return { data: `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"></d:multistatus>` };
            })
        });
        try {
            const availableCollision = await caldav.checkRoomAvailability(
                'Raum 318 (Konferenz)',
                '2026-12-28',
                '10:30',
                '11:30',
                'RES-12'
            );
            expect(availableCollision).toBe(false);

            const availableSelf = await caldav.checkRoomAvailability(
                'Raum 318 (Konferenz)',
                '2026-12-28',
                '10:00',
                '11:00',
                'RES-11'
            );
            expect(availableSelf).toBe(true);
        } finally {
            createSpy.mockRestore();
            existsSpy.mockRestore();
            readSpy.mockRestore();
        }
    });

    it('should not leak stacktraces on invalid JSON, return 404 on invalid ObjectIds, compute Krankmeldung titles, and unsubscribe push (N1, N2, N4, N7)', async () => {
        // N1: Invalid JSON payload returns clean 400 without stacktrace
        const badJsonRes = await request(app)
            .post('/api/login')
            .set('Content-Type', 'application/json')
            .send('{"username": "admin", broken');
        expect(badJsonRes.status).toBe(400);
        expect(badJsonRes.text).not.toContain('SyntaxError');
        expect(badJsonRes.text).not.toContain('/home/');

        // N2: Invalid ObjectIds return 404 instead of 500 CastError
        const delTicketRes = await request(app)
            .delete('/api/tickets/not-a-valid-objectid')
            .set('Authorization', `Bearer ${tokens.admin}`);
        expect(delTicketRes.status).toBe(404);

        const logsRes = await request(app)
            .get('/api/tickets/not-a-valid-objectid/logs')
            .set('Authorization', `Bearer ${tokens.admin}`);
        expect(logsRes.status).toBe(404);

        const delSubRes = await request(app)
            .delete('/api/settings/subscriptions/not-a-valid-objectid')
            .set('Authorization', `Bearer ${tokens.admin}`);
        expect(delSubRes.status).toBe(404);

        // N7: Krankmeldung title computed server-side with creator's full name
        const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
        const krmRes = await request(app)
            .post('/api/tickets')
            .set('Authorization', `Bearer ${tokens.lehrer1}`)
            .send({
                type: 'Krankmeldung',
                title: '  (selbst)',
                dateFrom: tomorrow,
                dateUntil: tomorrow,
                who: 'Ich selbst',
                exam: false
            });
        expect(krmRes.status).toBe(201);
        expect(krmRes.body.title).toBe('Max Mustermann (selbst)');

        // N4: Push unsubscribe endpoint deletes the stored subscription
        const PushSubscription = require('../src/models/pushSubscription');
        await PushSubscription.create({
            userId: 'lehrer1',
            subscription: { endpoint: 'https://push.example.org/sub/abc' }
        });
        const unsubRes = await request(app)
            .post('/api/push/unsubscribe')
            .set('Authorization', `Bearer ${tokens.lehrer1}`)
            .send({ endpoint: 'https://push.example.org/sub/abc' });
        expect(unsubRes.status).toBe(200);
        const remainingSubs = await PushSubscription.countDocuments({ userId: 'lehrer1' });
        expect(remainingSubs).toBe(0);
    });

    it('should reject exp-less JWTs, hide X-Powered-By, enforce unique Ticket.id, and harden notificationUri (Paket A: K1, H8, M23, N31)', async () => {
        const jwt = require('jsonwebtoken');
        const authMod = require('../src/auth');
        const Ticket = require('../src/models/ticket');

        // N31: X-Powered-By header must be disabled
        const pingRes = await request(app).get('/api/tickets');
        expect(pingRes.headers['x-powered-by']).toBeUndefined();

        // K1-Rest: JWT signed with real secret but missing `exp` claim must be rejected
        const expLessToken = jwt.sign(
            { username: 'admin', groups: ['Administration'] },
            authMod._testSecrets.SECRET_KEY,
            { algorithm: 'HS256' }
        );
        const expLessRes = await request(app)
            .get('/api/tickets')
            .set('Authorization', `Bearer ${expLessToken}`);
        expect(expLessRes.status).toBe(401);

        // H8-Rest: Unique sparse index on Ticket.id rejects duplicate human-readable IDs
        await Ticket.syncIndexes();
        await Ticket.create({ id: 'DUP-1', type: 'IT-Ticket', title: 'First', creator: 'lehrer1', state: 'offen.neu' });
        await expect(
            Ticket.create({ id: 'DUP-1', type: 'IT-Ticket', title: 'Second', creator: 'lehrer2', state: 'offen.neu' })
        ).rejects.toThrow();

        // M23: normalizeNotificationUri blocks semicolon recipient lists, >3 channels, and `test:` outside test mode
        expect(() => authMod.normalizeNotificationUri('mailto:a@schule.de;b@extern.org')).toThrow();
        expect(() => authMod.normalizeNotificationUri('mailto:a@s.de, mailto:b@s.de, mailto:c@s.de, mailto:d@s.de')).toThrow(/Maximal 3/);
        expect(authMod.normalizeNotificationUri('mailto:a@s.de, mailto:a@s.de')).toBe('mailto:a@s.de');

        const origEnv = process.env.NODE_ENV;
        process.env.NODE_ENV = 'production';
        try {
            expect(() => authMod.normalizeNotificationUri('test:lehrer1@local')).toThrow(/Unbekanntes Protokoll/);
        } finally {
            process.env.NODE_ENV = origEnv;
        }
    });

    it('should sanitize subfields/types and validate Date, Select, Termin rooms, form validations, and subscription limits (Paket B)', async () => {
        const { sanitizeFieldValue } = require('../src/validation');
        const Subscription = require('../src/models/subscription');

        // 1. Sanitization: Termin/Attachments/ObjectArray strip unknown subkeys; Time/Lesson/Lessons/Decimal normalize cleanly
        expect(sanitizeFieldValue({ type: 'Termin' }, { room: 'Raum 318 (Konferenz)', start: '9:05', end: '10:00', evil: 'inject' }))
            .toEqual({ room: 'Raum 318 (Konferenz)', start: '09:05', end: '10:00' });
        expect(sanitizeFieldValue({ type: 'Attachments' }, [{ fileId: 'abc', filename: 'a.pdf', size: '1234', extra: true }]))
            .toEqual([{ fileId: 'abc', filename: 'a.pdf', size: 1234 }]);
        expect(sanitizeFieldValue({ type: 'Lessons' }, { min: '2', max: '5', extra: 99 }))
            .toEqual({ min: 2, max: 5 });
        expect(sanitizeFieldValue({ type: 'Lesson' }, '4')).toBe(4);
        expect(sanitizeFieldValue({ type: 'Decimal' }, '12,50')).toBe(12.5);
        expect(sanitizeFieldValue({ type: 'Time' }, '8:30')).toBe('08:30');
        expect(sanitizeFieldValue(
            { type: 'ObjectArray', items: { fields: [{ name: 'name', type: 'User' }, { name: 'status', type: 'Select' }] } },
            [{ name: 'lehrer1', status: 'eingeladen', hacked: 'x' }]
        )).toEqual([{ name: 'lehrer1', status: 'eingeladen' }]);

        // 2. M2/N18: Invalid Date format or impossible calendar date (e.g. Feb 31) rejected with 400
        const badDateRes = await request(app)
            .post('/api/tickets')
            .set('Authorization', `Bearer ${tokens.lehrer1}`)
            .send({
                type: 'Krankmeldung',
                dateFrom: '2026-02-31',
                dateUntil: '2026-03-01',
                who: 'Ich selbst'
            });
        expect(badDateRes.status).toBe(400);
        expect(badDateRes.body.message).toContain('Ungültiges Datum');

        const isoDateTimeRes = await request(app)
            .post('/api/tickets')
            .set('Authorization', `Bearer ${tokens.lehrer1}`)
            .send({
                type: 'Krankmeldung',
                dateFrom: '2099-05-10T10:00:00Z',
                dateUntil: '2099-05-10',
                who: 'Ich selbst'
            });
        expect(isoDateTimeRes.status).toBe(400);
        expect(isoDateTimeRes.body.message).toContain('Ungültiges Datum');

        // 3. H3-Rest: Select option allowlist rejects unconfigured option values
        const badSelectRes = await request(app)
            .post('/api/tickets')
            .set('Authorization', `Bearer ${tokens.lehrer1}`)
            .send({
                type: 'IT-Ticket',
                title: 'Test',
                description: 'Beschreibung',
                category: 'NichtKonfigurierteKategorie'
            });
        expect(badSelectRes.status).toBe(400);
        expect(badSelectRes.body.message).toContain('Ungültige Auswahl');

        // 4. H3-Rest / N37: Termin.room allowlist rejects non-bookable calendars (e.g. 'Schule')
        const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
        const badRoomRes = await request(app)
            .post('/api/tickets')
            .set('Authorization', `Bearer ${tokens.lehrer1}`)
            .send({
                type: 'Raumreservierung',
                title: 'Fremder Kalender',
                date: tomorrow,
                termin: { room: 'Schule', start: '09:00', end: '10:00' }
            });
        expect(badRoomRes.status).toBe(400);
        expect(badRoomRes.body.message).toContain('Ungültiger Raum');

        // 5. H3-Rest: Action forms evaluate merged formDef.fields & formDef.validations (e.g. Stundenplan -> anVertretungsplanung)
        const stpCreate = await request(app)
            .post('/api/tickets')
            .set('Authorization', `Bearer ${tokens.stundenplaner}`)
            .send({
                type: 'Stundenplan-Ticket',
                title: 'Form Validation Test',
                description: 'Test',
                day: 'Montag',
                lessons: { min: 1, max: 2 }
            });
        expect(stpCreate.status).toBe(201);
        expect(stpCreate.body.lessons).toEqual({ min: 1, max: 2 });

        const badFormValRes = await request(app)
            .post(`/api/tickets/${stpCreate.body._id}/action`)
            .set('Authorization', `Bearer ${tokens.stundenplaner}`)
            .send({
                actionName: 'an Vertretungsplanung',
                formButtonName: 'übergeben',
                formData: {
                    dateFrom: '2099-06-15',
                    lessonFrom: 1,
                    dateUntil: '2099-06-10',
                    lessonUntil: 2
                }
            });
        expect(badFormValRes.status).toBe(400);
        expect(badFormValRes.body.message).toContain('Datum von kann nicht nach Datum bis liegen');

        // 6. Subscription name length and per-user subscription count cap
        const longNameRes = await request(app)
            .post('/api/settings/subscriptions')
            .set('Authorization', `Bearer ${tokens.lehrer1}`)
            .send({ name: 'x'.repeat(101), filter: { states: ['offen'] } });
        expect(longNameRes.status).toBe(400);

        await Subscription.insertMany(
            Array.from({ length: 25 }, (_, i) => ({
                userId: 'lehrer1',
                name: `Abo ${i}`,
                filter: { states: ['offen'] },
                lastMatchingTickets: []
            }))
        );
        const overLimitRes = await request(app)
            .post('/api/settings/subscriptions')
            .set('Authorization', `Bearer ${tokens.lehrer1}`)
            .send({ name: 'Abo 26', filter: { states: ['offen'] } });
        expect(overLimitRes.status).toBe(400);
        expect(overLimitRes.body.message).toContain('Maximale Anzahl');
    });

    it('should preserve reassigned Schulleitung assignee on multi-day AUV and prevent bot cascade cycles (Paket C: H5-Ergänzung, M20)', async () => {
        const Ticket = require('../src/models/ticket');
        const { cascadeAction } = require('../src/bots');

        // H5-Ergänzung: Multi-day AUV assigns slUsers[0] when assignee is not in Schulleitung,
        // and preserves an assignee who IS in Schulleitung on reassignment
        const User = require('../src/models/user');
        const authMod = require('../src/auth');
        await User.create({
            username: 'stellvertreter',
            displayName: 'Stellv. Schulleitung',
            groups: ['Schulleitung', 'Lehrkräfte'],
            lastSeenInLdap: new Date()
        });

        try {
            const day1 = new Date(Date.now() + 10 * 86400000).toISOString().slice(0, 10);
            const day2 = new Date(Date.now() + 12 * 86400000).toISOString().slice(0, 10);
            const auvRes = await request(app)
                .post('/api/tickets')
                .set('Authorization', `Bearer ${tokens.lehrer1}`)
                .send({
                    type: 'Außerunterrichtliche Veranstaltung',
                    title: 'Studienfahrt Berlin',
                    dateFrom: day1,
                    lessonFrom: 1,
                    dateUntil: day2,
                    lessonUntil: 6,
                    location: 'Berlin',
                    estimatedCosts: '5000 €',
                    estimatedCostsPerStudent: '250 €',
                    students: 'KS1 (20 SuS)',
                    colleaguesAgree: true,
                    acrossDepartments: true,
                    assignee: 'abteilungsleiter'
                });
            expect(auvRes.status).toBe(201);
            const slUsers = await authMod.getUsers(['Schulleitung']);
            const initialSlAssignee = auvRes.body.assignee;
            expect(slUsers.some(u => u.username === initialSlAssignee)).toBe(true);
            const otherSl = slUsers.find(u => u.username !== initialSlAssignee)?.username;
            expect(otherSl).toBeTruthy();

            // In offen.neu, 'zuweisen' is restricted to '@assignee'
            const currentAssigneeToken = authMod.extendAccessToken(initialSlAssignee, ['Schulleitung', 'Lehrkräfte']).token;
            const reassignRes = await request(app)
                .post(`/api/tickets/${auvRes.body._id}/action`)
                .set('Authorization', `Bearer ${currentAssigneeToken}`)
                .send({
                    actionName: 'zuweisen',
                    formData: { assignee: otherSl }
                });
            expect(reassignRes.status).toBe(200);
            expect(reassignRes.body.assignee).toBe(otherSl);
        } finally {
            await User.deleteOne({ username: 'stellvertreter' });
        }

        // M20: Cyclic parentTicket references must terminate without infinite recursion
        const cycA = await Ticket.create({
            id: 'CYC-1',
            type: 'Bewirtungsauftrag',
            title: 'Cycle A',
            creator: 'lehrer1',
            state: 'offen.neu',
            parentTicket: 'CYC-2'
        });
        const cycB = await Ticket.create({
            id: 'CYC-2',
            type: 'Bewirtungsauftrag',
            title: 'Cycle B',
            creator: 'lehrer1',
            state: 'offen.neu',
            parentTicket: 'CYC-1'
        });

        await cascadeAction(cycA, 'stornieren');
        const reloadedB = await Ticket.findById(cycB._id);
        expect(reloadedB.state).toBe('geschlossen.storniert');
    });

    it('should isolate test DB URIs reliably and ignore non-workflow JSONs in config/ (Paket D: N14, N19)', () => {
        const fs = require('fs');
        const connectDB = require('../src/db');
        const workflowEngine = require('../src/workflow');

        // N19: toTestMongoUri appends _test regardless of query string or custom DB name
        expect(connectDB.toTestMongoUri('mongodb://admin:pw@localhost:27017/tickets?authSource=admin'))
            .toBe('mongodb://admin:pw@localhost:27017/tickets_test?authSource=admin');
        expect(connectDB.toTestMongoUri('mongodb://localhost:27017/prod'))
            .toBe('mongodb://localhost:27017/prod_test');
        expect(connectDB.toTestMongoUri('mongodb://localhost:27017'))
            .toBe('mongodb://localhost:27017/tickets_test');
        expect(connectDB.toTestMongoUri('mongodb://localhost:27017/tickets_test?authSource=admin'))
            .toBe('mongodb://localhost:27017/tickets_test?authSource=admin');

        // N14: Non-workflow JSON files in config/ must not be loaded into workflows map
        const origReaddir = fs.readdirSync;
        const origReadFile = fs.readFileSync;
        try {
            const realFiles = origReaddir(require('path').join(__dirname, '../../config'));
            jest.spyOn(fs, 'readdirSync').mockReturnValue([...realFiles, 'paedml.json']);
            jest.spyOn(fs, 'readFileSync').mockImplementation((p, enc) => {
                if (String(p).endsWith('paedml.json')) {
                    return JSON.stringify({ secret: 'top-secret', bindPass: '12345' });
                }
                return origReadFile(p, enc);
            });

            workflowEngine.loadWorkflows();
            const loaded = workflowEngine.getWorkflows();
            expect(loaded.undefined).toBeUndefined();
            expect(Object.values(loaded).every(wf => typeof wf.type === 'string' && Array.isArray(wf.workflow))).toBe(true);
        } finally {
            fs.readdirSync.mockRestore?.();
            fs.readFileSync.mockRestore?.();
            workflowEngine.loadWorkflows();
        }
    });

    it('should cover regression audit fixes: CSP unsafe-eval, cross-team handover with assignee, AUV post-approval assignment, concurrent bots, Boolean/Integer edge cases, and untouched field tolerance', async () => {
        const Ticket = require('../src/models/ticket');
        const { sanitizeFieldValue, filterWritableFields } = require('../src/validation');
        const { runBotsForTicket } = require('../src/bots');
        const workflowEngine = require('../src/workflow');

        // 1. CSP allows 'unsafe-eval' for frontend new Function() evaluator while keeping 'unsafe-inline' out of script-src
        const cspRes = await request(app).get('/api/tickets');
        const csp = cspRes.headers['content-security-policy'] || '';
        expect(csp).toContain("script-src 'self' 'unsafe-eval'");
        expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);

        // 2. Sanitization edge cases: Boolean("false") === false, coerceInteger("   ") === '', dot-notation Termin folding
        expect(sanitizeFieldValue({ type: 'Boolean' }, 'false')).toBe(false);
        expect(sanitizeFieldValue({ type: 'Boolean' }, '0')).toBe(false);
        expect(sanitizeFieldValue({ type: 'Boolean' }, 'true')).toBe(true);
        expect(sanitizeFieldValue({ type: 'Integer' }, '   ')).toBe('');
        expect(sanitizeFieldValue({ type: 'Time' }, '14:00:00')).toBe('14:00');

        const rrWf = workflowEngine.getWorkflowForType('Raumreservierung');
        const folded = filterWritableFields({
            title: 'Dot Termin',
            date: '2099-05-10',
            'termin.room': 'Raum 318 (Konferenz)',
            'termin.start': '9:00',
            'termin.end': '10:00'
        }, rrWf, { ticketContext: { type: 'Raumreservierung' } });
        expect(folded.termin).toEqual({ room: 'Raum 318 (Konferenz)', start: '09:00', end: '10:00' });

        // Numeric validation rejects non-numeric strings on Integer fields
        const badIntRes = await request(app)
            .post('/api/tickets')
            .set('Authorization', `Bearer ${tokens.lehrer1}`)
            .send({
                type: 'Bewirtungsauftrag',
                title: 'Kaffee',
                eventType: 'intern',
                date: '2099-05-10',
                numberOfPersons: 'viele',
                room: 'Raum 318'
            });
        expect(badIntRes.status).toBe(400);
        expect(badIntRes.body.message).toContain('Ungültige Ganzzahl');

        // 3. Cross-team conversion (Stundenplan <-> Vertretungsplan) succeeds even when assignee was set
        const today = new Date().toISOString().slice(0, 10);
        const stpRes = await request(app)
            .post('/api/tickets')
            .set('Authorization', `Bearer ${tokens.stundenplaner}`)
            .send({
                type: 'Stundenplan-Ticket',
                title: 'Übergabe mit Assignee',
                description: 'Bitte übernehmen',
                day: 'Dienstag',
                lessons: { min: 1, max: 2 },
                assignee: 'stundenplaner'
            });
        expect(stpRes.status).toBe(201);
        expect(stpRes.body.assignee).toBe('stundenplaner');

        const toVrpRes = await request(app)
            .post(`/api/tickets/${stpRes.body._id}/action`)
            .set('Authorization', `Bearer ${tokens.stundenplaner}`)
            .send({
                actionName: 'an Vertretungsplanung',
                formButtonName: 'übergeben',
                formData: {
                    dateFrom: today,
                    lessonFrom: 1,
                    lessonUntil: 2
                }
            });
        expect(toVrpRes.status).toBe(200);
        expect(toVrpRes.body.type).toBe('Vertretungsplan-Ticket');
        expect(toVrpRes.body.assignee).toBe('');

        // Assign to vertretungsplaner, then hand back to Stundenplanung
        const assignVrp = await request(app)
            .post(`/api/tickets/${stpRes.body._id}/action`)
            .set('Authorization', `Bearer ${tokens.vertretungsplaner}`)
            .send({ actionName: 'zuweisen', formData: { assignee: 'vertretungsplaner' } });
        expect(assignVrp.status).toBe(200);

        const backToStp = await request(app)
            .post(`/api/tickets/${stpRes.body._id}/action`)
            .set('Authorization', `Bearer ${tokens.vertretungsplaner}`)
            .send({ actionName: 'an Stundenplanung' });
        expect(backToStp.status).toBe(200);
        expect(backToStp.body.type).toBe('Stundenplan-Ticket');
        expect(backToStp.body.assignee).toBe('');

        // 4. AUV post-approval: Vertretungsplanung can both process without changing AL assignee AND reassign to Vertretungsplanung
        const futureDay = new Date(Date.now() + 14 * 86400000).toISOString().slice(0, 10);
        const auvCreate = await request(app)
            .post('/api/tickets')
            .set('Authorization', `Bearer ${tokens.lehrer1}`)
            .send({
                type: 'Außerunterrichtliche Veranstaltung',
                title: 'Exkursion Kunsthalle',
                dateFrom: futureDay,
                lessonFrom: 1,
                dateUntil: futureDay,
                lessonUntil: 4,
                location: 'Stuttgart',
                estimatedCosts: '100 €',
                estimatedCostsPerStudent: '5 €',
                students: 'BK1 (20 SuS)',
                colleaguesAgree: true,
                acrossDepartments: false,
                assignee: 'abteilungsleiter'
            });
        expect(auvCreate.status).toBe(201);

        const auvApprove = await request(app)
            .post(`/api/tickets/${auvCreate.body._id}/action`)
            .set('Authorization', `Bearer ${tokens.abteilungsleiter}`)
            .send({ actionName: 'genehmigen' });
        expect(auvApprove.status).toBe(200);
        expect(auvApprove.body.state).toBe('offen.genehmigt');

        // Vertretungsplanung can set 'in Arbeit' even while historical assignee is still 'abteilungsleiter'
        const auvWork = await request(app)
            .post(`/api/tickets/${auvCreate.body._id}/action`)
            .set('Authorization', `Bearer ${tokens.vertretungsplaner}`)
            .send({
                actionName: 'bearbeiten',
                formButtonName: 'in Arbeit',
                formData: { assignee: 'abteilungsleiter', badges: [] }
            });
        expect(auvWork.status).toBe(200);
        expect(auvWork.body.state).toBe('offen.inArbeit');

        // Vertretungsplanung can assign to vertretungsplaner via zuweisen, while assigning to regular teacher fails
        const auvAssignOk = await request(app)
            .post(`/api/tickets/${auvCreate.body._id}/action`)
            .set('Authorization', `Bearer ${tokens.vertretungsplaner}`)
            .send({ actionName: 'zuweisen', formData: { assignee: 'vertretungsplaner' } });
        expect(auvAssignOk.status).toBe(200);
        expect(auvAssignOk.body.assignee).toBe('vertretungsplaner');

        const auvAssignBad = await request(app)
            .post(`/api/tickets/${auvCreate.body._id}/action`)
            .set('Authorization', `Bearer ${tokens.vertretungsplaner}`)
            .send({ actionName: 'zuweisen', formData: { assignee: 'lehrer1' } });
        expect(auvAssignBad.status).toBe(400);

        // 5. Untouched former-employee assignee does not block @creator from cancelling an old ticket
        const legacyIt = await Ticket.create({
            id: 'ITT-999',
            type: 'IT-Ticket',
            title: 'Alt-Ticket',
            description: 'Test',
            category: 'Hardware',
            location: 'Kein Raum',
            creator: 'lehrer1',
            assignee: 'ausgeschiedener_kollege',
            state: 'offen.neu'
        });
        const cancelLegacy = await request(app)
            .post(`/api/tickets/${legacyIt._id}/action`)
            .set('Authorization', `Bearer ${tokens.lehrer1}`)
            .send({ actionName: 'stornieren' });
        expect(cancelLegacy.status).toBe(200);
        expect(cancelLegacy.body.state).toBe('geschlossen.storniert');

        // 6. >6 concurrent runBotsForTicket calls execute independently (AsyncLocalStorage per chain)
        const concurrentConfs = await Promise.all(
            Array.from({ length: 8 }, (_, idx) =>
                Ticket.create({
                    id: `KNF-CONC-${idx}`,
                    type: 'Konferenz',
                    title: `Parallel Konferenz ${idx}`,
                    date: futureDay,
                    timeStart: '14:00',
                    timeEnd: '15:00',
                    calendarMode: 'none',
                    creator: 'schulleiter',
                    state: 'offen.neu'
                })
            )
        );
        await Promise.all(concurrentConfs.map(t => runBotsForTicket(t)));
        const reloadedConfs = await Ticket.find({ id: { $regex: /^KNF-CONC-/ } });
        expect(reloadedConfs).toHaveLength(8);
        expect(reloadedConfs.every(t => t.state === 'offen.eingetragen')).toBe(true);
    });
});

