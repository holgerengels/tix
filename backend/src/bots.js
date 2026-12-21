const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { AsyncLocalStorage } = require('async_hooks');
const cron = require('node-cron');
const Ticket = require('./models/ticket');
const Counter = require('./models/counter');
const Log = require('./models/log');
const ki = require('./ki');
const workflowEngine = require('./workflow');
const { computeSummary } = require('./validation');

const CONFIG_DIR = path.join(__dirname, '../../config');
const BOTS = [];
const MAX_BOT_CASCADE_DEPTH = 5;
const botChainStorage = new AsyncLocalStorage();

// Lazy-load workflow engine to avoid circular dependency
let _workflowEngine;
function getWorkflowEngine() {
    if (!_workflowEngine) _workflowEngine = require('./workflow');
    return _workflowEngine;
}

/**
 * Generic helper to create a sub-ticket from within a bot script.
 * Handles ID generation (Counter), saving, logging, and triggering bots on the new ticket.
 *
 * @param {Object} parentTicket - The parent ticket (Mongoose document)
 * @param {string} type - The ticket type to create (e.g. 'Raumreservierung')
 * @param {Object} data - Field data for the new ticket
 * @param {string} [creator='System'] - The creator username
 * @returns {Object} The saved sub-ticket (Mongoose document)
 */
async function createSubTicket(parentTicket, type, data, creator = 'system') {
    const wf = getWorkflowEngine().getWorkflowForType(type);
    if (!wf) {
        throw new Error(`[createSubTicket] Unknown ticket type: ${type}`);
    }

    const ticketData = {
        type,
        ...data,
        parentTicket: parentTicket.id,
        creator: creator,
        created: new Date(),
        state: 'offen.neu'
    };

    // Generate ID from abbreviation
    if (wf.abbreviation) {
        const counter = await Counter.findByIdAndUpdate(
            wf.abbreviation,
            { $inc: { seq: 1 } },
            { returnDocument: 'after', upsert: true }
        );
        ticketData.id = `${wf.abbreviation}-${counter.seq}`;
    }

    const newTicket = new Ticket(ticketData);

    // Compute summary if template exists
    if (wf.template) {
        try {
            const { evaluateTemplate } = require('./validation');
            newTicket.summary = evaluateTemplate(wf.template, newTicket.toObject()) || '';
        } catch (e) {
            console.warn(`[createSubTicket] Failed to compute summary for ${type}:`, e.message);
        }
    }

    await newTicket.save();

    // Log creation
    await new Log({
        ticket: newTicket._id,
        editor: creator,
        action: `Subticket erstellt (von ${parentTicket.id})`,
        timestamp: new Date(),
        dataAfter: newTicket.toObject()
    }).save();

    // Log on parent ticket
    await new Log({
        ticket: parentTicket._id,
        editor: creator,
        action: `Subticket ${newTicket.id} (${type}) erstellt`,
        timestamp: new Date()
    }).save();

    console.log(`[createSubTicket] Created ${newTicket.id} (${type}) as subticket of ${parentTicket.id}`);

    // Run bots for the new ticket (e.g. Raumreservierung's eintragen bot)
    await runBotsForTicket(newTicket);

    return newTicket;
}

/**
 * Generic, action-agnostic helper to trigger a workflow action by name on all open subtickets
 * of `parentTicket`. Executes each subticket's own configured `action.script`, logs the change,
 * and triggers bots. If an open subticket does not offer `actionName` in its current state
 * (e.g. Bewirtungsauftrag already in `offen.inArbeit`), leaves a system comment + log instead.
 */
