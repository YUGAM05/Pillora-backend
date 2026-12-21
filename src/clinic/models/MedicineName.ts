import mongoose, { Schema } from 'mongoose';
import tenantPlugin from '../tenantPlugin';

/**
 * Medicine names this clinic has prescribed, for autocomplete. Per clinic only,
 * never shared between clinics. A name is added (or counted) when a prescription is finalised.
 */
const MedicineNameSchema = new Schema({
    name: { type: String, required: true, maxlength: 120 },
    nameKey: { type: String, required: true, maxlength: 120 },
    useCount: { type: Number, default: 0 },
    lastUsedAt: { type: Date },
}, { collection: 'clinic_medicine_names', timestamps: true });

MedicineNameSchema.plugin(tenantPlugin);
MedicineNameSchema.index({ hospitalId: 1, nameKey: 1 }, { unique: true });
MedicineNameSchema.index({ hospitalId: 1, useCount: -1, lastUsedAt: -1 });

export default mongoose.models.ClinicMedicineName || mongoose.model('ClinicMedicineName', MedicineNameSchema);
