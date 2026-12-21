/**
 * Shared setup for clinic tests. Run: TEST_MONGO_URI=mongodb://127.0.0.1:27017 npm run test:clinic
 * Database tests need a THROWAWAY LOCAL mongod; each test file uses and drops
 * its own database (pillora_clinic_test_<name>) and remote URIs are refused.
 * Nothing is ever sent to WhatsApp or SMS (NODE_ENV=test forces dry run).
 */
import crypto from 'crypto';
import mongoose from 'mongoose';

process.env.NODE_ENV = 'test';
process.env.WHATSAPP_DRY_RUN = 'true';
process.env.CLINIC_STORAGE = 'memory';
process.env.JWT_SECRET = process.env.JWT_SECRET_TEST || 'clinic-test-secret-not-for-production-0123456789';
if (!process.env.CLINIC_DATA_KEY_TEST) process.env.CLINIC_DATA_KEY_TEST = crypto.randomBytes(32).toString('base64');
process.env.CLINIC_DATA_KEY = process.env.CLINIC_DATA_KEY_TEST;

const uri = process.env.TEST_MONGO_URI || '';
export const hasLocalMongo = /^mongodb:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/?$/.test(uri);
export const mongoSkip = hasLocalMongo ? false : 'set TEST_MONGO_URI to a local throwaway mongod (e.g. mongodb://127.0.0.1:27017)';

export const connectTestDb = async (name: string) => {
    if (!hasLocalMongo) throw new Error('refusing: TEST_MONGO_URI must be a local mongod');
    await mongoose.connect(uri.replace(/\/?$/, '/'), { dbName: `pillora_clinic_test_${name}` });
    await mongoose.connection.db!.dropDatabase();
};

export const disconnectTestDb = async () => {
    if (mongoose.connection.readyState === 1) await mongoose.connection.db!.dropDatabase();
    await mongoose.disconnect();
};

export const oid = () => new mongoose.Types.ObjectId();