async function cascadeAction(parentTicket, actionName, _visited = new Set()) {
    if (!parentTicket || !parentTicket.id || typeof actionName !== 'string' || !actionName.trim()) {
        return;
    }
    const chainSet = botChainStorage.getStore();
    const chainDepth = chainSet ? chainSet.size : 0;
    if (chainDepth > MAX_BOT_CASCADE_DEPTH || _visited.size > MAX_BOT_CASCADE_DEPTH * 4) {
        console.warn(`[cascadeAction] Max cascade depth (${MAX_BOT_CASCADE_DEPTH}) reached for ${parentTicket.id}`);
        return;
    }

    const parentKey = String(parentTicket._id || parentTicket.id);
    _visited.add(parentKey);

    const query = {
        parentTicket: parentTicket.id,
        state: { $regex: /^offen\./ }
    };
    if (parentTicket._id) {
        query._id = { $ne: parentTicket._id };
    }

    const subTickets = await Ticket.find(query);
    const wfEngine = getWorkflowEngine();
    const { evaluateTemplate } = require('./validation');

    for (const sub of subTickets) {
        const subKey = String(sub._id || sub.id);
        if (_visited.has(subKey) || (chainSet && chainSet.has(subKey))) continue;
        _visited.add(subKey);

        const subWf = wfEngine.getWorkflowForType(sub.type);
        if (!subWf || !Array.isArray(subWf.workflow)) continue;

        const matchingBlocks = subWf.workflow.filter(b => (b.states || []).includes(sub.state));
        let actionDef = null;
        for (const block of matchingBlocks) {
            const found = (block.actions || []).find(a => a.name === actionName);
            if (found) {
                actionDef = found;
                break;
            }
        }

        if (actionDef && typeof actionDef.script === 'string' && actionDef.script.trim() && !actionDef.form && !actionDef.link && !actionDef.reopen && !actionDef.duplicate) {
            const dataBefore = sub.toObject();
            const actionSandbox = {
                ticket: sub,
                evaluateTemplate,
                currentWorkflow: subWf,
                ...wfEngine.getWorkflowScriptExports(subWf)
            };
            vm.createContext(actionSandbox);
            const scriptRes = vm.runInContext(actionDef.script, actionSandbox);
            if (scriptRes && typeof scriptRes.then === 'function') {
                await scriptRes;
            }

            if (sub.isModified()) {
                const newSummary = computeSummary(sub, subWf);
                if (newSummary !== undefined) sub.summary = newSummary;
                sub.increment();
                await sub.save();

                await new Log({
                    ticket: sub._id,
                    editor: 'system',
                    action: `${actionName} (durch Hauptticket ${parentTicket.id})`,
                    timestamp: new Date(),
                    dataBefore,
                    dataAfter: sub.toObject()
                }).save();

                await runBotsForTicket(sub, chainDepth + 1);
            }
        } else {
            const Comment = require('./models/comment');
            const note = `Hinweis: Am übergeordneten Ticket ${parentTicket.id} wurde '${actionName}' ausgeführt (im Status '${sub.state}' nicht automatisch übernommen).`;
            await new Comment({
                ticket: sub._id,
                text: note,
                creator: 'system',
                created: new Date()
            }).save();
            await new Log({
                ticket: sub._id,
                editor: 'system',
                action: `Hauptticket ${parentTicket.id}: ${actionName} (Status blieb ${sub.state})`,
                timestamp: new Date(),
                dataAfter: sub.toObject()
            }).save();
        }
    }
}

