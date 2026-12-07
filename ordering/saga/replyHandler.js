const { addToOutbox, MessageTypes } = require('@trailhead/common');
const Permit = require('../models/permitModel');
const Saga = require('../models/sagaModel');
const { releaseSeats } = require('../inventory');

/**
 * Applies a pass code to the permits' prices, spreading the discount proportionally to each permit.
 * `discountOrPercentage`: true means a fixed amount, false a percentage.
 * @returns {number} The discounted total.
 */
const applyDiscount = (discount, permits) => {
  const total = permits.reduce(
    (sum, permit) => sum + permit.price * permit.quantity,
    0
  );
  if (total === 0) return 0;
  const discounted = Math.max(
    discount.discountOrPercentage
      ? total - discount.discountAmount
      : total * (1 - discount.percentage / 100),
    0
  );
  permits.forEach((permit) => {
    permit.price *= discounted / total;
  });
  return discounted;
};

const releasePassCodeAtCatalog = (session, sagaId) =>
  addToOutbox(
    session,
    MessageTypes.RELEASE_PASS_CODE,
    { sagaId },
    { correlationId: sagaId }
  );

/**
 * Catalog reserved a use of the pass code: confirm the permits with the discount.
 * If the saga is no longer PENDING (it timed out and was compensated), or its permits were cancelled
 * meanwhile (trail deleted), the use is no longer needed, so give it back.
 */
const onPassCodeReserved = async (session, sagaId, discount) => {
  const saga = await Saga.findOne({ _id: sagaId, status: 'PENDING' }).session(
    session
  );
  if (!saga) {
    await releasePassCodeAtCatalog(session, sagaId);
    return;
  }

  const permits = await Permit.find({ sagaId, status: 'PENDING' }).session(
    session
  );
  if (permits.length === 0) {
    await Saga.updateOne(
      { _id: sagaId },
      { status: 'REJECTED', reason: 'cancelled' },
      { session }
    );
    await releasePassCodeAtCatalog(session, sagaId);
    return;
  }

  const totalPrice = applyDiscount(discount, permits);
  // eslint-disable-next-line no-restricted-syntax
  for (const permit of permits) {
    // eslint-disable-next-line no-await-in-loop
    await Permit.updateOne(
      { _id: permit._id },
      { price: permit.price, status: 'CONFIRMED' },
      { session }
    );
  }
  await Saga.updateOne(
    { _id: sagaId },
    { status: 'COMPLETED', totalPrice },
    { session }
  );
  await addToOutbox(session, MessageTypes.PERMIT_CONFIRMED, {
    permitIds: permits.map((permit) => String(permit._id)),
    trailID: String(saga.trailID),
    guestEmail: permits[0].guestEmail,
    totalPrice,
    source: 'purchase',
  });
};

/** Catalog refused (unknown code or usage limit): compensate by releasing the seats. */
const onPassCodeRejected = async (session, sagaId, reason) => {
  const saga = await Saga.findOneAndUpdate(
    { _id: sagaId, status: 'PENDING' },
    { status: 'REJECTED', reason },
    { new: true, session }
  );
  if (!saga) return; // already compensated (timeout): seats were released then

  const pending = await Permit.find({ sagaId, status: 'PENDING' }).session(
    session
  );
  await Permit.updateMany(
    { sagaId, status: 'PENDING' },
    { status: 'REJECTED' },
    { session }
  );
  await releaseSeats(session, pending);
};

/** ordering.saga.reply: Catalog's answer to catalog.passcode.reserve. */
const handleSagaReply = (message, session) => {
  const { sagaId, outcome, reason, discount } = message.payload;
  return outcome === 'RESERVED'
    ? onPassCodeReserved(session, sagaId, discount)
    : onPassCodeRejected(session, sagaId, reason);
};

module.exports = {
  [MessageTypes.SAGA_REPLY]: handleSagaReply,
};
