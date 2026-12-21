const axios = require('axios');
const xml2js = require('xml2js');
const { format, parseISO, addMinutes, isBefore, isAfter, isSameDay } = require('date-fns');
const fs = require('fs');
const path = require('path');

// Load config dynamically or from settings
const getCaldavSettings = (ownerEmail = null) => {
    const settingsPath = path.join(__dirname, '../../config/settings.json');
    if (fs.existsSync(settingsPath)) {
        const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
        if (settings.calendar && settings.calendar.server) {
            let serverUrl = settings.calendar.server;
            if (!serverUrl.endsWith('/')) serverUrl += '/';
            const username = settings.calendar.login;
            const password = settings.calendar.password;
            const roomUser = settings.calendar.roomUser || 'raeume@valckenburgschule.de';
            const userPart = ownerEmail || roomUser;
            return {
                // SOGo typically serves a user's calendars at /SOGo/dav/email@domain.com/Calendar/
                url: `${serverUrl}${encodeURIComponent(userPart).replace(/%40/g, '@')}/Calendar/`,
                username,
                password,
                roomUser
            };
        } else {
            console.warn("[CalDAV] Warning: 'calendar' object or 'server' key is missing in config/settings.json.");
        }
    } else {
        console.warn(`[CalDAV] Warning: Settings file not found at ${settingsPath}`);
    }
    return null;
};

// M32: Strip Axios config/request/response (which hold Basic-Auth credentials) before rethrowing
function stripHttpError(err) {
    const clean = new Error(err?.message || 'CalDAV request failed');
    if (err?.code) clean.code = err.code;
    if (err?.response?.status) clean.status = err.response.status;
    return clean;
}
const getClient = (ownerEmail = null) => {
    const config = getCaldavSettings(ownerEmail);
    if (!config) throw new Error("CalDAV settings not found in config.");

    const axiosConfig = {
        baseURL: config.url,
        auth: {
            username: config.username,
            password: config.password
        },
        timeout: 10000
    };

    return axios.create(axiosConfig);
};

/**
 * WebDAV response keys differ by server implementation (e.g., SOGo uses D: prefix while Nextcloud uses d:).
 * This safely retrieves the key regardless of case.
 */
function getXmlKey(obj, baseKey) {
    if (!obj) return undefined;
    const lowerKey = baseKey.toLowerCase();
    for (const key of Object.keys(obj)) {
        // match "D:propstat", "d:propstat", "propstat"
        if (key.toLowerCase() === lowerKey || key.toLowerCase() === `d:${lowerKey}`) {
            return obj[key];
        }
    }
    return undefined;
}

/**
 * Fetches all available calendars (rooms) from the CalDAV server.
 * Returns an array of objects: { name: "Raum 101", href: "/path/to/calendar/" }
 */
async function getCalendars(allowedRooms = null, ownerEmail = null) {
    const config = getCaldavSettings(ownerEmail);
    if (!config) return [];

    const client = getClient(ownerEmail);

    // WebDAV PROPFIND to list calendars
    const propfindXml = `
        <d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
          <d:prop>
             <d:displayname />
             <d:resourcetype />
          </d:prop>
        </d:propfind>
    `;

    try {
        const response = await client.request({
            method: 'PROPFIND',
            url: '/', // Assuming the base URL points to the user's principal/calendar home
            headers: {
                'Depth': '1',
                'Content-Type': 'application/xml; charset=utf-8',
                'User-Agent': 'Tix-Backend/1.0 (Node.js)'
            },
            data: propfindXml
        });

        const parser = new xml2js.Parser({ explicitArray: false, ignoreAttrs: true });
        const result = await parser.parseStringPromise(response.data);
        const calendars = [];

        const multistatus = getXmlKey(result, 'multistatus');
        if (!multistatus) return [];

        const responses = getXmlKey(multistatus, 'response') || [];
        const respArray = Array.isArray(responses) ? responses : [responses];

        for (const resp of respArray) {
            const propstat = getXmlKey(resp, 'propstat');
            // Deal with array of propstats
            const propStatsArray = Array.isArray(propstat) ? propstat : [propstat];

            for (const pStat of propStatsArray) {
                const prop = pStat ? getXmlKey(pStat, 'prop') : null;
                const resourcetype = prop ? getXmlKey(prop, 'resourcetype') : null;

                // Check if it's a calendar collection
                if (resourcetype && (resourcetype['c:calendar'] !== undefined || resourcetype['calendar'] !== undefined)) {
                    const href = getXmlKey(resp, 'href');
                    const rawName = getXmlKey(prop, 'displayname') || (href ? href.split('/').filter(Boolean).pop() : '');
                    const name = rawName.replace(/\s*\([^)]+<[^>]+>\)$/, '').trim();
                    // Some calendars are not rooms (like Personal Calendar)
                    if (!allowedRooms || allowedRooms.includes(name)) {
                        calendars.push({ name, href });
                    }
                }
            }
        }

        return calendars;
    } catch (err) {
        console.error("[CalDAV] Error fetching calendars:", err.message);
        throw new Error(`Kalender-Server nicht erreichbar (${err.message})`);
    }
}

