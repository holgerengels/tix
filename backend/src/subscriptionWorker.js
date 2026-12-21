const Subscription = require('./models/subscription');
const Ticket = require('./models/ticket');
const User = require('./models/user');
const { sendMail, nextcloud, getTestNotifications, sendPush, sendTest } = require('./publisher');
const { getUserSettings, getUsers } = require('./auth');
const workflowEngine = require('./workflow');
const mongoose = require('mongoose');

const escapeRegex = (str) => String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Helper to translate frontend-style filter objects into MongoDB queries
// Analogous to how ListView prepares queries or how routes.js handles it.
function buildQueryFromFilter(filter) {
    let query = {};
    if (!filter || typeof filter !== 'object' || Array.isArray(filter)) return query;

    // Type filter (strictly strings only, prevents NoSQL operator injection)
    if (filter.type) {
        const types = Array.isArray(filter.type)
            ? filter.type.filter(t => typeof t === 'string' && t.length > 0)
            : (typeof filter.type === 'string' && filter.type.length > 0 ? [filter.type] : []);
        if (types.length === 1) {
            query.type = types[0];
        } else if (types.length > 1) {
            query.type = { $in: types };
        }
    }

    // State filter (handles regexes / startsWith from frontend "offen", "geschlossen")
    if (Array.isArray(filter.states) && filter.states.length > 0) {
        let stateConditions = [];
        filter.states.forEach(stateGroup => {
            if (typeof stateGroup !== 'string' || !stateGroup) return;
            if (stateGroup === 'offen' || stateGroup === 'geschlossen') {
                stateConditions.push({ state: { $regex: `^${stateGroup}` } });
            } else {
                stateConditions.push({ state: stateGroup });
            }
        });
        if (stateConditions.length > 0) {
            query.$or = query.$or ? [...query.$or, ...stateConditions] : stateConditions;
        }
    }

    // Additional fields like badges
    if (Array.isArray(filter.badges) && filter.badges.length > 0) {
        const badges = filter.badges.filter(b => typeof b === 'string' && b.length > 0);
        if (badges.length > 0) {
            query.badges = { $in: badges };
        }
    }

    if (typeof filter.creator === 'string' && filter.creator.length > 0) {
        query.creator = { $regex: escapeRegex(filter.creator), $options: 'i' };
    }

    if (typeof filter.assignee === 'string' && filter.assignee.length > 0) {
        query.assignee = filter.assignee.toLowerCase();
    }

    return query;
}

// Ensure the arrays of {id, state} match exactly in contents 
// (order independent comparison)
function isDiff(oldList, newList) {
    if (oldList.length !== newList.length) return true;

    // If lengths are same, check if every item in new is in old with same state
    const oldMap = new Map(oldList.map(item => [item.id, item.state]));

    for (const newItem of newList) {
        if (!oldMap.has(newItem.id) || oldMap.get(newItem.id) !== newItem.state) {
            return true;
        }
    }
    return false;
}

