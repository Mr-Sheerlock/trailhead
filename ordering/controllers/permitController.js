const mongoose = require('mongoose');
const {
  AppError,
  catchAsync,
  filterObj,
  getPagination,
  addToOutbox,
  MessageTypes,
  csv: { sendCsv },
  db: { withTransaction },
} = require('@trailhead/common');
const Permit = require('../models/permitModel');
const Inventory = require('../models/inventoryModel');
const TrailCopy = require('../models/trailCopyModel');
const { reserveSeats } = require('../inventory');
const { notifyUser } = require('../notifications');
const { bookWithPassCode } = require('../saga/passCodePermitSaga');

/**
 * The Controller responsible for handling requests regarding Permits
 * @module Controllers/permitController
 */

const totalOf = (permits) =>
  permits.reduce((sum, permit) => sum + permit.price * permit.quantity, 0);

/**
 * Validates a permit request against Ordering's own data and builds the permits to save.
 * Prices always come from the inventory (Ordering's copy of Catalog's permit types), never the request.
 * @returns {Promise<object[]>} Validated permit documents (not saved yet).
 * @throws {AppError} 400 for missing/invalid input, 404 if a permit type isn't available for the trail.
 */
const preparePermits = async (req) => {
  const { trailID, guestEmail } = req.body;
  const requested = req.body.permits;
  if (!Array.isArray(requested) || requested.length === 0) {
    throw new AppError('Please provide at least one permit', 400);
  }

  const trail =
    trailID && mongoose.isValidObjectId(trailID)
      ? await TrailCopy.findLive(trailID)
      : null;
  const inventories = await Inventory.find({
    _id: { $in: requested.map((permit) => permit.permitTypeID) },
  });
  const inventoryById = new Map(inventories.map((inv) => [inv.id, inv]));

  const permits = requested.map(({ permitTypeID, quantity }) => {
    const inventory = inventoryById.get(String(permitTypeID));
    if (!trail || !inventory || !inventory.trailID.equals(trailID)) {
      throw new AppError('This permit type is not available', 404);
    }
    return new Permit({
      permitTypeID,
      quantity,
      price: inventory.price,
      trailID,
      userID: req.user._id,
      name: req.body.name,
      guestEmail,
      gender: req.body.gender,
      phoneNumber: req.body.phoneNumber,
    });
  });

  try {
    await Promise.all(permits.map((permit) => permit.validate()));
  } catch (err) {
    throw new AppError(err.message, 400);
  }
  return permits;
};

/**
@function
@description Books permits for the logged in user. Without a pass code this is one local transaction:
reserve the seats for every permit type (all or nothing), save the permits as CONFIRMED and publish
ordering.permit.confirmed (which triggers the QR-code email asynchronously). With a pass code, Catalog
must reserve a use of the code first: see saga/passCodePermitSaga.js.
@async
@name createPermits
@param {object} req - Express request object.
@param {object} res - Express response object.
*/
exports.createPermits = catchAsync(async (req, res) => {
  const permits = await preparePermits(req);

  if (req.body.passCode) {
    const result = await bookWithPassCode(req, permits);
    return res.status(200).json({
      status: 'success',
      totalPrice: result.totalPrice,
      data: result.permits,
    });
  }

  const saved = await withTransaction(async (session) => {
    await reserveSeats(session, permits);
    const inserted = await Permit.insertMany(
      permits.map((permit) => permit.toObject()),
      { session }
    );
    await addToOutbox(session, MessageTypes.PERMIT_CONFIRMED, {
      permitIds: inserted.map((permit) => String(permit._id)),
      trailID: String(req.body.trailID),
      guestEmail: req.body.guestEmail,
      totalPrice: totalOf(inserted),
      source: 'purchase',
    });
    return inserted;
  });

  res.status(200).json({
    status: 'success',
    totalPrice: totalOf(saved),
    data: saved,
  });
});