const BERLIN_FMT = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Europe/Berlin',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
});

const escapeIcsText = (str) => String(str ?? '')
    .replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r\n|\r|\n/g, '\\n');

const sanitizeIcsQuotedParam = (str) => String(str ?? '').replace(/["\r\n\0]/g, ' ').replace(/\s+/g, ' ').trim();
const sanitizeIcsToken = (str) => String(str ?? '').replace(/[\r\n\0;:"\s]/g, '');

const addDaysToCompactDate = (yyyymmdd, days) =>
    new Date(Date.UTC(+yyyymmdd.slice(0, 4), +yyyymmdd.slice(4, 6) - 1, +yyyymmdd.slice(6, 8) + days))
        .toISOString().slice(0, 10).replace(/-/g, '');

function addIcsDuration(rawStart, durationStr) {
    const m = rawStart && durationStr && String(durationStr).trim().match(/^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i);
    if (!m) return null;
    const sign = m[1] === '-' ? -1 : 1;
    const days = (+m[3] || 0) + (+m[2] || 0) * 7;
    const h = +m[4] || 0, mi = +m[5] || 0, s = +m[6] || 0;
    if (rawStart.length === 8 && !h && !mi && !s) return addDaysToCompactDate(rawStart, sign * Math.max(days, 1));
    const baseMs = Date.UTC(+rawStart.slice(0, 4), +rawStart.slice(4, 6) - 1, +rawStart.slice(6, 8), +rawStart.slice(9, 11) || 0, +rawStart.slice(11, 13) || 0, +rawStart.slice(13, 15) || 0);
    return new Date(baseMs + sign * (((days * 24 + h) * 60 + mi) * 60 + s) * 1000)
        .toISOString().replace(/[-:]/g, '').slice(0, 15) + (rawStart.endsWith('Z') ? 'Z' : '');
}

/**
 * Parses raw iCalendar (.ics) string data to extract VEVENT blocks (unfolding, DURATION, and default DTEND).
 */
function parseIcs(icsData) {
    const lines = String(icsData || '').replace(/\r?\n[ \t]/g, '').split(/\r?\n/);
    const events = [];
    let current = null;

    for (const line of lines) {
        if (line.startsWith('BEGIN:VEVENT')) {
            current = {};
        } else if (line.startsWith('END:VEVENT')) {
            if (current) {
                if (current.start && !current.end) {
                    current.end = addIcsDuration(current.start, current.duration)
                        || (current.start.length === 8 ? addDaysToCompactDate(current.start, 1) : current.start);
                }
                events.push(current);
            }
            current = null;
        } else if (current) {
            const idx = line.indexOf(':');
            if (idx === -1) continue;
            const name = line.slice(0, idx).split(';')[0].toUpperCase();
            const val = line.slice(idx + 1).trim();
            if (name === 'UID') current.uid = val;
            else if (name === 'DTSTART') current.start = val;
            else if (name === 'DTEND') current.end = val;
            else if (name === 'DURATION') current.duration = val;
            else if (name === 'DESCRIPTION') current.description = val;
        }
    }
    return events;
}

function parseBerlinLocal(icsString, isEnd = false) {
    if (icsString.length === 8) {
        const adj = isEnd ? addDaysToCompactDate(icsString, -1) : icsString;
        return { dateStr: `${adj.slice(0, 4)}-${adj.slice(4, 6)}-${adj.slice(6, 8)}`, timeStr: isEnd ? '2359' : '0000' };
    }
    if (icsString.endsWith('Z')) {
        const d = new Date(`${icsString.slice(0, 4)}-${icsString.slice(4, 6)}-${icsString.slice(6, 8)}T${icsString.slice(9, 11)}:${icsString.slice(11, 13)}:${icsString.slice(13, 15)}Z`);
        const formatted = BERLIN_FMT.format(d); // "YYYY-MM-DD HH:mm"
        return { dateStr: formatted.slice(0, 10), timeStr: formatted.slice(11, 13) + formatted.slice(14, 16) };
    }
    return {
        dateStr: `${icsString.slice(0, 4)}-${icsString.slice(4, 6)}-${icsString.slice(6, 8)}`,
        timeStr: icsString.slice(9, 13)
    };
}

/**
 * Fetch availability for a single calendar on a given date.
 * Returns array of { start (HHMM integer), end (HHMM integer), status: 'occupied' }
 */
async function fetchCalendarEvents(calendarHref, targetDateStr, ownerEmail = null) {
    console.log(`[CalDAV] Fetching events for: ${calendarHref}...`);
    const client = getClient(ownerEmail);
    const targetDate = parseISO(targetDateStr);

    // Create a safe padded time range in UTC that overlaps the requested Berlin day entirely
    const searchStart = new Date(targetDate);
    searchStart.setDate(searchStart.getDate() - 1);
    const startOfDay = searchStart.toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z';

    const searchEnd = new Date(targetDate);
    searchEnd.setDate(searchEnd.getDate() + 2);
    const endOfDay = searchEnd.toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z';

    const reportXml = `
        <c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
            <d:prop>
                <d:getetag />
                <c:calendar-data>
                    <c:expand start="${startOfDay}" end="${endOfDay}"/>
                </c:calendar-data>
            </d:prop>
            <c:filter>
                <c:comp-filter name="VCALENDAR">
                    <c:comp-filter name="VEVENT">
                        <c:time-range start="${startOfDay}" end="${endOfDay}"/>
                    </c:comp-filter>
                </c:comp-filter>
            </c:filter>
        </c:calendar-query>
    `;

    try {
        const absoluteUrl = new URL(calendarHref, client.defaults.baseURL).href;
        const response = await client.request({
            method: 'REPORT',
            url: absoluteUrl,
            headers: {
                'Depth': '1',
                'Content-Type': 'application/xml; charset=utf-8',
                'User-Agent': 'Tix-Backend/1.0 (Node.js)'
            },
            data: reportXml
        });

        const parser = new xml2js.Parser({ explicitArray: false, ignoreAttrs: true });
        const result = await parser.parseStringPromise(response.data);
        const events = [];

        const multistatus = getXmlKey(result, 'multistatus');
        if (!multistatus) return [];

        const responses = getXmlKey(multistatus, 'response') || [];
        const respArray = Array.isArray(responses) ? responses : [responses];

        for (const resp of respArray) {
            const propstat = getXmlKey(resp, 'propstat');
            if (!propstat) continue;

            // Handle both array and object propstats
            const pStats = Array.isArray(propstat) ? propstat : [propstat];

            for (const p of pStats) {
                const prop = getXmlKey(p, 'prop');
                if (!prop) continue;

                let data = null;
                for (const k of Object.keys(prop)) {
                    if (k.toLowerCase().endsWith('calendar-data')) {
                        data = prop[k];
                        break;
                    }
                }

                if (data) {
                    const parsed = parseIcs(data);

                    parsed.forEach(evt => {
                        // evt.start format is usually YYYYMMDDTHHMMSS or YYYYMMDDTHHMMSSZ
                        const rawStart = evt.start;
                        const rawEnd = evt.end;

                        if (rawStart && rawEnd) {
                            const parsedStart = parseBerlinLocal(rawStart, false);
                            const parsedEnd = parseBerlinLocal(rawEnd, true);
                            const effectiveStart = parsedStart.dateStr < targetDateStr ? '0000' : parsedStart.timeStr;
                            const effectiveEnd = parsedEnd.dateStr > targetDateStr ? '2359' : parsedEnd.timeStr;

                            // Multi-day/single-day overlap, excluding DATE-TIME events ending right at 00:00 of targetDateStr
                            const endedPrevMidnight = parsedStart.dateStr < targetDateStr && parsedEnd.dateStr === targetDateStr && effectiveEnd === '0000' && rawEnd.length > 8;
                            if (parsedStart.dateStr <= targetDateStr && parsedEnd.dateStr >= targetDateStr && !endedPrevMidnight) {
                                events.push({
                                    start: effectiveStart.padStart(4, '0'),
                                    end: effectiveEnd.padStart(4, '0'),
                                    status: 'occupied',
                                    ticketId: evt.uid && evt.uid.startsWith('TIX-') ? evt.uid.substring(4) : null
                                });
                            }
                        }
                    });
                }
            }
        }
        return events;
    } catch (err) {
        console.error(`[CalDAV] Error fetching events for ${calendarHref}:`, err.message);
        throw new Error(`Fehler beim Abrufen der Termine (${err.message})`);
    }
}

function findMatchingCalendar(calendars, calendarName) {
    if (!calendarName) return null;
    const exact = calendars.find(c => c.name === calendarName);
    if (exact) return exact;
    if (calendarName === 'personal') {
        return calendars.find(c => {
            const nameLower = (c.name || '').toLowerCase();
            return nameLower.includes('personal') ||
                nameLower.includes('persönlich') ||
                (c.href && c.href.toLowerCase().includes('/personal/'));
        }) || null;
    }
    return null;
}

/**
 * Fetches availability for all calendars on a specific date.
 * Returns: { "Raum 101": [{ start: '0900', end: '1000', status: 'occupied' }, ...], ... }
 */
async function getAllAvailability(dateStr, allowedRooms = null, ownerEmail = null, requestingUser = null) {
    const calSettings = getCaldavSettings();
    const targetOwner = ownerEmail || (calSettings ? calSettings.roomUser : 'raeume@valckenburgschule.de');

    const calendars = await getCalendars(allowedRooms, targetOwner);
    const availability = {};

    // Fetch sequentially to avoid triggering concurrent connection limits on SOGo/Nginx
    for (const cal of calendars) {
        const events = await fetchCalendarEvents(cal.href, dateStr, targetOwner);
        availability[cal.name] = events;
    }

    // Merge active MongoDB tickets for that date (read from existing tickets as requested)
    try {
        const Ticket = require('./models/ticket');
        const dbTickets = await Ticket.find({
            date: dateStr,
            'termin.room': { $exists: true, $ne: null },
            state: { $nin: ['geschlossen.storniert', 'offen.storniert', 'geschlossen.abgelehnt'] }
        }).lean();

        for (const t of dbTickets) {
            if (t.termin && t.termin.room && t.termin.start && t.termin.end) {
                const roomName = t.termin.room;
                if (!availability[roomName]) {
                    if (!allowedRooms || allowedRooms.includes(roomName)) {
                        availability[roomName] = [];
                    }
                }
                if (availability[roomName]) {
                    const cleanStart = t.termin.start.toString().replace(':', '').padStart(4, '0');
                    const cleanEnd = t.termin.end.toString().replace(':', '').padStart(4, '0');
                    const cleanTicketId = (t.id || t._id).toString();

                    const alreadyPresent = availability[roomName].some(e =>
                        (e.ticketId && (e.ticketId === cleanTicketId || e.ticketId === `TIX-${cleanTicketId}`)) ||
                        (e.start === cleanStart && e.end === cleanEnd)
                    );

                    if (!alreadyPresent) {
                        const { canReadTicket } = require('./workflow');
                        const canSeeDetails = !requestingUser || canReadTicket(t, requestingUser);
                        availability[roomName].push(canSeeDetails ? {
                            start: cleanStart,
                            end: cleanEnd,
                            status: 'occupied',
                            ticketId: cleanTicketId,
                            summary: t.title || 'Reservierung'
                        } : {
                            start: cleanStart,
                            end: cleanEnd,
                            status: 'occupied'
                        });
                    }
                }
            }
        }
    } catch (dbErr) {
        // If DB model is not available (e.g. in test without DB), ignore
    }

    return availability;
}

/**
 * Adds a new event to the specified calendar.
 * @param {string} calendarName - The name of the calendar (e.g., "Raum 101")
 * @param {string} ticketId - The ID of the ticket, used as UID for easy deletion.
 * @param {string} dateStr - The date in YYYY-MM-DD.
 * @param {string} startHHMM - Start time in HH:MM or HHMM.
 * @param {string} endHHMM - End time in HH:MM or HHMM.
 * @param {string} description - The title/description of the event.
 * @param {Array} attendees - Attendees to invite to the event.
 * @param {string} ownerEmail - Owner's calendar email path (defaults to service account).
 */
async function addEvent(calendarName, ticketId, dateStr, startHHMM, endHHMM, description, attendees = [], ownerEmail = null) {
    // M1: Strictly validate date and time formats before building ICS properties
    if (typeof dateStr !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
        throw new Error(`Ungültiges Datumsformat für Kalendereintrag: ${dateStr}`);
    }
    const cleanStart = String(startHHMM ?? '').trim().replace(':', '').padStart(4, '0');
    const cleanEnd = String(endHHMM ?? '').trim().replace(':', '').padStart(4, '0');
    if (!/^([01]\d|2[0-3])[0-5]\d$/.test(cleanStart) || !/^([01]\d|2[0-3])[0-5]\d$/.test(cleanEnd)) {
        throw new Error(`Ungültiges Zeitformat für Kalendereintrag: ${startHHMM} - ${endHHMM}`);
    }

    const calendars = await getCalendars(null, ownerEmail);
    const calendar = findMatchingCalendar(calendars, calendarName);
    if (!calendar) throw new Error(`Calendar '${calendarName}' not found among: ${calendars.map(c => c.name).join(', ')}`);

    const client = getClient(ownerEmail);
    const compactDate = dateStr.replace(/-/g, '');
    const dtStamp = new Date().toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z';
    const safeTicketId = sanitizeIcsToken(ticketId);
    const uid = `TIX-${safeTicketId}`;
    const safeOrganizer = ownerEmail ? sanitizeIcsToken(ownerEmail) : '';

    const attendeeLines = (Array.isArray(attendees) ? attendees : []).map(att => {
        const safeEmail = att?.email ? sanitizeIcsToken(att.email) : '';
        if (!safeEmail) return null;
        const safeCn = att.cn ? sanitizeIcsQuotedParam(att.cn) : '';
        return `ATTENDEE;CUTYPE=INDIVIDUAL;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE${safeCn ? `;CN="${safeCn}"` : ''}:mailto:${safeEmail}`;
    });

    const icsContent = [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'PRODID:-//Tix Ticket System//DE',
        'BEGIN:VEVENT',
        `UID:${uid}`,
        `DTSTAMP:${dtStamp}`,
        `DTSTART;TZID=Europe/Berlin:${compactDate}T${cleanStart}00`,
        `DTEND;TZID=Europe/Berlin:${compactDate}T${cleanEnd}00`,
        `SUMMARY:${escapeIcsText(description)}`,
        `DESCRIPTION:${escapeIcsText(`Tix Reservierung (Ticket ID: ${safeTicketId})`)}`,
        safeOrganizer ? `ORGANIZER:mailto:${safeOrganizer}` : null,
        ...attendeeLines,
        'END:VEVENT',
        'END:VCALENDAR'
    ].filter(Boolean).join('\r\n') + '\r\n';

    const eventUrl = `${calendar.href}${encodeURIComponent(uid)}.ics`;
    const absoluteEventUrl = new URL(eventUrl, client.defaults.baseURL).href;

    try {
        await client.request({
            method: 'PUT',
            url: absoluteEventUrl,
            headers: {
                'Content-Type': 'text/calendar; charset=utf-8'
            },
            data: icsContent
        });
        console.log(`[CalDAV] Successfully added event ${uid} to ${calendarName}`);
        return true;
    } catch (err) {
        console.error(`[CalDAV] Error adding event to ${calendarName}:`, err.message);
        throw stripHttpError(err);
    }
}

/**
 * Deletes an event associated with a ticket.
 */
async function deleteEvent(calendarName, ticketId, ownerEmail = null) {
    const calendars = await getCalendars(null, ownerEmail);
    const calendar = findMatchingCalendar(calendars, calendarName);
    if (!calendar) throw new Error(`Calendar '${calendarName}' not found among: ${calendars.map(c => c.name).join(', ')}`);

    const client = getClient(ownerEmail);
    const uid = `TIX-${sanitizeIcsToken(ticketId)}`;
    const eventUrl = `${calendar.href}${encodeURIComponent(uid)}.ics`;
    const absoluteEventUrl = new URL(eventUrl, client.defaults.baseURL).href;

    try {
        await client.request({
            method: 'DELETE',
            url: absoluteEventUrl
        });
        console.log(`[CalDAV] Successfully deleted event ${uid} from ${calendarName}`);
        return true;
    } catch (err) {
        // If it's a 404, it might already be deleted or never created. Ignore.
        if (err.response && err.response.status === 404) {
            console.log(`[CalDAV] Event ${uid} not found. Assuming already deleted.`);
            return true;
        }
        console.error(`[CalDAV] Error deleting event from ${calendarName}:`, err.message);
        throw stripHttpError(err);
    }
}

/**
 * Deletes an event associated with a ticket, without knowing the calendar in advance.
 * It queries all possible calendars for the system and attempts to delete it.
 */
async function deleteEventByTicketId(ticketId) {
    const calendars = await getCalendars();
    const client = getClient();
    const uid = `TIX-${sanitizeIcsToken(ticketId)}`;

    let deletedCount = 0;

    for (const calendar of calendars) {
        const eventUrl = `${calendar.href}${encodeURIComponent(uid)}.ics`;
        const absoluteEventUrl = new URL(eventUrl, client.defaults.baseURL).href;

        try {
            await client.request({
                method: 'DELETE',
                url: absoluteEventUrl
            });
            console.log(`[CalDAV] Successfully deleted event ${uid} from ${calendar.name}`);
            deletedCount++;
        } catch (err) {
            // Ignore 404, we expect this for all calendars except the one that holds the event
            if (err.response && err.response.status === 404) {
                continue;
            }
            console.error(`[CalDAV] Error deleting event from ${calendar.name}:`, err.message);
        }
    }

    if (deletedCount === 0) {
        console.log(`[CalDAV] Event ${uid} not found in any calendar. Assuming already deleted.`);
    }

    return true;
}

/**
 * Unfolds folded iCalendar lines.
 */
function unfoldIcs(icsData) {
    const lines = icsData.split(/\r?\n/);
    const unfolded = [];
    for (const line of lines) {
        if (line.startsWith(' ') || line.startsWith('\t')) {
            if (unfolded.length > 0) {
                unfolded[unfolded.length - 1] += line.substring(1);
            }
        } else {
            unfolded.push(line);
        }
    }
    return unfolded;
}

/**
 * Fetches the raw ICS file from a user's calendar.
 */
async function getEvent(calendarName, ticketId, ownerEmail = null) {
    const calendars = await getCalendars(null, ownerEmail);
    const calendar = findMatchingCalendar(calendars, calendarName);
    if (!calendar) throw new Error(`Calendar '${calendarName}' not found among: ${calendars.map(c => c.name).join(', ')}`);

    const client = getClient(ownerEmail);
    const uid = `TIX-${sanitizeIcsToken(ticketId)}`;
    const eventUrl = `${calendar.href}${encodeURIComponent(uid)}.ics`;
    const absoluteEventUrl = new URL(eventUrl, client.defaults.baseURL).href;

    try {
        const response = await client.request({
            method: 'GET',
            url: absoluteEventUrl,
            headers: {
                'Accept': 'text/calendar'
            }
        });
        return response.data;
    } catch (err) {
        if (err.response && err.response.status === 404) {
            console.log(`[CalDAV] Event ${uid} not found in ${calendarName}`);
            return null;
        }
        console.error(`[CalDAV] Error fetching event from ${calendarName}:`, err.message);
        throw stripHttpError(err);
    }
}

/**
 * Queries attendees and their PARTSTAT from an event.
 */
async function getEventAttendees(calendarName, ticketId, ownerEmail = null) {
    const icsContent = await getEvent(calendarName, ticketId, ownerEmail);
    if (!icsContent) return [];

    const unfolded = unfoldIcs(icsContent);
    const events = [];
    let currentEvent = null;

    for (const line of unfolded) {
        if (line.startsWith('BEGIN:VEVENT')) {
            currentEvent = {};
        } else if (line.startsWith('END:VEVENT')) {
            if (currentEvent) events.push(currentEvent);
            currentEvent = null;
        } else if (currentEvent) {
            if (line.startsWith('UID:')) {
                currentEvent.uid = line.substring(4);
            } else if (line.startsWith('ATTENDEE;')) {
                if (!currentEvent.attendees) currentEvent.attendees = [];
                const parts = line.split(':');
                const propsPart = parts[0];
                const mailtoPart = parts.slice(1).join(':');
                let email = mailtoPart.toLowerCase().startsWith('mailto:') ? mailtoPart.substring(7) : mailtoPart;
                const attendee = { email };
                const props = propsPart.split(';');
                for (const prop of props) {
                    if (prop.startsWith('CN=')) attendee.cn = prop.substring(3);
                    if (prop.startsWith('PARTSTAT=')) attendee.partstat = prop.substring(9);
                }
                currentEvent.attendees.push(attendee);
            }
        }
    }

    if (events.length > 0) {
        return events[0].attendees || [];
    }
    return [];
}

/**
 * Checks if a room is available for the given time slot.
 * Returns true if available.
 * Returns false if already occupied by an event or ticket.
 * Throws an Error if the CalDAV server is unreachable or fails.
 */
async function checkRoomAvailability(roomName, dateStr, startHHMM, endHHMM, excludeTicketId = null) {
    if (!roomName || !dateStr || !startHHMM || !endHHMM) return true;

    const cleanStart = startHHMM.toString().replace(':', '').padStart(4, '0');
    const cleanEnd = endHHMM.toString().replace(':', '').padStart(4, '0');

    // 1. Check CalDAV availability
    const calSettings = getCaldavSettings();
    const targetOwner = calSettings ? calSettings.roomUser : 'raeume@valckenburgschule.de';

    const calendars = await getCalendars(null, targetOwner);
    const calendar = calendars.find(c => c.name === roomName);
    if (!calendar) {
        throw new Error(`Kalender für Raum '${roomName}' nicht gefunden.`);
    }

    const events = await fetchCalendarEvents(calendar.href, dateStr, targetOwner);

    for (const evt of events) {
        if (excludeTicketId) {
            const cleanExclude = excludeTicketId.toString().replace(/^TIX-/, '');
            if (evt.ticketId && evt.ticketId === cleanExclude) {
                continue;
            }
        }

        const evtStart = evt.start.padStart(4, '0');
        const evtEnd = evt.end.padStart(4, '0');

        // Overlap check: start < evtEnd && end > evtStart
        if (cleanStart < evtEnd && cleanEnd > evtStart) {
            console.log(`[checkRoomAvailability] Collision in CalDAV for ${roomName} on ${dateStr}: requested ${cleanStart}-${cleanEnd}, occupied ${evtStart}-${evtEnd}`);
            return false;
        }
    }

    // 2. Check MongoDB for pending/active tickets for the same room (Race condition protection)
    try {
        const Ticket = require('./models/ticket');
        const query = {
            date: dateStr,
            'termin.room': roomName,
            state: { $nin: ['geschlossen.storniert', 'offen.storniert', 'geschlossen.abgelehnt'] }
        };
        if (excludeTicketId) {
            const mongoose = require('mongoose');
            query.id = { $ne: excludeTicketId };
            if (mongoose.isValidObjectId(excludeTicketId)) {
                query._id = { $ne: excludeTicketId };
            }
        }
        const overlappingTickets = await Ticket.find(query);
        for (const t of overlappingTickets) {
            if (t.termin && t.termin.start && t.termin.end) {
                const tStart = t.termin.start.toString().replace(':', '').padStart(4, '0');
                const tEnd = t.termin.end.toString().replace(':', '').padStart(4, '0');
                if (cleanStart < tEnd && cleanEnd > tStart) {
                    console.log(`[checkRoomAvailability] Collision in MongoDB for ${roomName} on ${dateStr} with ticket ${t.id || t._id}`);
                    return false;
                }
            }
        }
    } catch (dbErr) {
        // If Ticket model is not ready or in test without db, ignore
    }

    return true;
}

module.exports = {
    getCalendars,
    getAllAvailability,
    fetchCalendarEvents,
    addEvent,
    deleteEvent,
    deleteEventByTicketId,
    getEventAttendees,
    checkRoomAvailability,
    parseIcs,
    escapeIcsText,
    sanitizeIcsQuotedParam
};
