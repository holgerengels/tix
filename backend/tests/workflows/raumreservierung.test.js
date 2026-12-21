const request = require('supertest');
const app = require('../../src/server');
const mongoose = require('mongoose');
const { getTokens, clearDatabase, closeDatabase } = require('../setup');
const { loadBots } = require('../../src/bots');
const Ticket = require('../../src/models/ticket');

// Stateful mock for CalDAV
const mockEvents = {
    'Raum 513 (Besprechung)': [],
    'Raum 318 (Konferenz)': []
};

jest.mock('../../src/caldav', () => ({
    _mockEvents: mockEvents,
    addEvent: jest.fn().mockImplementation(async (calendarName, ticketId, targetDate, startHHMM, endHHMM, description) => {
        if (!mockEvents[calendarName]) mockEvents[calendarName] = [];
        mockEvents[calendarName].push({ id: ticketId, targetDate, startHHMM, endHHMM });
        return true;
    }),
    deleteEvent: jest.fn().mockImplementation(async (calendarName, ticketId) => {
        if (mockEvents[calendarName]) {
            mockEvents[calendarName] = mockEvents[calendarName].filter(e => e.id !== ticketId);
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
        { name: 'Raum 513 (Besprechung)', href: '/r101' },
        { name: 'Raum 318 (Konferenz)', href: '/r318' }
    ]),
    getAllAvailability: jest.fn().mockResolvedValue({}),
    checkRoomAvailability: jest.fn().mockImplementation(async (roomName, dateStr, startHHMM, endHHMM, excludeTicketId = null) => {
        const events = mockEvents[roomName] || [];
        const cleanStart = startHHMM.toString().replace(':', '').padStart(4, '0');
        const cleanEnd = endHHMM.toString().replace(':', '').padStart(4, '0');

        for (const evt of events) {
            if (evt.targetDate === dateStr) {
                if (excludeTicketId && evt.id === excludeTicketId) continue;
                const evtStart = evt.startHHMM.replace(':', '').padStart(4, '0');
                const evtEnd = evt.endHHMM.replace(':', '').padStart(4, '0');
                if (cleanStart < evtEnd && cleanEnd > evtStart) {
                    return false;
                }
            }
        }
        return true;
    })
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
    // clear calendar state
    mockEvents['Raum 513 (Besprechung)'] = [];
    mockEvents['Raum 318 (Konferenz)'] = [];
});

afterAll(async () => {
    await closeDatabase();
});

describe('Workflow: Raumreservierung', () => {

    it('should complete the full lifecycle of a Raumreservierung including calendar sync', async () => {
        // --- 1. lehrer1 creates Raumreservierung ticket ---
        const ticketPayload = {
            type: 'Raumreservierung',
            title: 'Klassenausflug Planung',
            description: 'Besprechung im kleinen Kreis',
            date: new Date().toISOString().split('T')[0], // Today
            termin: {
                room: 'Raum 513 (Besprechung)',
                start: '14:00',
                end: '15:00'
            }
        };

        const res = await request(app)
            .post('/api/tickets')
            .set('Authorization', `Bearer ${tokens.lehrer1}`)
            .send(ticketPayload);

        expect(res.status).toBe(201);
        const t1 = res.body;

        // The "eintragen" bot runs immediately on 'offen.neu', calling caldav.addEvent, then sets to 'offen.eingetragen'.
        expect(t1.state).toBe('offen.eingetragen');
        expect(caldav.addEvent).toHaveBeenCalledTimes(1);
        expect(caldav.addEvent).toHaveBeenCalledWith(
            'Raum 513 (Besprechung)',
            t1.id,
            ticketPayload.date,
            '14:00',
            '15:00',
            ticketPayload.title
        );

        // Verify the event is in the simulated calendar server
        expect(caldav._mockEvents['Raum 513 (Besprechung)'].length).toBe(1);
        expect(caldav._mockEvents['Raum 513 (Besprechung)'][0].id).toBe(t1.id);
        expect(caldav._mockEvents['Raum 513 (Besprechung)'][0].startHHMM).toBe('14:00');
        expect(caldav._mockEvents['Raum 513 (Besprechung)'][0].endHHMM).toBe('15:00');

        // --- 2. lehrer1 verschiebt (reschedules) the reservation ---
        const resVerschieben = await request(app)
            .post(`/api/tickets/${t1._id}/action`)
            .set('Authorization', `Bearer ${tokens.lehrer1}`)
            .send({
                actionName: 'verschieben',
                formButtonName: 'verschieben',
                formData: {
                    'termin.room': 'Raum 318 (Konferenz)',
                    'termin.start': '15:00',
                    'termin.end': '16:00'
                }
            });

        expect(resVerschieben.status).toBe(200);

        // The action sets state to 'offen.verschoben', which triggers the 'verschieben' bot.
        // The bot then calls caldav.addEvent again with the new details and sets state to 'offen.eingetragen'.
        // Wait briefly for the async bot to process 'offen.verschoben'
        await new Promise(resolve => setTimeout(resolve, 300));

        // Fetch the updated ticket from the database since the bot updates it in the background
        const updatedT1 = await Ticket.findById(t1._id);

        expect(updatedT1.state).toBe('offen.eingetragen');
        expect(caldav.addEvent).toHaveBeenCalledTimes(2);
        expect(caldav.addEvent).toHaveBeenCalledWith(
            'Raum 318 (Konferenz)',
            t1.id,
            ticketPayload.date,
            '15:00',
            '16:00',
            ticketPayload.title
        );

        // Verify that the old event was deleted during verschieben using the new ID-based method
        expect(caldav.deleteEventByTicketId).toHaveBeenCalledTimes(1);
        expect(caldav.deleteEventByTicketId).toHaveBeenCalledWith(t1.id);
        // Normal deleteEvent is not called yet
        expect(caldav.deleteEvent).toHaveBeenCalledTimes(0);

        // TEST SAYS: check kalender-server to see if the ticket is in the correct room-calendar and has the correct time
        expect(caldav._mockEvents['Raum 513 (Besprechung)'].length).toBe(0); // completely removed from old room
        expect(caldav._mockEvents['Raum 318 (Konferenz)'].length).toBe(1); // placed securely in the new room
        const movedEvent = caldav._mockEvents['Raum 318 (Konferenz)'][0];
        expect(movedEvent.id).toBe(t1.id);
        expect(movedEvent.startHHMM).toBe('15:00');
        expect(movedEvent.endHHMM).toBe('16:00');

        // --- 3. lehrer1 storniert (cancels) the reservation ---
        const resStorno = await request(app)
            .post(`/api/tickets/${t1._id}/action`)
            .set('Authorization', `Bearer ${tokens.lehrer1}`)
            .send({ actionName: 'stornieren' });

        expect(resStorno.status).toBe(200);

        // The action sets state to 'offen.storniert'. The bot then runs "stornieren" function.
        // It calls caldav.deleteEvent, and then sets state to 'geschlossen.storniert'.
        expect(resStorno.body.state).toBe('geschlossen.storniert');
        // deleteEvent is called once during stornieren
        expect(caldav.deleteEvent).toHaveBeenCalledTimes(1);
        expect(caldav.deleteEvent).toHaveBeenCalledWith('Raum 318 (Konferenz)', t1.id);

        // Verify it was cleared out of the simulated calendar server entirely
        expect(caldav._mockEvents['Raum 318 (Konferenz)'].length).toBe(0);
    });

    it('should reject ticket creation when the room is already booked (double booking prevention)', async () => {
        const today = new Date().toISOString().split('T')[0];

        // Simulate an existing booking in mockEvents (either from another ticket or external calendar)
        mockEvents['Raum 513 (Besprechung)'].push({
            id: 'OTHER-EVENT',
            targetDate: today,
            startHHMM: '10:00',
            endHHMM: '11:00'
        });

        // Attempt to create a reservation for overlapping time: 10:30 - 11:30
        const overlappingPayload = {
            type: 'Raumreservierung',
            title: 'Doppelbuchung Test',
            date: today,
            termin: {
                room: 'Raum 513 (Besprechung)',
                start: '10:30',
                end: '11:30'
            }
        };

        const res = await request(app)
            .post('/api/tickets')
            .set('Authorization', `Bearer ${tokens.lehrer1}`)
            .send(overlappingPayload);

        expect(res.status).toBe(400);
        expect(res.body.message).toContain('Validation failed');
        expect(res.body.message).toContain('Der gewählte Raum ist zu dieser Zeit bereits belegt');

        // Verify ticket was NOT created in DB
        const count = await Ticket.countDocuments({ title: 'Doppelbuchung Test' });
        expect(count).toBe(0);
    });

    it('should reject ticket creation when the CalDAV server is unreachable', async () => {
        const today = new Date().toISOString().split('T')[0];

        // Simulate CalDAV server error / offline
        caldav.checkRoomAvailability.mockImplementationOnce(async () => {
            throw new Error('Kalender-Server nicht erreichbar (ETIMEDOUT)');
        });

        const payload = {
            type: 'Raumreservierung',
            title: 'Server Offline Test',
            date: today,
            termin: {
                room: 'Raum 513 (Besprechung)',
                start: '12:00',
                end: '13:00'
            }
        };

        const res = await request(app)
            .post('/api/tickets')
            .set('Authorization', `Bearer ${tokens.lehrer1}`)
            .send(payload);

        expect(res.status).toBe(400);
        expect(res.body.message).toContain('Validation failed');
        expect(res.body.message).toContain('Kalender-Server nicht erreichbar');

        // Verify ticket was NOT created in DB
        const count = await Ticket.countDocuments({ title: 'Server Offline Test' });
        expect(count).toBe(0);
    });

    it('should reject rescheduling when the target room/slot is occupied', async () => {
        const today = new Date().toISOString().split('T')[0];

        // Create first ticket at 09:00 - 10:00
        const res1 = await request(app)
            .post('/api/tickets')
            .set('Authorization', `Bearer ${tokens.lehrer1}`)
            .send({
                type: 'Raumreservierung',
                title: 'Erstes Ticket',
                date: today,
                termin: { room: 'Raum 513 (Besprechung)', start: '09:00', end: '10:00' }
            });
        expect(res1.status).toBe(201);
        const t1 = res1.body;

        // Simulate another event in Raum 318 at 14:00 - 15:00
        mockEvents['Raum 318 (Konferenz)'].push({
            id: 'COLLISION-EVENT',
            targetDate: today,
            startHHMM: '14:00',
            endHHMM: '15:00'
        });

        // Attempt to reschedule t1 to Raum 318 at 14:30 - 15:30 (overlaps!)
        const resMove = await request(app)
            .post(`/api/tickets/${t1._id}/action`)
            .set('Authorization', `Bearer ${tokens.lehrer1}`)
            .send({
                actionName: 'verschieben',
                formButtonName: 'verschieben',
                formData: {
                    termin: {
                        room: 'Raum 318 (Konferenz)',
                        start: '14:30',
                        end: '15:30'
                    }
                }
            });

        expect(resMove.status).toBe(400);
        expect(resMove.body.message).toContain('Validation failed');
        expect(resMove.body.message).toContain('Der gewählte Raum ist zu dieser Zeit bereits belegt');
    });
});
