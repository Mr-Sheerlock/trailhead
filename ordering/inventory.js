const { AppError, addToOutbox, MessageTypes } = require('@trailhead/common');
const Inventory = require('./models/inventoryModel');

/**
 * Seat reservations: the one place where `currentReservations` changes.
 *
 * Each change is a single conditional update ("add N seats only if they still fit"), so concurrent
 * permits can never oversell. Called inside the caller's transaction: if any permit type in a permit is
 * sold out, the whole transaction rolls back and no seats are held for the others (all or nothing).
 * Every change also publishes ordering.inventory.changed, which keeps Catalog's display copy current.
 */

/** Sums quantities per permit type, e.g. two lines for the same permit become one. */
const groupByPermitType = (items) => {
  const totals = new Map();
  items.forEach(({ permitTypeID, quantity }) => {
    const key = String(permitTypeID);
    totals.set(key, (totals.get(key) || 0) + Number(quantity));
  });
  return totals;
};

const publishSnapshot = (session, inventory) =>
  addToOutbox(session, MessageTypes.INVENTORY_CHANGED, {
    permitTypeId: String(inventory._id),
    trailID: String(inventory.trailID),
    currentReservations: inventory.currentReservations,
    capacity: inventory.capacity,
    version: inventory.inventoryVersion,
  });

/**
 * Reserves seats for every item, or throws (rolling back the caller's transaction).
 * @param {import('mongoose').ClientSession} session
 * @param {{ permitTypeID: string, quantity: number }[]} items
 * @throws {AppError} 400 if a permit type doesn't have enough seats left.
 */
exports.reserveSeats = async (session, items) => {
  // eslint-disable-next-line no-restricted-syntax
  for (const [permitTypeID, quantity] of groupByPermitType(items)) {
    // eslint-disable-next-line no-await-in-loop
    const inventory = await Inventory.findOneAndUpdate(
      {
        _id: permitTypeID,
        $expr: {
          $lte: [{ $add: ['$currentReservations', quantity] }, '$capacity'],
        },
      },
      { $inc: { currentReservations: quantity, inventoryVersion: 1 } },
      { new: true, session }
    );
    if (!inventory) {
      throw new AppError(
        'Current reservation count exceeds the permit capacity',
        400
      );
    }
    // eslint-disable-next-line no-await-in-loop
    await publishSnapshot(session, inventory);
  }
};

/**
 * Gives seats back (compensation, cancellations). Never goes below zero.
 * @param {import('mongoose').ClientSession} session
 * @param {{ permitTypeID: string, quantity: number }[]} items
 */
exports.releaseSeats = async (session, items) => {
  // eslint-disable-next-line no-restricted-syntax
  for (const [permitTypeID, quantity] of groupByPermitType(items)) {
    // eslint-disable-next-line no-await-in-loop
    const inventory = await Inventory.findOneAndUpdate(
      { _id: permitTypeID },
      [
        {
          $set: {
            currentReservations: {
              $max: [0, { $subtract: ['$currentReservations', quantity] }],
            },
            inventoryVersion: { $add: ['$inventoryVersion', 1] },
          },
        },
      ],
      { new: true, session }
    );
    // eslint-disable-next-line no-await-in-loop
    if (inventory) await publishSnapshot(session, inventory);
  }
};