async function runSubscriptionCheck() {
    console.log('[SubscriptionWorker] Starting periodic check...');
    try {
        const subscriptions = await Subscription.find({});
        const users = await getUsers();
        const allWorkflows = workflowEngine.getWorkflows();
        const usersWithSubstitutes = await User.find(
            { substitutedBy: { $exists: true, $ne: [] } },
            { groups: 1, substitutedBy: 1 }
        ).lean();

        for (const sub of subscriptions) {
            try {
            const subUserLower = (sub.userId || '').toLowerCase();
            const user = users.find(u => (u.username || '').toLowerCase() === subUserLower);
            const userGroups = [...(user && Array.isArray(user.groups) ? user.groups : [])];

            // Include non-Admin substitute groups, consistent with auth.mergeSubstituteGroups
            for (const substituted of usersWithSubstitutes) {
                if ((substituted.substitutedBy || []).some(s => String(s).toLowerCase() === subUserLower)) {
                    for (const g of (substituted.groups || [])) {
                        if (g !== 'Administration' && !userGroups.includes(g)) {
                            userGroups.push(g);
                        }
                    }
                }
            }

            const filterQuery = buildQueryFromFilter(sub.filter);
            const queryClauses = [];
            if (Object.keys(filterQuery).length > 0) {
                queryClauses.push(filterQuery);
            }

            // Always enforce ticket read access control (prevents leaking confidential tickets via arbitrary subscriptions)
            if (!workflowEngine.isAdmin(userGroups)) {
                const readableTypes = Object.values(allWorkflows)
                    .filter(wf => workflowEngine.canRead(wf.type, userGroups))
                    .map(wf => wf.type);

                const accessOr = [];
                if (readableTypes.length > 0) {
                    accessOr.push({ type: { $in: readableTypes } });
                }
                accessOr.push({ creator: subUserLower });
                accessOr.push({ assignee: subUserLower });
                queryClauses.push({ $or: accessOr });
            }

            // Inject assignment filter logic
            if (sub.filter && sub.filter.assignmentType) {
                if (sub.filter.assignmentType === 'personal') {
                    queryClauses.push({ assignee: subUserLower });
                } else if (sub.filter.assignmentType === 'group') {
                    const conditions = [];

                    Object.values(allWorkflows).forEach(wf => {
                        // Apply filter type if present
                        if (sub.filter.type && sub.filter.type.length > 0) {
                            const typeArr = Array.isArray(sub.filter.type) ? sub.filter.type : [sub.filter.type];
                            if (!typeArr.includes(wf.type)) return;
                        }

                        if (wf.workflow) {
                            wf.workflow.forEach(state => {
                                const releavantActions = (state.actions || []).filter(action => {
                                    if (action.optional) return false;
                                    const groups = action.groups || [];
                                    const hasGroupAccess = groups.some(g => userGroups.includes(g));
                                    const hasAssigneeAccess = groups.includes('@assignee');
                                    return hasGroupAccess || hasAssigneeAccess;
                                });

                                if (releavantActions.length > 0) {
                                    const condition = { type: wf.type, state: { $in: state.states } };
                                    if (releavantActions.some(a => (a.groups || []).some(g => userGroups.includes(g)))) {
                                        conditions.push(condition);
                                    } else if (releavantActions.some(a => (a.groups || []).includes('@assignee'))) {
                                        conditions.push({ ...condition, assignee: subUserLower });
                                    }
                                }
                            });
                        }
                    });

                    if (conditions.length > 0) {
                        queryClauses.push({ $or: conditions });
                    } else {
                        // User has no group assignments matching this filter
                        queryClauses.push({ assignee: subUserLower });
                    }
                }
            }

            const query = queryClauses.length === 0
                ? {}
                : (queryClauses.length === 1 ? queryClauses[0] : { $and: queryClauses });

            // Fetch matching tickets
            console.log(`[SubscriptionWorker] Query for ${sub.userId} / ${sub.name}:`, JSON.stringify(query));
            const tickets = await Ticket.find(query, { _id: 1, id: 1, state: 1, title: 1 });
            console.log(`[SubscriptionWorker] Found ${tickets.length} matching tickets for '${sub.name}' (User: ${sub.userId}, previous: ${sub.lastMatchingTickets.length})`);

            // Format current result
            const currentTickets = tickets.map(t => ({ id: t.id, state: t.state, title: t.title }));

            const previousIds = new Set((sub.lastMatchingTickets || []).map(item => item.id));
            const addedTickets = currentTickets.filter(item => !previousIds.has(item.id));
            const listChanged = isDiff(sub.lastMatchingTickets || [], currentTickets);

            // Only notify if new tickets were added that were not in the list previously
            if (addedTickets.length > 0) {
                console.log(`[SubscriptionWorker] ${addedTickets.length} new ticket(s) detected for subscription '${sub.name}' (User: ${sub.userId})`);

                // Get user notification preferences
                const userSettings = await getUserSettings(sub.userId);
                const notificationUri = userSettings ? userSettings.notificationUri : null;

                if (notificationUri) {
                    const ticketDetails = addedTickets.length === 1
                        ? `Neues Ticket: ${addedTickets[0].id}${addedTickets[0].title ? ` - ${addedTickets[0].title}` : ''}`
                        : `Neue Tickets:\n${addedTickets.slice(0, 5).map(t => `- ${t.id}${t.title ? `: ${t.title}` : ''}`).join('\n')}${addedTickets.length > 5 ? `\n...und ${addedTickets.length - 5} weitere` : ''}`;

                    const message = `Hallo!\nDein Ticket-Abo "${sub.name}" hat neue Tickets!\n\n${ticketDetails}\n\nEs gibt aktuell ${currentTickets.length} zutreffende Tickets in dieser Ansicht.`;
                    const uris = notificationUri.split(',').map(s => s.trim()).filter(Boolean);

                    for (const targetUri of uris) {
                        const [protocol, address] = targetUri.split(':');
                        try {
                            if (protocol === 'mailto' && address) {
                                await sendMail(address, `Ticket Update: ${sub.name}`, message);
                            } else if (protocol === 'nctalk' && address) {
                                await nextcloud(address, message);
                            } else if (protocol === 'test') {
                                sendTest(sub.userId, address, message);
                            } else {
                                console.warn(`[SubscriptionWorker] Unsupported protocol or missing address: ${targetUri}`);
                            }
                        } catch (notifyErr) {
                            console.error(`[SubscriptionWorker] Failed to send notification via ${protocol}:`, notifyErr.message);
                        }
                    }
                } else {
                    console.log(`[SubscriptionWorker] No notification URI for user ${sub.userId}`);
                }

                // NEW: Web Push Notifications
                await sendPush(sub.userId, {
                    title: `Ticket-Abo: ${sub.name}`,
                    body: addedTickets.length === 1
                        ? `Neues Ticket: ${addedTickets[0].id}${addedTickets[0].title ? ` (${addedTickets[0].title})` : ''}`
                        : `${addedTickets.length} neue Tickets in "${sub.name}"`,
                    url: `/?filter=all`
                });

                // Update the state so we don't notify next time if it stays the same
                sub.lastMatchingTickets = currentTickets.map(t => ({ id: t.id, state: t.state }));

                // Avoid parallel version errors
                await Subscription.updateOne(
                    { _id: sub._id },
                    { $set: { lastMatchingTickets: sub.lastMatchingTickets } }
                );
            } else if (listChanged) {
                console.log(`[SubscriptionWorker] Tickets in '${sub.name}' changed (removed or status updated), but no new tickets added. Updating snapshot without notification.`);
                sub.lastMatchingTickets = currentTickets.map(t => ({ id: t.id, state: t.state }));

                await Subscription.updateOne(
                    { _id: sub._id },
                    { $set: { lastMatchingTickets: sub.lastMatchingTickets } }
                );
            } else {
                console.log(`[SubscriptionWorker] No changes for subscription '${sub.name}' (User: ${sub.userId}), skipping notification`);
            }
            } catch (subErr) {
                console.error(`[SubscriptionWorker] Error processing subscription '${sub?.name}' (User: ${sub?.userId}):`, subErr.message || subErr);
            }
        }
    } catch (error) {
        console.error('[SubscriptionWorker] Error during execution:', error);
    }
    console.log('[SubscriptionWorker] Check completed. Waiting for next cycle.');
}

function startWorker() {
    console.log(`[SubscriptionWorker] Service initialized. Handled by unified scheduler.`);
}

module.exports = { startWorker, runSubscriptionCheck };
