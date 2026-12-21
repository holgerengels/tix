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
                formData: {
                    state: 'geschlossen.erledigt',
                    creator: 'admin',
                    type: 'IT-Ticket',
                    starredBy: ['admin'],
                    assignee: 'stundenplaner'
                }
            });
        expect(actionRes.status).toBe(200);
        expect(actionRes.body.state).toBe('offen.neu');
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
});

