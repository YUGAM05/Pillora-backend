import mongoose, { Schema } from 'mongoose';
import tenantPlugin from '../tenantPlugin';

/** Per-clinic sequences: patient codes, invoice numbers per financial year, daily tokens. */
const CounterSchema = new Schema({
    key: { type: String, required: true },
    seq: { type: Number, default: 0 },
}, { collection: 'clinic_counters', versionKey: false });

CounterSchema.plugin(tenantPlugin);
CounterSchema.index({ hospitalId: 1, key: 1 }, { unique: true });

export default mongoose.models.ClinicCounter || mongoose.model('ClinicCounter', CounterSchema);
