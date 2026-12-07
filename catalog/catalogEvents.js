const { addToOutbox, MessageTypes } = require('@trailhead/common');

/**
 * What Catalog tells the other services about its trails and permit types.
 * Always called inside the same transaction as the change it describes (transactional outbox).
 *
 * Ordering keeps a copy of exactly these fields: enough to check ownership and drafts, take permits
 * and price them, without ever calling Catalog.
 */

/** @param {import('mongoose').ClientSession} session @param {object} trail */
exports.publishTrailUpserted = (session, trail) =>
  addToOutbox(session, MessageTypes.TRAIL_UPSERTED, {
    id: String(trail._id),
    name: trail.name,
    rangerID: trail.rangerID ? String(trail.rangerID) : null,
    draft: trail.draft,
    startDate: trail.startDate,
    endDate: trail.endDate,
    version: Date.now(),
  });

/** @param {import('mongoose').ClientSession} session @param {string} trailId */
exports.publishTrailClosed = (session, trailId) =>
  addToOutbox(session, MessageTypes.TRAIL_CLOSED, {
    id: String(trailId),
    version: Date.now(),
  });

/** @param {import('mongoose').ClientSession} session @param {object} permitType */
exports.publishPermitTypeUpserted = (session, permitType) =>
  addToOutbox(session, MessageTypes.PERMIT_TYPE_UPSERTED, {
    id: String(permitType._id),
    trailID: String(permitType.trailID),
    name: permitType.name,
    type: permitType.type,
    price: permitType.price,
    capacity: permitType.capacity,
    sellingStartTime: permitType.sellingStartTime,
    sellingEndTime: permitType.sellingEndTime,
    version: Date.now(),
  });
