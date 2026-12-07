const {
  addToOutbox,
  MessageTypes,
  replicas: { upsertIfNewer },
} = require('@trailhead/common');
const TrailCopy = require('../models/trailCopyModel');
const Inventory = require('../models/inventoryModel');
const Permit = require('../models/permitModel');
const { notifyUser } = require('../notifications');

/** catalog.trail.upserted: keep the trail copy current (an older version never overwrites a newer one). */
const applyTrailUpserted = async (message, session) => {
  const { id, version, ...fields } = message.payload;
  await upsertIfNewer(TrailCopy, id, version, fields, session);
};

/**
 * catalog.permittype.upserted: create or update the seat inventory for a permit type.
 * Only the copied fields change; `currentReservations` belongs to Ordering and is never overwritten.
 */
const applyPermitTypeUpserted = async (message, session) => {
  const { id, version, ...fields } = message.payload;
  await upsertIfNewer(Inventory, id, version, fields, session);
};

/**
 * catalog.trail.closed: the second half of the trail-deletion saga (choreography).
 * Catalog has already deleted the trail, its permit types and pass codes; here Ordering cancels the
 * permits, notifies the registered hikers, removes the inventory and announces the cancellations.
 * Runs in one transaction, once per message: retried as a whole until it succeeds.
 */
const applyTrailClosed = async (message, session) => {
  const { id, version } = message.payload;
  // Tombstone instead of delete, so a late "upserted" can't resurrect the trail
  await upsertIfNewer(TrailCopy, id, version, { deleted: true }, session);
  const trail = await TrailCopy.findById(id).session(session);

  const permits = await Permit.find({
    trailID: id,
    status: { $in: ['CONFIRMED', 'PENDING'] },
  }).session(session);

  if (permits.length > 0) {
    await Permit.updateMany(
      { _id: { $in: permits.map((permit) => permit._id) } },
      { status: 'CANCELLED' },
      { session }
    );

    // One notification per registered hiker, however many permits they had
    const hikerEmails = [
      ...new Set(permits.map((permit) => permit.guestEmail.toLowerCase())),
    ];
    // eslint-disable-next-line no-restricted-syntax
    for (const hikerEmail of hikerEmails) {
      // eslint-disable-next-line no-await-in-loop
      await notifyUser(session, {
        hikerEmail,
        rangerID: trail && trail.rangerID,
        trailName: (trail && trail.name) || 'Deleted trail',
        type: 'TRAIL_CLOSED',
      });
    }

    await addToOutbox(session, MessageTypes.PERMIT_CANCELLED, {
      trailID: id,
      permitIds: permits.map((permit) => String(permit._id)),
      reason: 'trail_closed',
    });
  }

  await Inventory.deleteMany({ trailID: id }, { session });
};

module.exports = {
  [MessageTypes.TRAIL_UPSERTED]: applyTrailUpserted,
  [MessageTypes.PERMIT_TYPE_UPSERTED]: applyPermitTypeUpserted,
  [MessageTypes.TRAIL_CLOSED]: applyTrailClosed,
};
