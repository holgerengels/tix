const request = require('supertest');
const app = require('../../src/server');
const mongoose = require('mongoose');
const { getTokens, clearDatabase, closeDatabase } = require('../setup');
const { loadBots } = require('../../src/bots');
const Ticket = require('../../src/models/ticket');

// Stateful mock for CalDAV
const mockEvents = {
    'Raum 318 (Konferenz)': [],
    'personal': []
};

jest.mock('../../src/caldav', () => ({
    _mockEvents: mockEvents,
    addEvent: jest.fn().mockImplementation(async (calendarName, ticketId, targetDate, startHHMM, endHHMM, description, attendees = [], ownerEmail = null) => {
        const cal = calendarName || 'personal';
        if (!mockEvents[cal]) mockEvents[cal] = [];
        mockEvents[cal].push({ id: ticketId, targetDate, startHHMM, endHHMM, attendees, ownerEmail });
        return true;
    }),
    deleteEvent: jest.fn().mockImplementation(async (calendarName, ticketId, ownerEmail = null) => {
        const cal = calendarName || 'personal';
        if (mockEvents[cal]) {
            mockEvents[cal] = mockEvents[cal].filter(e => e.id !== ticketId);
        }
        return true;
    }),
    deleteEventByTicketId: jest.fn().mockImplementation(async (ticketId) => {
        Object.keys(mockEvents).forEach(cal => {
            mockEvents[cal] = mockEvents[cal].filter(e => e.id !== ticketId);
        });
        return true;
    }),
    getCalendars: jest.fn().mockResolvedValue([
        { name: 'Raum 318 (Konferenz)', href: '/r318' },
        { name: 'personal', href: '/personal' }
    ]),
    getAllAvailability: jest.fn().mockResolvedValue({}),
    getEventAttendees: jest.fn().mockImplementation(async (calendarName, ticketId, ownerEmail = null) => {
        const cal = calendarName || 'personal';
        const event = (mockEvents[cal] || []).find(e => e.id === ticketId);
        return event ? event.attendees || [] : [];
    }),
    checkRoomAvailability: jest.fn().mockResolvedValue(true)
}));

const caldav = require('../../src/caldav');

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
    jest.clearAllMocks();
    mockEvents['Raum 318 (Konferenz)'] = [];
    mockEvents['personal'] = [];
});

afterAll(async () => {
    await closeDatabase();
});

