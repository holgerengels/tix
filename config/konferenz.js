const Ticket = require('./models/ticket');
const { parseISO, isBefore } = require('date-fns');
const User = require('./models/user');
const { addEvent, deleteEvent, getEventAttendees } = require('./caldav');

/**
 * Helper to resolve attendees and creator's email address using MongoDB User model.
 */
async function getAttendeesAndCreatorEmail(ticket) {
    const calendarMode = ticket.get('calendarMode') || 'invite';
    const attendees = [];

    // Only build attendees if calendarMode is 'invite'
    if (calendarMode === 'invite') {
        const participants = ticket.get('participants') || [];
        for (const p of participants) {
            if (p.email) {
                // Direct email (internal or external)
                const cn = p.name || p.email;
                attendees.push({ email: p.email, cn });
            } else if (p.name) {
                // Fallback: look up user in MongoDB
                const userDoc = await User.findOne({ username: p.name.toLowerCase() });
                if (userDoc && userDoc.employeeId) {
                    attendees.push({
                        email: `${userDoc.employeeId}@valckenburgschule.de`,
                        cn: userDoc.displayName || p.name
                    });
                }
                // No email found → attendance-only participant, skip CalDAV
            }
        }
    }

    let creatorEmail = '';
    if (ticket.creator) {
        const creatorDoc = await User.findOne({ username: ticket.creator.toLowerCase() });
        const creatorAccount = (creatorDoc && creatorDoc.employeeId) ? creatorDoc.employeeId : ticket.creator.toLowerCase();
        creatorEmail = `${creatorAccount}@valckenburgschule.de`;
    }

    return { attendees, creatorEmail };
}

/**
 * Bot: eintragen
 * Triggered when a new Konferenz ticket is created (state: offen.neu).
 * Creates calendar event on creator's personal calendar unless calendarMode is 'none'.
 */
async function eintragen(ticket) {
    if (ticket.state !== 'offen.neu') return;

    const calendarMode = ticket.get('calendarMode') || 'invite';
    const date = ticket.get('date');
    const timeStart = ticket.get('timeStart');
    const timeEnd = ticket.get('timeEnd');

    // Create event on creator's personal calendar unless calendarMode is 'none'
    if (calendarMode !== 'none') {
        try {
            const { attendees, creatorEmail } = await getAttendeesAndCreatorEmail(ticket);
            if (creatorEmail) {
                await addEvent(
                    'personal',
                    ticket.id,
                    date,
                    timeStart,
                    timeEnd,
                    ticket.title || 'Konferenz',
                    attendees,
                    creatorEmail
                );
                console.log(`[Konferenz] Event for ${ticket.id} (mode: ${calendarMode}) added to creator's personal calendar (${creatorEmail}).`);
            } else {
                console.warn(`[Konferenz] No creator found for ticket ${ticket.id}, calendar event skipped.`);
            }
        } catch (err) {
            console.warn(`[Konferenz] Failed to create calendar event for creator (possibly missing SOGo superuser permissions for the service account):`, err.message);
        }
    } else {
        console.log(`[Konferenz] Calendar event skipped for ${ticket.id} (calendarMode is 'none').`);
    }

    ticket.state = 'offen.eingetragen';
    console.log(`[Konferenz] Ticket ${ticket.id} eingetragen.`);
}

/**
 * Bot: stornieren
 * Triggered when a Konferenz is cancelled (state: offen.storniert).
 * Cascading: finds and cancels all open sub-tickets.
 */
async function stornieren(ticket) {
    if (ticket.state !== 'offen.storniert') return;

    // Delete event from creator's personal calendar if one might have been created
    const calendarMode = ticket.get('calendarMode') || 'invite';
    if (calendarMode !== 'none') {
        try {
            const { creatorEmail } = await getAttendeesAndCreatorEmail(ticket);
            if (creatorEmail) {
                await deleteEvent('personal', ticket.id, creatorEmail);
                console.log(`[Konferenz] Event for ${ticket.id} deleted from creator's personal calendar.`);
            }
        } catch (err) {
            console.warn(`[Konferenz] Failed to delete calendar event for creator (possibly missing SOGo superuser permissions):`, err.message);
        }
    }

    // M20: Transition parent first before cascading to sub-tickets
    ticket.state = 'geschlossen.storniert';

    // M11: Trigger each open sub-ticket's own 'stornieren' workflow action generically
    const { cascadeAction: fallbackCascade } = require('./bots');
    const runCascade = typeof cascadeAction === 'function' ? cascadeAction : fallbackCascade;
    await runCascade(ticket, 'stornieren');

    console.log(`[Konferenz] Ticket ${ticket.id} storniert.`);
}

/**
 * Bot: syncDate
 * Triggered insync whenever the conference ticket is saved in offen.eingetragen.
 * Propagates date, room, catering, and attendee changes to all open sub-tickets and CalDAV.
 */
