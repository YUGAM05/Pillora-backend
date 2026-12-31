import mongoose, { Schema } from 'mongoose';

/** Which numbered migration scripts have run (see src/migrations). */
const MigrationSchema = new Schema({
    name: { type: String, required: true, unique: true },
    ranAt: { type: Date, default: Date.now },
    ms: { type: Number },
    result: { type: Schema.Types.Mixed },
}, { collection: 'migrations', versionKey: false });

export default mongoose.models.Migration || mongoose.model('Migration', MigrationSchema);
