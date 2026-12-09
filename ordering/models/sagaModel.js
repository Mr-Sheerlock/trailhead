const mongoose = require('mongoose');

/**
 * State of one pass-code permit saga. Persisted, so a saga survives an Ordering restart: the watchdog
 * finds sagas left PENDING past their deadline and compensates them.
 *
 * PENDING -> COMPLETED    Catalog reserved a use of the code; permits confirmed with the discount.
 * PENDING -> REJECTED     Catalog refused (unknown code, usage limit) or the trail was deleted meanwhile.
 * PENDING -> COMPENSATED  No answer in time; seats released and the pass code use released at Catalog.
 * Every transition is a conditional update from PENDING, so exactly one of them can ever happen.
 */
const sagaSchema = new mongoose.Schema(
  {
    _id: String, // sagaId (also the correlationId of every message in the saga)
    status: {
      type: String,
      enum: ['PENDING', 'COMPLETED', 'REJECTED', 'COMPENSATED'],
      default: 'PENDING',
      index: true,
    },
    trailID: mongoose.Schema.ObjectId,
    // code for promo/discount
    passCode: String,
    // Seats held for the saga: released if it doesn't complete
    items: [
      { permitTypeID: mongoose.Schema.ObjectId, quantity: Number, _id: false },
    ],
    totalPrice: Number,
    reason: String,
    expiresAt: { type: Date, required: true },
  },
  { collection: 'sagas', timestamps: true, versionKey: false }
);

module.exports = mongoose.model('Saga', sagaSchema);