describe('Workflow: Konferenz', () => {

    it('should create a Konferenz without automatic sub-tickets', async () => {
        // Create a Konferenz ticket (room/catering fields have been removed)
        const ticketPayload = {
            type: 'Konferenz',
            title: 'Gesamtkonferenz Q3',
            date: new Date().toISOString().split('T')[0],
            timeStart: '14:00',
            timeEnd: '16:00',
            calendarMode: 'invite',
            assignee: 'lehrer1',
            participants: [
                { name: 'lehrer1', status: 'eingeladen' },
                { name: 'lehrer2', status: 'eingeladen' }
            ]
        };

        const res = await request(app)
            .post('/api/tickets')
            .set('Authorization', `Bearer ${tokens.schulleiter}`)
            .send(ticketPayload);

        expect(res.status).toBe(201);
        const knf = res.body;

        // The "eintragen" bot runs and sets state to offen.eingetragen
        expect(knf.state).toBe('offen.eingetragen');

        // Wait for async bot processing
        await new Promise(resolve => setTimeout(resolve, 500));

        // No sub-tickets should be created automatically
        const subTickets = await Ticket.find({ parentTicket: knf.id });
        expect(subTickets.length).toBe(0);

        // CalDAV should only have been called for personal calendar
        expect(caldav.addEvent).toHaveBeenCalledTimes(1);
        expect(caldav.addEvent).toHaveBeenCalledWith(
            'personal',
            expect.any(String),
            expect.any(String),
            expect.any(String),
            expect.any(String),
            expect.any(String),
            expect.any(Array),
            expect.any(String)
        );
    });

    it('should handle calendarMode: entry without sending attendees', async () => {
        const ticketPayload = {
            type: 'Konferenz',
            title: 'GLK für alle',
            date: new Date().toISOString().split('T')[0],
            timeStart: '14:00',
            timeEnd: '16:00',
            calendarMode: 'entry',
            participants: [
                { name: 'lehrer1', status: 'eingeladen' },
                { name: 'lehrer2', status: 'eingeladen' }
            ]
        };

        const res = await request(app)
            .post('/api/tickets')
            .set('Authorization', `Bearer ${tokens.schulleiter}`)
            .send(ticketPayload);

        expect(res.status).toBe(201);
        expect(res.body.state).toBe('offen.eingetragen');

        await new Promise(resolve => setTimeout(resolve, 500));

        // Event should be added to personal calendar with EMPTY attendees
        expect(caldav.addEvent).toHaveBeenCalledTimes(1);
        const attendeesArg = caldav.addEvent.mock.calls[0][6];
        expect(attendeesArg).toEqual([]);
    });

    it('should handle calendarMode: none without creating CalDAV event', async () => {
        const ticketPayload = {
            type: 'Konferenz',
            title: 'Informelle Besprechung',
            date: new Date().toISOString().split('T')[0],
            timeStart: '14:00',
            timeEnd: '16:00',
            calendarMode: 'none',
            participants: [
                { name: 'lehrer1', status: 'eingeladen' }
            ]
        };

        const res = await request(app)
            .post('/api/tickets')
            .set('Authorization', `Bearer ${tokens.schulleiter}`)
            .send(ticketPayload);

        expect(res.status).toBe(201);
        expect(res.body.state).toBe('offen.eingetragen');

        await new Promise(resolve => setTimeout(resolve, 500));

        // CalDAV should NOT be called
        expect(caldav.addEvent).not.toHaveBeenCalled();
    });

    it('should handle mixed participants: internal user, external email, attendance-only', async () => {
        const ticketPayload = {
            type: 'Konferenz',
            title: 'Gemischte Teilnehmer',
            date: new Date().toISOString().split('T')[0],
            timeStart: '14:00',
            timeEnd: '16:00',
            calendarMode: 'invite',
            participants: [
                { name: 'lehrer1', email: 'lehrer1@valckenburgschule.de', status: 'eingeladen' },
                { email: 'gast@extern.de', status: 'eingeladen' },
                { name: 'Herr Müller', status: 'eingeladen' }
            ]
        };

        const res = await request(app)
            .post('/api/tickets')
            .set('Authorization', `Bearer ${tokens.schulleiter}`)
            .send(ticketPayload);

        expect(res.status).toBe(201);
        expect(res.body.state).toBe('offen.eingetragen');

        // CalDAV should be called with attendees from participants with email
        // lehrer1 has direct email, gast has direct email, Herr Müller has no email (skipped)
        const attendeesArg = caldav.addEvent.mock.calls[0][6];
        expect(attendeesArg).toBeDefined();
        expect(attendeesArg.length).toBe(2);
        expect(attendeesArg.find(a => a.email === 'lehrer1@valckenburgschule.de')).toBeTruthy();
        expect(attendeesArg.find(a => a.email === 'gast@extern.de')).toBeTruthy();
    });

    it('should cascade stornierung to sub-tickets', async () => {
        // Create Konferenz
        const res = await request(app)
            .post('/api/tickets')
            .set('Authorization', `Bearer ${tokens.schulleiter}`)
            .send({
                type: 'Konferenz',
                title: 'Storno-Test',
                date: new Date().toISOString().split('T')[0],
                timeStart: '09:00',
                timeEnd: '10:00',
                calendarMode: 'invite',
                participants: [{ name: 'lehrer1', status: 'eingeladen' }]
            });

        expect(res.status).toBe(201);
        const knf = res.body;

        await new Promise(resolve => setTimeout(resolve, 500));

        // Manually create a Raumreservierung sub-ticket
        const subRes = await request(app)
            .post('/api/tickets')
            .set('Authorization', `Bearer ${tokens.schulleiter}`)
            .send({
                type: 'Raumreservierung',
                title: 'Storno-Test Raum',
                date: knf.date || new Date().toISOString().split('T')[0],
                termin: { room: 'Raum 318 (Konferenz)', start: '09:00', end: '10:00' },
                parentTicket: knf.id
            });

        expect(subRes.status).toBe(201);

        // Create a 3rd-level Bewirtungsauftrag under the Raumreservierung (M11 multi-level cascade)
        const bwtChildRes = await request(app)
            .post('/api/tickets')
            .set('Authorization', `Bearer ${tokens.schulleiter}`)
            .send({
                type: 'Bewirtungsauftrag',
                title: 'Storno-Test Bewirtung (genehmigt)',
                eventType: 'intern',
                date: knf.date,
                numberOfPersons: 10,
                room: 'Raum 318',
                breakfast: true,
                bfDrinksAndFood: ['Kaffee'],
                breakfastTime: '09:00',
                endTime: '10:00',
                parentTicket: subRes.body.id
            });
        expect(bwtChildRes.status).toBe(201);

        // Create a direct Bewirtungsauftrag already in 'offen.inArbeit' (Mensateam started working)
        const bwtInWorkRes = await request(app)
            .post('/api/tickets')
            .set('Authorization', `Bearer ${tokens.schulleiter}`)
            .send({
                type: 'Bewirtungsauftrag',
                title: 'Storno-Test Bewirtung (in Arbeit)',
                eventType: 'intern',
                date: knf.date,
                numberOfPersons: 10,
                room: 'Raum 318',
                breakfast: true,
                bfDrinksAndFood: ['Brezeln'],
                breakfastTime: '09:00',
                endTime: '10:00',
                parentTicket: knf.id
            });
        expect(bwtInWorkRes.status).toBe(201);
        await Ticket.findByIdAndUpdate(bwtInWorkRes.body._id, { $set: { state: 'offen.inArbeit' } });

        await new Promise(resolve => setTimeout(resolve, 300));

        // Verify Raumreservierung sub-ticket exists and is eingetragen
        const raumBefore = await Ticket.findById(subRes.body._id);
        expect(raumBefore.state).toBe('offen.eingetragen');

        // --- Stornieren ---
        const stornoRes = await request(app)
            .post(`/api/tickets/${knf._id}/action`)
            .set('Authorization', `Bearer ${tokens.schulleiter}`)
            .send({ actionName: 'stornieren' });

        expect(stornoRes.status).toBe(200);
        expect(stornoRes.body.state).toBe('geschlossen.storniert');

        // Wait for cascading bots
        await new Promise(resolve => setTimeout(resolve, 300));

        // Raumreservierung AND its Bewirtungsauftrag child must both be geschlossen.storniert
        const raumAfter = await Ticket.findById(subRes.body._id);
        expect(raumAfter.state).toBe('geschlossen.storniert');
        const bwtChildAfter = await Ticket.findById(bwtChildRes.body._id);
        expect(bwtChildAfter.state).toBe('geschlossen.storniert');

        // Bewirtungsauftrag already in 'offen.inArbeit' stays 'offen.inArbeit' and receives a warning comment
        const Comment = require('../../src/models/comment');
        const bwtInWorkAfter = await Ticket.findById(bwtInWorkRes.body._id);
        expect(bwtInWorkAfter.state).toBe('offen.inArbeit');
        const warnComments = await Comment.find({ ticket: bwtInWorkRes.body._id });
        expect(warnComments.some(c => c.text.includes('stornieren'))).toBe(true);

        // CalDAV event should have been deleted
        expect(caldav.deleteEvent).toHaveBeenCalled();
    });

    it('should allow protokollieren action with attendance data', async () => {
        // Create simple Konferenz
        const res = await request(app)
            .post('/api/tickets')
            .set('Authorization', `Bearer ${tokens.schulleiter}`)
            .send({
                type: 'Konferenz',
                title: 'Protokoll-Test',
                date: new Date().toISOString().split('T')[0],
                timeStart: '14:00',
                timeEnd: '15:00',
                calendarMode: 'invite',
                participants: [
                    { name: 'lehrer1', status: 'eingeladen' },
                    { name: 'lehrer2', status: 'eingeladen' }
                ]
            });

        expect(res.status).toBe(201);
        const knf = res.body;
        expect(knf.state).toBe('offen.eingetragen');

        // --- Durchführen ---
        const conductRes = await request(app)
            .post(`/api/tickets/${knf._id}/action`)
            .set('Authorization', `Bearer ${tokens.schulleiter}`)
            .send({
                actionName: 'durchführen'
            });

        expect(conductRes.status).toBe(200);
        expect(conductRes.body.state).toBe('offen.durchgeführt');

        // stornieren is no longer available once conducted
        const lateStornoRes = await request(app)
            .post(`/api/tickets/${knf._id}/action`)
            .set('Authorization', `Bearer ${tokens.schulleiter}`)
            .send({ actionName: 'stornieren' });
        expect(lateStornoRes.status).toBe(400);

        // --- Protokollieren (Zwischenspeichern) ---
        const draftRes = await request(app)
            .post(`/api/tickets/${knf._id}/action`)
            .set('Authorization', `Bearer ${tokens.schulleiter}`)
            .send({
                actionName: 'protokollieren',
                formButtonName: 'Zwischenspeichern',
                formData: {
                    participants: [
                        { name: 'lehrer1', status: 'anwesend' },
                        { name: 'lehrer2', status: 'entschuldigt' }
                    ],
                    protocol: '<p>Stichpunkte...</p>'
                }
            });

        expect(draftRes.status).toBe(200);
        expect(draftRes.body.state).toBe('offen.durchgeführt');

        // --- Protokollieren (Protokoll finalisieren) ---
        const protoRes = await request(app)
            .post(`/api/tickets/${knf._id}/action`)
            .set('Authorization', `Bearer ${tokens.schulleiter}`)
            .send({
                actionName: 'protokollieren',
                formButtonName: 'Protokoll finalisieren',
                formData: {
                    participants: [
                        { name: 'lehrer1', status: 'anwesend' },
                        { name: 'lehrer2', status: 'entschuldigt' }
                    ],
                    protocol: '<p>Tagesordnung besprochen. Nächste Sitzung am Montag.</p>',
                    protocolFinalized: true
                }
            });

        expect(protoRes.status).toBe(200);
        expect(protoRes.body.state).toBe('offen.protokolliert');

        // --- Absegnen ---
        const approveRes = await request(app)
            .post(`/api/tickets/${knf._id}/action`)
            .set('Authorization', `Bearer ${tokens.schulleiter}`)
            .send({
                actionName: 'absegnen',
                formButtonName: 'Absegnen & abschließen',
                formData: {
                    protocolApproved: true
                }
            });

        expect(approveRes.status).toBe(200);
        expect(approveRes.body.state).toBe('geschlossen.ok');

        // Verify attendance data and approval were saved
        const updated = await Ticket.findById(knf._id);
        expect(updated.get('participants')).toEqual([
            { name: 'lehrer1', status: 'anwesend' },
            { name: 'lehrer2', status: 'entschuldigt' }
        ]);
        expect(updated.get('protocol')).toContain('Tagesordnung besprochen');
        expect(updated.get('protocolFinalized')).toBe(true);
        expect(updated.get('protocolApproved')).toBe(true);
    });

    it('should reject creation of a Konferenz by a non-Schulleitung user', async () => {
        const ticketPayload = {
            type: 'Konferenz',
            title: 'Unauthorized Test',
            date: new Date().toISOString().split('T')[0],
            timeStart: '15:00',
            timeEnd: '15:00',
            calendarMode: 'invite',
            participants: [{ name: 'lehrer1', status: 'eingeladen' }]
        };

        const res = await request(app)
            .post('/api/tickets')
            .set('Authorization', `Bearer ${tokens.lehrer1}`)
            .send(ticketPayload);

        expect(res.status).toBe(403);
    });

    it('should query participant responses from CalDAV and update ticket', async () => {
        // Create mock users in DB with employeeId so they can be resolved
        const User = require('../../src/models/user');
        await User.findOneAndUpdate({ username: 'lehrer1' }, { username: 'lehrer1', displayName: 'Max Mustermann', employeeId: 'm.mustermann' }, { upsert: true });
        await User.findOneAndUpdate({ username: 'lehrer2' }, { username: 'lehrer2', displayName: 'Sabine Keller', employeeId: 's.keller' }, { upsert: true });
        await User.findOneAndUpdate({ username: 'schulleiter' }, { username: 'schulleiter', displayName: 'Thomas Braun', employeeId: 't.braun' }, { upsert: true });

        // --- 1. Create Konferenz ticket (including a pre-excused participant - M13) ---
        const ticketPayload = {
            type: 'Konferenz',
            title: 'Responsetest Konferenz',
            date: new Date().toISOString().split('T')[0],
            timeStart: '14:00',
            timeEnd: '16:00',
            calendarMode: 'invite',
            participants: [
                { name: 'lehrer1', status: 'eingeladen' },
                { name: 'lehrer2', status: 'eingeladen' },
                { name: 'schulleiter', status: 'entschuldigt' }
            ]
        };

        const res = await request(app)
            .post('/api/tickets')
            .set('Authorization', `Bearer ${tokens.schulleiter}`)
            .send(ticketPayload);

        expect(res.status).toBe(201);
        const knf = res.body;

        // Wait for async bot to create the personal calendar event
        await new Promise(resolve => setTimeout(resolve, 500));

        // --- 2. Simulate responses in mock CalDAV event on creator's personal calendar ---
        const event = mockEvents['personal'].find(e => e.id === knf.id);
        expect(event).toBeTruthy();
        // schulleiter still has NEEDS-ACTION in CalDAV, which must NOT overwrite manual 'entschuldigt'
        event.attendees = [
            { email: 'm.mustermann@valckenburgschule.de', cn: 'Max Mustermann', partstat: 'ACCEPTED' },
            { email: 's.keller@valckenburgschule.de', cn: 'Sabine Keller', partstat: 'DECLINED' },
            { email: 't.braun@valckenburgschule.de', cn: 'Thomas Braun', partstat: 'NEEDS-ACTION' }
        ];

        // --- 3. Trigger checkResponses bot ---
        const parentTicket = await Ticket.findById(knf._id);
        const { runBotsForTicket } = require('../../src/bots');
        await runBotsForTicket(parentTicket);

        // Wait for async bot processing
        await new Promise(resolve => setTimeout(resolve, 500));

        // --- 4. Verify participant status was updated and manual excuse preserved ---
        const updated = await Ticket.findById(knf._id);
        const participants = updated.get('participants');
        
        const p1 = participants.find(p => p.name === 'lehrer1');
        const p2 = participants.find(p => p.name === 'lehrer2');
        const p3 = participants.find(p => p.name === 'schulleiter');

        expect(p1.status).toBe('anwesend');
        expect(p2.status).toBe('entschuldigt');
        expect(p3.status).toBe('entschuldigt');
    });

    it('should propagate timeStart, timeEnd, and date changes to Raumreservierung and Bewirtungsauftrag sub-tickets (M13 syncDate)', async () => {
        const day1 = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
        const day2 = new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10);

        const knfRes = await request(app)
            .post('/api/tickets')
            .set('Authorization', `Bearer ${tokens.schulleiter}`)
            .send({
                type: 'Konferenz',
                title: 'Sync-Test',
                date: day1,
                timeStart: '09:00',
                timeEnd: '10:30',
                calendarMode: 'none',
                participants: [
                    { name: 'lehrer1', status: 'eingeladen' },
                    { name: 'lehrer2', status: 'eingeladen' }
                ]
            });
        expect(knfRes.status).toBe(201);
        const knf = knfRes.body;

        const raumRes = await request(app)
            .post('/api/tickets')
            .set('Authorization', `Bearer ${tokens.schulleiter}`)
            .send({
                type: 'Raumreservierung',
                title: 'Sync-Test Raum',
                date: day1,
                termin: { room: 'Raum 318 (Konferenz)', start: '09:00', end: '10:30' },
                parentTicket: knf.id
            });
        expect(raumRes.status).toBe(201);

        const bwtRes = await request(app)
            .post('/api/tickets')
            .set('Authorization', `Bearer ${tokens.schulleiter}`)
            .send({
                type: 'Bewirtungsauftrag',
                title: 'Sync-Test Bewirtung',
                eventType: 'intern',
                date: day1,
                numberOfPersons: 2,
                room: 'Raum 318',
                breakfast: true,
                bfDrinksAndFood: ['Kaffee'],
                breakfastTime: '09:00',
                endTime: '10:30',
                parentTicket: knf.id
            });
        expect(bwtRes.status).toBe(201);

        // Reschedule Konferenz via 'ändern'
        const changeRes = await request(app)
            .post(`/api/tickets/${knf._id}/action`)
            .set('Authorization', `Bearer ${tokens.schulleiter}`)
            .send({
                actionName: 'ändern',
                formButtonName: 'Änderungen speichern',
                formData: {
                    date: day2,
                    timeStart: '11:00',
                    timeEnd: '12:30',
                    participants: [
                        { name: 'lehrer1', status: 'eingeladen' },
                        { name: 'lehrer2', status: 'eingeladen' },
                        { name: 'schulleiter', status: 'eingeladen' }
                    ]
                }
            });
        expect(changeRes.status).toBe(200);

        const raumUpdated = await Ticket.findById(raumRes.body._id);
        expect(raumUpdated.get('date')).toBe(day2);
        expect(raumUpdated.get('termin')).toEqual({ room: 'Raum 318 (Konferenz)', start: '11:00', end: '12:30' });
        expect(raumUpdated.state).toBe('offen.eingetragen');

        const bwtUpdated = await Ticket.findById(bwtRes.body._id);
        expect(bwtUpdated.get('date')).toBe(day2);
        expect(bwtUpdated.get('breakfastTime')).toBe('11:00');
        expect(bwtUpdated.get('endTime')).toBe('12:30');
        expect(bwtUpdated.get('numberOfPersons')).toBe(3);
    });
});
