const mongoose = require('mongoose');

/**
 * Seat inventory: one document per permit type.
 *
 * Ordering is the OWNER of `currentReservations`: it is only ever changed here, atomically, when seats are
 * reserved or released (see inventory.js). The other fields are a COPY of Catalog's permit type, kept
 * current from catalog.permittype.upserted events (`version` = the version of that copy).
 */
const inventorySchema = new mongoose.Schema(
  {
    _id: mongoose.Schema.ObjectId, // = the permit type's id in Catalog
    trailID: { type: mongoose.Schema.ObjectId, required: true, index: true },
    name: String,
    type: String,
    price: { type: Number, required: true, min: 0 },
    capacity: { type: Number, required: true, min: 0 },
    sellingStartTime: Date,
    sellingEndTime: Date,
    currentReservations: { type: Number, default: 0, min: 0 },
    // Version of the copy of Catalog's permit type
    version: { type: Number, default: 0 },
    // Incremented on every reservation change; lets Catalog apply our snapshots in order
    inventoryVersion: { type: Number, default: 0 },
  },
  { collection: 'inventory', versionKey: false }
);

/** Projection hiding the internal version fields, for responses to clients. */
inventorySchema.statics.PUBLIC_FIELDS = '-version -inventoryVersion';

module.exports = mongoose.model('Inventory', inventorySchema);
