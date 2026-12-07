const mongoose = require('mongoose');

/**
 * One document per pass-code permit saga (keyed by sagaId), recording what Catalog did for it:
 * - RESERVED: a use of the code was taken for this saga.
 * - REJECTED: the code didn't exist for the trail, or had reached its limit.
 * - RELEASED: the use was given back, or the release arrived first. A RELEASED record without a prior
 *   reservation is a tombstone: a late "reserve" for this saga will be refused, so a use can never be
 *   taken for a permit that Ordering has already given up on.
 */
const passCodeReservationSchema = new mongoose.Schema(
  {
    _id: String, // sagaId
    status: {
      type: String,
      enum: ['RESERVED', 'REJECTED', 'RELEASED'],
      required: true,
    },
    passCodeId: mongoose.Schema.ObjectId,
    reason: String,
    createdAt: { type: Date, default: Date.now },
  },
  { collection: 'pass_code_reservations', versionKey: false }
);

module.exports = mongoose.model(
  'PassCodeReservation',
  passCodeReservationSchema
);