const safeErrMsg = (err) => {
    if (!err) return 'Unknown error';
    const status = err.response?.status || err.status;
    const code = err.code ? ` [${err.code}]` : '';
    return `${err.message || String(err)}${code}${status ? ` (HTTP ${status})` : ''}`;
};
function loadBots() {
    console.log('Loading bots...');
    BOTS.length = 0;
    const IGNORED_CONFIG_FILES = new Set(['default.json', 'settings.json', 'vapid.json', 'jwt.json']);
    const files = fs.readdirSync(CONFIG_DIR).filter(file => file.endsWith('.json') && !IGNORED_CONFIG_FILES.has(file));

    files.forEach(file => {
        try {
            const configPath = path.join(CONFIG_DIR, file);
            const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));

            if (config.bots && Array.isArray(config.bots)) {
                const baseName = path.basename(file, '.json');
                const scriptPath = path.join(CONFIG_DIR, `${baseName}.js`);

                if (fs.existsSync(scriptPath)) {
                    // Use vm to run script with backend's context (require)
                    console.log(`Loading bot script from ${scriptPath}`);
                    const scriptContent = fs.readFileSync(scriptPath, 'utf8');

                    const sandbox = {
                        require: require,
                        console: console,
                        module: {},
                        exports: {},
                        // Add process if needed, or other globals
                        process: process,
                        path: path,
                        fs: fs,
                        otpauth: require('otpauth'),
                        __dirname: CONFIG_DIR,
                        setTimeout: setTimeout,
                        setInterval: setInterval,
                        clearTimeout: clearTimeout,
                        clearInterval: clearInterval,
                        askKI: ki.askKI,
                        createSubTicket: createSubTicket,
                        cascadeAction: cascadeAction
                    };
                    sandbox.module.exports = sandbox.exports;

                    try {
                        vm.createContext(sandbox);
                        vm.runInContext(scriptContent, sandbox);
                        const scriptExports = sandbox.module.exports;

                        config.bots.forEach(botConfig => {
                            if (botConfig.script) {
                                // Compile the script into a function that takes 'ticket' as an argument
                                // We combine the exports from the file with the script string
                                const runFn = async (ticket) => {
                                    // Create a fresh sandbox for each execution to avoid race conditions
                                    const freshContext = {
                                        require: require,
                                        console: console,
                                        process: process,
                                        path: path,
                                        fs: fs,
                                        otpauth: require('otpauth'),
                                        __dirname: CONFIG_DIR,
                                        setTimeout: setTimeout,
                                        setInterval: setInterval,
                                        clearTimeout: clearTimeout,
                                        clearInterval: clearInterval,
                                        askKI: ki.askKI,
                                        createSubTicket: createSubTicket,
                                        cascadeAction: cascadeAction,
                                        ticket: ticket
                                    };

                                    // Copy globally defined functions/variables from the initial script evaluation
                                    Object.keys(sandbox).forEach(key => {
                                        if (!(key in freshContext) && key !== 'module' && key !== 'exports') {
                                            freshContext[key] = sandbox[key];
                                        }
                                    });

                                    try {
                                        vm.createContext(freshContext);
                                        // Wrap script in an async IIFE to support top-level await
                                        const wrappedScript = `(async () => {\n${botConfig.script}\n})()`;
                                        const result = vm.runInContext(wrappedScript, freshContext);
                                        if (result && typeof result.then === 'function') {
                                            await result;
                                        }
                                    } catch (e) {
                                        console.error(`Error running bot script ${botConfig.name}:`, safeErrMsg(e));
                                        throw e; // Propagate to let caller catch and log it
                                    }
                                };

                                BOTS.push({
                                    name: botConfig.name,
                                    type: config.type,
                                    states: botConfig.states || [],
                                    onChange: botConfig.onChange || 'insync',
                                    schedule: botConfig.schedule || null,
                                    run: runFn
                                });
                                console.log(`Loaded bot: ${botConfig.name} for type ${config.type} with script: ${botConfig.script}`);
                            } else {
                                console.warn(`Bot config missing 'script' property in ${file}: ${botConfig.name}`);
                            }
                        });
                    } catch (scriptErr) {
                        console.error(`Error executing bot script ${scriptPath}:`, safeErrMsg(scriptErr));
                    }
                } else {
                    console.warn(`Script file ${scriptPath} not found for bot config ${file}`);
                }
            }
        } catch (err) {
            console.error(`Error loading bot config from ${file}:`, safeErrMsg(err));
        }
    });
}

async function runBots() {
    console.log('Running bots...');
    for (const bot of BOTS) {
        try {
            const tickets = await Ticket.find({
                type: bot.type,
                state: { $in: bot.states }
            });

            for (const ticket of tickets) {
                try {
                    console.log(`Bot ${bot.name} processing ticket ${ticket.id}`);
                    await bot.run(ticket);

                    if (ticket.isModified()) {
                        const wf = workflowEngine.getWorkflowForType(ticket.type);
                        const newSummary = computeSummary(ticket, wf);
                        if (newSummary !== undefined) ticket.summary = newSummary;
                        await ticket.save();
                        console.log(`Ticket ${ticket.id} updated by bot ${bot.name}`);
                    }
                } catch (err) {
                    console.error(`Error in bot ${bot.name} for ticket ${ticket.id}:`, safeErrMsg(err));
                    try {
                        await new Log({
                            ticket: ticket._id,
                            editor: 'system',
                            action: `Fehler bei Bot-Ausführung '${bot.name}': ${err.message}`,
                            timestamp: new Date()
                        }).save();
                    } catch (logErr) { console.error('Failed to save error log', logErr); }
                }
            }
        } catch (err) {
            console.error(`Error querying tickets for bot ${bot.name}:`, err);
        }
    }
}

