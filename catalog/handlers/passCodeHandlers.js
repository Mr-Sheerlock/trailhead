const { addToOutbox, MessageTypes } = require('@trailhead/common');
const PassCode = require('../models/passCodeModel');
const PassCodeReservation = require('../models/passCodeReservationModel');

/**
 * Catalog's side of the pass-code permit saga (orchestrated by Ordering, see
 * ordering/saga/passCodePermitSaga.js). Catalog owns pass codes and their usage counts.
 *
 * Every command is idempotent by sagaId (on top of per-message idempotency): handling the same saga's
 * command twice gives the same answer and never takes or returns a use twice.
 */

const discountOf = (passCode) => ({
  discountOrPercentage: passCode.discountOrPercentage,
  percentage: passCode.percentage,
  discountAmount: passCode.discountAmount,
});

const reply = (session, sagaId, payload) =>
  addToOutbox(
    session,
    MessageTypes.SAGA_REPLY,
    { sagaId, ...payload },
    { correlationId: sagaId }
  );

/**
 * catalog.passcode.reserve {sagaId, codeName, trailID}: take one use of the code, if it exists for the
 * trail and is under its limit. Replies RESERVED (with the discount) or REJECTED (with the reason).
 */
const reservePassCode = async (message, session) => {
  const { sagaId, codeName, trailID } = message.payload;

  const existing = await PassCodeReservation.findById(sagaId).session(session);
  if (existing) {
    // Already decided for this saga (or released before this command arrived): repeat the decision
    if (existing.status === 'RESERVED') {
      const passCode = await PassCode.findById(existing.passCodeId).session(
        session
      );
      return reply(session, sagaId, {
        outcome: 'RESERVED',
        discount: discountOf(passCode),
      });
    }
    return reply(session, sagaId, {
      outcome: 'REJECTED',
      reason: existing.reason || 'released',
    });
  }

  // Atomic: only matches while uses < limits, so concurrent sagas can't exceed the limit
  const passCode = await PassCode.findOneAndUpdate(
    { codeName, trailID, $expr: { $lt: ['$uses', '$limits'] } },
    { $inc: { uses: 1 } },
    { new: true, session }
  );
  if (!passCode) {
    const reason = (await PassCode.exists({ codeName, trailID }).session(
      session
    ))
      ? 'limit_reached'
      : 'not_found';
    await PassCodeReservation.create(
      [{ _id: sagaId, status: 'REJECTED', reason }],
      { session }
    );
    return reply(session, sagaId, { outcome: 'REJECTED', reason });
  }

  await PassCodeReservation.create(
    [{ _id: sagaId, status: 'RESERVED', passCodeId: passCode._id }],
    { session }
  );
  return reply(session, sagaId, {
    outcome: 'RESERVED',
    discount: discountOf(passCode),
  });
};

/**
 * catalog.passcode.release {sagaId}: compensation. Gives back the use taken for this saga, if any.
 * If the reservation hasn't arrived yet, leaves a tombstone so it will be refused when it does.
 */
const releasePassCode = async (message, session) => {
  const { sagaId } = message.payload;
  const existing = await PassCodeReservation.findById(sagaId).session(session);

  if (!existing) {
    await PassCodeReservation.create(
      [{ _id: sagaId, status: 'RELEASED', reason: 'released' }],
      { session }
    );
    return;
  }
  if (existing.status !== 'RESERVED') return;

  await PassCode.updateOne(
    { _id: existing.passCodeId, uses: { $gt: 0 } },
    { $inc: { uses: -1 } },
    { session }
  );
  await PassCodeReservation.updateOne(
    { _id: sagaId },
    { status: 'RELEASED', reason: 'released' },
    { session }
  );
};

module.exports = {
  [MessageTypes.RESERVE_PASS_CODE]: reservePassCode,
  [MessageTypes.RELEASE_PASS_CODE]: releasePassCode,
};