async function syncDate(ticket) {
    if (!['offen.eingetragen', 'offen.durchgeführt', 'offen.protokolliert'].includes(ticket.state)) return;

    const calendarMode = ticket.get('calendarMode') || 'invite';
    const date = ticket.get('date');
    if (!date) return;

    const timeStart = ticket.get('timeStart');
    const timeEnd = ticket.get('timeEnd');

    // Update event on creator's personal calendar unless calendarMode is 'none'
    if (calendarMode !== 'none') {
        try {
            const { attendees, creatorEmail } = await getAttendeesAndCreatorEmail(ticket);
            if (creatorEmail && timeStart && timeEnd) {
                await addEvent(
                    'personal',
                    ticket.id,
                    date,
                    timeStart,
                    timeEnd,
                    ticket.title || 'Konferenz',
                    attendees,
                    creatorEmail
                );
                console.log(`[Konferenz] Calendar event for ${ticket.id} rescheduled on creator's calendar.`);
            }
        } catch (err) {
            console.warn(`[Konferenz] Failed to reschedule calendar event for creator (possibly missing SOGo superuser permissions):`, err.message);
        }
    }

    // Sync date, time, and participant count to all open sub-tickets (M13 & M20)
    const subQuery = {
        parentTicket: ticket.id,
        state: { $regex: /^offen\./ }
    };
    if (ticket._id) subQuery._id = { $ne: ticket._id };
    const subTickets = await Ticket.find(subQuery);

    const { runBotsForTicket } = require('./bots');
    const workflowEngine = require('./workflow');
    const { computeSummary } = require('./validation');

    for (const sub of subTickets) {
        let changed = false;

        // Date sync
        if (sub.get('date') !== date) {
            sub.set('date', date);
            sub.markModified('date');
            changed = true;
        }

        // Raumreservierung specific sync (date + timeStart/timeEnd -> termin.start/end)
        if (sub.type === 'Raumreservierung') {
            const curTermin = sub.get('termin');
            if (curTermin && curTermin.room && timeStart && timeEnd) {
                if (curTermin.start !== timeStart || curTermin.end !== timeEnd) {
                    sub.set('termin', { ...curTermin, start: timeStart, end: timeEnd });
                    sub.markModified('termin');
                    changed = true;
                }
            }
            if (changed && sub.state === 'offen.eingetragen') {
                sub.state = 'offen.verschoben';
            }
        }

        // Bewirtungsauftrag specific sync (times & participant count)
        if (sub.type === 'Bewirtungsauftrag') {
            if (timeStart && (sub.get('breakfast') === true || sub.get('breakfastTime')) && sub.get('breakfastTime') !== timeStart) {
                sub.set('breakfastTime', timeStart);
                sub.markModified('breakfastTime');
                changed = true;
            }
            if (timeEnd && (sub.get('breakfast') === true || sub.get('afternoon') === true || sub.get('endTime')) && sub.get('endTime') !== timeEnd) {
                sub.set('endTime', timeEnd);
                sub.markModified('endTime');
                changed = true;
            }
            const participants = ticket.get('participants');
            if (Array.isArray(participants) && participants.length > 0 && sub.get('numberOfPersons') !== participants.length) {
                sub.set('numberOfPersons', participants.length);
                sub.markModified('numberOfPersons');
                changed = true;
            }
        }

        if (changed) {
            const subWf = workflowEngine.getWorkflowForType(sub.type);
            const newSummary = computeSummary(sub, subWf);
            if (newSummary !== undefined) sub.summary = newSummary;
            await sub.save();
            await runBotsForTicket(sub);
            console.log(`[Konferenz] Subticket ${sub.id} (${sub.type}) synchronisiert.`);
        }
    }
}

async function checkResponses(ticket) {
    if (ticket.state !== 'offen.eingetragen') return;
    const calendarMode = ticket.get('calendarMode') || 'invite';
    if (calendarMode !== 'invite') return;

    try {
        const { creatorEmail } = await getAttendeesAndCreatorEmail(ticket);
        if (!creatorEmail) return;

        const attendees = await getEventAttendees('personal', ticket.id, creatorEmail);
        if (!attendees || attendees.length === 0) {
            console.log(`[Konferenz] No attendees found in calendar event for ${ticket.id}`);
            return;
        }

        let updated = false;
        const participants = ticket.get('participants') || [];

        for (const attendee of attendees) {
            const username = attendee.email.split('@')[0].toLowerCase();
            const partstat = attendee.partstat ? attendee.partstat.toUpperCase() : 'NEEDS-ACTION';

            // Find participant using either name or resolving employeeId back to username
            let participant = participants.find(p => p.name && p.name.toLowerCase() === username);
            if (!participant) {
                // If username didn't match directly, the email might be employeeId. Find user by employeeId.
                const userDoc = await User.findOne({ employeeId: username });
                if (userDoc) {
                    participant = participants.find(p => p.name && p.name.toLowerCase() === userDoc.username);
                }
            }

            if (participant) {
                let targetStatus = null;
                if (partstat === 'ACCEPTED') {
                    targetStatus = 'anwesend';
                } else if (partstat === 'DECLINED') {
                    targetStatus = 'entschuldigt';
                }

                if (targetStatus && participant.status !== targetStatus) {
                    participant.status = targetStatus;
                    updated = true;
                    console.log(`[Konferenz] Participant ${participant.name} status updated to ${targetStatus} via CalDAV.`);
                }
            }
        }

        if (updated) {
            ticket.set('participants', participants);
            ticket.markModified('participants');
        }
    } catch (err) {
        console.warn(`[Konferenz] Failed to check attendee responses for ${ticket.id} (possibly missing SOGo superuser permissions):`, err.message);
    }
}

module.exports = {
    eintragen,
    stornieren,
    syncDate,
    checkResponses
};
