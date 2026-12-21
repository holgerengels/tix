const app = require('../src/server');
const mongoose = require('mongoose');
const { clearDatabase, closeDatabase } = require('./setup');
const Subscription = require('../src/models/subscription');
const Ticket = require('../src/models/ticket');
const User = require('../src/models/user');
const { updateUserSettings } = require('../src/auth');
const { runSubscriptionCheck } = require('../src/subscriptionWorker');
const { getTestNotifications, clearTestNotifications } = require('../src/publisher');
const { loadBots } = require('../src/bots');

beforeAll(async () => {
    if (mongoose.connection.readyState !== 1) {
        await new Promise(resolve => mongoose.connection.once('connected', resolve));
    }
    await new Promise(resolve => setTimeout(resolve, 500));
    loadBots();

    await updateUserSettings('testuser', { notificationUri: 'test:testuser@local' });
    await User.updateOne({ username: 'testuser' }, { $set: { groups: ['Netzwerkteam'] } });
    await updateUserSettings('lehrer1', { notificationUri: 'test:lehrer1@local' });
});

beforeEach(async () => {
    await clearDatabase();
    clearTestNotifications();
});

afterAll(async () => {
    await closeDatabase();
});

describe('SubscriptionWorker - only notify on newly added tickets', () => {
    it('should notify only when tickets are added, not when tickets are removed or change state', async () => {
        // Create a subscription for open IT-Tickets
        const sub = await Subscription.create({
            userId: 'testuser',
            name: 'Offene IT Tickets',
            filter: { type: 'IT-Ticket', states: ['offen'] },
            lastMatchingTickets: []
        });

        // 1. Initial state: create ticket T1 (offen.neu)
        const t1 = await Ticket.create({
            id: 'IT-1',
            type: 'IT-Ticket',
            title: 'Drucker defekt',
            state: 'offen.neu',
            creator: 'lehrer1'
        });

        // First check -> T1 is newly added -> notification expected
        await runSubscriptionCheck();
        let notifs = getTestNotifications();
        expect(notifs.length).toBe(1);
        expect(notifs[0].targetUser).toBe('testuser');
        expect(notifs[0].message).toContain('Offene IT Tickets');
        expect(notifs[0].message).toContain('IT-1');
        clearTestNotifications();

        // 2. Second check without any changes -> no notification
        await runSubscriptionCheck();
        expect(getTestNotifications().length).toBe(0);

        // 3. Ticket T1 changes state from offen.neu to offen.inArbeit (still matches filter)
        await Ticket.updateOne({ id: 'IT-1' }, { state: 'offen.inArbeit' });
        await runSubscriptionCheck();
        // NO new ticket arrived -> no notification!
        expect(getTestNotifications().length).toBe(0);

        // Check that snapshot was updated in DB
        const subAfterStateChange = await Subscription.findById(sub._id);
        expect(subAfterStateChange.lastMatchingTickets.length).toBe(1);
        expect(subAfterStateChange.lastMatchingTickets[0].state).toBe('offen.inArbeit');

        // 4. Ticket T1 is closed -> leaves the filter
        await Ticket.updateOne({ id: 'IT-1' }, { state: 'geschlossen.erledigt' });
        await runSubscriptionCheck();
        // Ticket removed -> NO notification!
        expect(getTestNotifications().length).toBe(0);

        // Check that snapshot is now empty
        const subAfterRemoval = await Subscription.findById(sub._id);
        expect(subAfterRemoval.lastMatchingTickets.length).toBe(0);

        // 5. Another new ticket T2 is created
        const t2 = await Ticket.create({
            id: 'IT-2',
            type: 'IT-Ticket',
            title: 'WLAN weg',
            state: 'offen.neu',
            creator: 'lehrer2'
        });

        await runSubscriptionCheck();
        notifs = getTestNotifications();
        expect(notifs.length).toBe(1);
        expect(notifs[0].message).toContain('IT-2');
        clearTestNotifications();

        // 6. Ticket T1 is reopened -> enters filter again -> it is newly added compared to current snapshot [IT-2]
        await Ticket.updateOne({ id: 'IT-1' }, { state: 'offen.neu' });
        await runSubscriptionCheck();
        notifs = getTestNotifications();
        expect(notifs.length).toBe(1);
        expect(notifs[0].message).toContain('IT-1');
        clearTestNotifications();
    });

    it('should NOT notify a user about confidential tickets they are not allowed to read (C-05)', async () => {
        // lehrer1 subscribes to all Krankmeldungen without assignmentType
        await Subscription.create({
            userId: 'lehrer1',
            name: 'Alle Krankmeldungen',
            filter: { type: ['Krankmeldung'] },
            lastMatchingTickets: []
        });

        // Another user (lehrer2) creates a Krankmeldung; lehrer1 is neither creator nor Schulleitung/Vertretungsplanung
        await Ticket.create({
            id: 'KRM-99',
            type: 'Krankmeldung',
            title: 'Sabine Keller (selbst)',
            state: 'offen.neu',
            creator: 'lehrer2'
        });

        await runSubscriptionCheck();
        const notifs = getTestNotifications();
        expect(notifs.filter(n => n.targetUser === 'lehrer1')).toHaveLength(0);
    });
});
