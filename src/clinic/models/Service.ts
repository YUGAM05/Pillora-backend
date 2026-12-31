import mongoose, { Schema } from 'mongoose';
import tenantPlugin from '../tenantPlugin';

/** The clinic's price list: consultations, procedures, packages. Switched off, never deleted. */
const ServiceSchema = new Schema({
    name: { type: String, required: true, trim: true, maxlength: 120 },
    nameKey: { type: String, required: true },                     // lower-case, for "already exists"
    kind: { type: String, enum: ['consultation', 'procedure', 'package', 'other'], default: 'procedure' },
    pricePaise: { type: Number, required: true, min: 0 },
    gstRate: { type: Number, enum: [0, 5, 12, 18, 28], default: 0 },
    sacCode: { type: String, trim: true, maxlength: 10 },
    doctorId: { type: Schema.Types.ObjectId, ref: 'Doctor' },      // a doctor's own consultation fee (optional)
    active: { type: Boolean, default: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
}, { collection: 'clinic_services', timestamps: true });

ServiceSchema.plugin(tenantPlugin);
ServiceSchema.index({ hospitalId: 1, nameKey: 1 }, { unique: true });
ServiceSchema.index({ hospitalId: 1, active: 1, kind: 1 });

export default mongoose.models.ClinicService || mongoose.model('ClinicService', ServiceSchema);