/**
@function
@description Lets the ranger of a trail add a hiker to it. Reserves the seats, saves the permit and
notifies the hiker (if they have an account), all in one transaction.
@async
@name addHiker
@param {object} req - Express request object.
@param {object} res - Express response object.
@param {function} next - Express next middleware function.
*/
exports.addHiker = catchAsync(async (req, res, next) => {
  const trail = mongoose.isValidObjectId(req.body.trailID)
    ? await TrailCopy.findLive(req.body.trailID)
    : null;
  if (!trail) return next(new AppError('No trail found with that ID', 404));
  if (!trail.isManagedBy(req.user))
    return next(new AppError('You are not the ranger of this trail', 403));
  if (trail.draft)
    return next(new AppError('You can not add hiker to draft trail', 403));

  // The same response for any problem with the permit itself
  const fail = (message) => res.status(404).json({ status: 'fail', message });

  const inventory = mongoose.isValidObjectId(req.body.permitTypeID)
    ? await Inventory.findById(req.body.permitTypeID)
    : null;
  if (!inventory || !inventory.trailID.equals(trail._id)) {
    return fail('This permit type is not available');
  }

  const hiker = new Permit({
    ...filterObj(
      req.body,
      'name',
      'prefix',
      'gender',
      'phoneNumber',
      'guestEmail',
      'homeAdress',
      'shippingAdress',
      'quantity',
      'permitTypeID'
    ),
    trailID: trail._id,
    userID: req.user._id,
    price: inventory.price,
  });
  try {
    await hiker.validate();
    await withTransaction(async (session) => {
      await reserveSeats(session, [hiker]);
      await Permit.create([hiker.toObject()], { session });
      await notifyUser(session, {
        hikerEmail: hiker.guestEmail,
        rangerID: req.user._id,
        trailName: trail.name,
        type: 'HIKER_ADDED',
      });
      await addToOutbox(session, MessageTypes.PERMIT_CONFIRMED, {
        permitIds: [String(hiker._id)],
        trailID: String(trail._id),
        guestEmail: hiker.guestEmail,
        totalPrice: hiker.price * hiker.quantity,
        source: 'hiker',
      });
    });
  } catch (err) {
    return fail(err.message);
  }

  res.status(200).json({
    status: 'success',
    data: hiker,
  });
});

/**
 * Loads a trail from Ordering's copy and checks the user created it.
 * Sends the error response itself and returns null when the request can't proceed.
 */
const findOwnTrail = async (req, res) => {
  const trail = mongoose.isValidObjectId(req.params.id)
    ? await TrailCopy.findLive(req.params.id)
    : null;
  if (!trail) {
    res.status(404).json({
      status: 'fail',
      message: 'No trail found with this id ',
    });
    return null;
  }
  if (!trail.isManagedBy(req.user)) {
    res.status(401).json({
      status: 'fail',
      message: 'You cannot access trails that are not yours ',
    });
    return null;
  }
  return trail;
};

/**
@function
@description Exports the confirmed permits of a trail as CSV. Accessible only by the trail's ranger.
@async
@name getPermitsCSV
*/
exports.getPermitsCSV = catchAsync(async (req, res) => {
  const trail = await findOwnTrail(req, res);
  if (!trail) return;

  const permits = await Permit.find({
    trailID: trail._id,
    status: 'CONFIRMED',
  });
  const headers = [
    'First Name',
    'Last Name',
    'Gender',
    'PhoneNumber',
    'GuestEmail',
    'HomeAdress',
    'Shipping Adress',
    'Price',
    'Purchased On',
    'Quantity',
    'UserID',
    'PermitTypeID',
  ];
  const rows = permits.map((permit) => [
    permit.name && permit.name.firstName,
    permit.name && permit.name.lastName,
    permit.gender,
    permit.phoneNumber,
    permit.guestEmail,
    permit.homeAdress,
    permit.shippingAdress,
    permit.price,
    permit.purchasedOn,
    permit.quantity,
    permit.userID,
    permit.permitTypeID,
  ]);

  return sendCsv(res, 'YourPermits.csv', headers, rows);
});

/**
 * @function
 * @description - Called by ranger to get a certain trail's confirmed permits with pagination and limit
 */
exports.getTrailPermits = catchAsync(async (req, res) => {
  const { skip, limit } = getPagination(req.query, 20);
  const trail = await findOwnTrail(req, res);
  if (!trail) return;

  const permits = await Permit.find({
    trailID: trail._id,
    status: 'CONFIRMED',
  })
    .skip(skip)
    .limit(limit);

  res.status(200).json({
    status: 'success',
    data: { permits },
  });
});
