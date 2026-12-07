const mongoose = require('mongoose');

/**
 * Ordering's COPY of the Catalog trails it needs: name (for notifications), ranger (for permission
 * checks) and draft status. Kept current from catalog.trail.* events.
 *
 * A deleted trail is kept as a tombstone (`deleted: true`) rather than removed, so a late, older
 * "upserted" message can't bring it back to life.
 */
const trailCopySchema = new mongoose.Schema(
  {
    _id: mongoose.Schema.ObjectId,
    name: String,
    rangerID: mongoose.Schema.ObjectId,
    draft: Boolean,
    startDate: Date,
    endDate: Date,
    deleted: { type: Boolean, default: false },
    version: { type: Number, default: 0 },
  },
  { collection: 'trail_copies', versionKey: false }
);

/** Whether the given user created this trail. */
trailCopySchema.methods.isManagedBy = function (user) {
  return Boolean(this.rangerID && user && this.rangerID.equals(user._id));
};

/** Finds a live (not deleted) trail by id. */
trailCopySchema.statics.findLive = function (id) {
  return this.findOne({ _id: id, deleted: false });
};

module.exports = mongoose.model('TrailCopy', trailCopySchema);