async function runBotsForTicket(ticket, _depth = 0) {
    if (!ticket) return;
    const parentChain = botChainStorage.getStore();
    const currentDepth = Math.max(_depth, parentChain ? parentChain.size : 0);
    if (currentDepth > MAX_BOT_CASCADE_DEPTH) {
        console.warn(`[Bots] Max bot cascade depth (${MAX_BOT_CASCADE_DEPTH}) exceeded for ticket ${ticket.id || ticket._id}`);
        return;
    }

    const ticketKey = String(ticket._id || ticket.id || '');
    if (ticketKey && parentChain && parentChain.has(ticketKey)) {
        console.warn(`[Bots] Re-entrant bot execution prevented for ticket ${ticket.id || ticket._id}`);
        return;
    }

    const matchingBots = BOTS.filter(bot => bot.type === ticket.type && bot.states.includes(ticket.state));

    const syncBots = matchingBots.filter(bot => bot.onChange === 'insync');
    const asyncBots = matchingBots.filter(bot => bot.onChange === 'async');

    const nextChain = new Set(parentChain || []);
    if (ticketKey) nextChain.add(ticketKey);

    await botChainStorage.run(nextChain, async () => {
        // Run synchronous bots sequentially and await them
        for (const bot of syncBots) {
            try {
                console.log(`Bot ${bot.name} (insync) processing ticket ${ticket.id}`);
                await bot.run(ticket);

                if (ticket.isModified()) {
                    const wf = workflowEngine.getWorkflowForType(ticket.type);
                    const newSummary = computeSummary(ticket, wf);
                    if (newSummary !== undefined) ticket.summary = newSummary;
                    await ticket.save();
                    console.log(`Ticket ${ticket.id} updated by sync bot ${bot.name}`);
                }
            } catch (err) {
                console.error(`Error in sync bot ${bot.name} for ticket ${ticket.id}:`, safeErrMsg(err));
                try {
                    await new Log({
                        ticket: ticket._id,
                        editor: 'system',
                        action: `Fehler bei Bot-Ausführung '${bot.name}': ${err.message}`,
                        timestamp: new Date()
                    }).save();
                } catch (logErr) { console.error('Failed to save error log', logErr); }
            }
        }
    });

    // Run asynchronous bots in the background
    asyncBots.forEach(bot => {
        (async () => {
            try {
                // Fetch a fresh ticket instance for the async bot to avoid version conflicts
                const asyncTicket = await Ticket.findById(ticket._id);
                if (!asyncTicket) return;

                console.log(`Bot ${bot.name} (async) processing ticket ${asyncTicket.id}`);
                await bot.run(asyncTicket);

                if (asyncTicket.isModified()) {
                    const wf = workflowEngine.getWorkflowForType(asyncTicket.type);
                    const newSummary = computeSummary(asyncTicket, wf);
                    if (newSummary !== undefined) asyncTicket.summary = newSummary;
                    await asyncTicket.save();
                    console.log(`Ticket ${asyncTicket.id} updated by async bot ${bot.name}`);
                }
            } catch (err) {
                console.error(`Error in async bot ${bot.name} for ticket ${ticket.id}:`, safeErrMsg(err));
                try {
                    await new Log({
                        ticket: ticket._id,
                        editor: 'system',
                        action: `Fehler bei Bot-Ausführung '${bot.name}': ${err.message}`,
                        timestamp: new Date()
                    }).save();
                } catch (logErr) { console.error('Failed to save error log', logErr); }
            }
        })();
    });
}

function scheduleBots() {
    console.log('[Bots] Initializing bot schedules');
    BOTS.forEach(bot => {
        if (bot.schedule) {
            if (cron.validate(bot.schedule)) {
                console.log(`[Bots] Scheduling bot ${bot.name} with cron: ${bot.schedule}`);
                cron.schedule(bot.schedule, async () => {
                    console.log(`[Bots] Running scheduled bot ${bot.name}`);
                    try {
                        const tickets = await Ticket.find({
                            type: bot.type,
                            state: { $in: bot.states }
                        });
                        for (const t of tickets) {
                            try {
                                await bot.run(t);
                                if (t.isModified()) {
                                    const wf = workflowEngine.getWorkflowForType(t.type);
                                    const newSummary = computeSummary(t, wf);
                                    if (newSummary !== undefined) t.summary = newSummary;
                                    await t.save();
                                }
                            } catch (err) {
                                console.error(`Error in scheduled bot ${bot.name} for ticket ${t.id}:`, safeErrMsg(err));
                                try {
                                    await new Log({
                                        ticket: t._id,
                                        editor: 'system',
                                        action: `Fehler bei Bot-Ausführung '${bot.name}': ${err.message}`,
                                        timestamp: new Date()
                                    }).save();
                                } catch (logErr) { console.error('Failed to save error log', logErr); }
                            }
                        }
                    } catch (err) {
                        console.error(`Error querying tickets for scheduled bot ${bot.name}:`, err);
                    }
                }, { timezone: 'Europe/Berlin' });
            } else {
                console.error(`[Bots] Invalid cron schedule for bot ${bot.name}: ${bot.schedule}`);
            }
        }
    });
}

module.exports = { loadBots, runBots, runBotsForTicket, scheduleBots, createSubTicket, cascadeAction };
