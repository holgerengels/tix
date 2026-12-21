const mongoose = require('mongoose');
const { extendAccessToken } = require('../src/auth');

jest.mock('../src/ki', () => ({
    askKI: jest.fn(async (prompt) => {
        if (prompt.includes('extrem frustriert')) return 'ESKALIERT';
        if (prompt.includes('Raum oder Ort aus folgendem Text')) return 'Raum 101';
        return 'OK';
    }),
    askKIWithMessages: jest.fn(async () => 'OK'),
    getClient: jest.fn(async () => ({}))
}));

// Mock tokens based on auth.js MOCK_USERS (signed with auth.js runtime secret)
const generateToken = (username, groups) => {
    return extendAccessToken(username, groups).token;
};

const getTokens = () => {
    return {
        admin: generateToken('admin', ['Administration', 'Schulleitung', 'Stundenplanung']),
        adminOnly: generateToken('adminonly', ['Administration']),
        lehrer1: generateToken('lehrer1', ['Lehrkräfte']),
        lehrer2: generateToken('lehrer2', ['Lehrkräfte', 'Mensateam']),
        schulleiter: generateToken('schulleiter', ['Schulleitung', 'Lehrkräfte']),
        abteilungsleiter: generateToken('abteilungsleiter', ['Abteilungsleitung', 'Lehrkräfte']),
        stundenplaner: generateToken('stundenplaner', ['Stundenplanung', 'Lehrkräfte']),
        vertretungsplaner: generateToken('vertretungsplaner', ['Vertretungsplanung', 'Lehrkräfte']),
        hausmeister: generateToken('hausmeister', ['Hausmeister']),
        netzwerker: generateToken('netzwerker', ['Netzwerkteam', 'Lehrkräfte']),
    };
};

const clearDatabase = async () => {
    const dbName = mongoose.connection?.name || '';
    if (!dbName.endsWith('_test')) {
        throw new Error(`[Test Setup] Refusing to clear non-test database '${dbName}' (must end with '_test')!`);
    }
    const collections = mongoose.connection.collections;
    for (const key in collections) {
        if (key === 'users') continue;
        const collection = collections[key];
        await collection.deleteMany({});
    }
};

const closeDatabase = async () => {
    await mongoose.connection.close();
};

module.exports = {
    getTokens,
    clearDatabase,
    closeDatabase
};
