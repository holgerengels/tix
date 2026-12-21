const mongoose = require('mongoose');
const { settings } = require('./settings');

function toTestMongoUri(uri) {
    const raw = typeof uri === 'string' && uri.trim()
        ? uri.trim()
        : 'mongodb://admin:password@localhost:27017/tickets?authSource=admin';
    const qIdx = raw.indexOf('?');
    const base = qIdx === -1 ? raw : raw.slice(0, qIdx);
    const query = qIdx === -1 ? '' : raw.slice(qIdx);
    const match = base.match(/^((?:mongodb(?:\+srv)?:\/\/)[^/]+)(?:\/(.*))?$/);
    if (!match) return raw;
    const prefix = match[1];
    const dbName = (match[2] || 'tickets').replace(/\/+$/, '') || 'tickets';
    const testDbName = dbName.endsWith('_test') ? dbName : `${dbName}_test`;
    return `${prefix}/${testDbName}${query}`;
}

let MONGO_URI = settings.database && settings.database.url
    ? settings.database.url
    : 'mongodb://admin:password@localhost:27017/tickets?authSource=admin';

if (process.env.NODE_ENV === 'test') {
    MONGO_URI = toTestMongoUri(MONGO_URI);
}

const connectDB = async () => {
    try {
        mongoose.connection.on('disconnected', () => {
            console.error('❌ [DB] MongoDB disconnected! (Verbindung zur Datenbank verloren)');
        });

        mongoose.connection.on('error', (err) => {
            console.error('❌ [DB] MongoDB Fehler:', err.message);
        });

        await mongoose.connect(MONGO_URI, {
            serverSelectionTimeoutMS: 5000 // 5 seconds instead of default 30s
        });
        console.log('✅ [DB] MongoDB connected');
    } catch (err) {
        console.error('❌ [DB] MongoDB connection error:', err.message);
        console.error('💡 Bitte prüfen, ob der MongoDB Docker Container (sudo docker compose up -d) läuft!');
        process.exit(1);
    }
};

connectDB.toTestMongoUri = toTestMongoUri;
module.exports = connectDB;
