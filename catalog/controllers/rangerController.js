const {
  catchAsync,
  getPagination,
  csv: { sendCsv },
  db: { withTransaction },
} = require('@trailhead/common');
const Trail = require('../models/trailModel');
const PermitType = require('../models/permitTypeModel');
const PassCode = require('../models/passCodeModel');
const { publishTrailClosed } = require('../catalogEvents');
const { fetchRevenueByTrail } = require('../orderingClient');

/**
 * The Controller responsible for handling the requests rangers make to manage their trails and permit types
 * @module Controllers/rangerController
 */

/**
 * Per trail: total capacity, seats sold, and whether any permit type is still on sale.
 * `currentReservations` is Catalog's copy of Ordering's seat inventory, kept current by
 * ordering.inventory.changed events.
 * @param {object[]} trails
 * @returns {Promise<Map<string, { capacity: number, sold: number, onSale: boolean }>>}
 */
const getSeatsByTrail = async (trails) => {
  const rows = await PermitType.aggregate([
    { $match: { trailID: { $in: trails.map((trail) => trail._id) } } },
    {
      $group: {
        _id: '$trailID',
        capacity: { $sum: '$capacity' },
        sold: { $sum: '$currentReservations' },
        onSale: {
          $max: {
            $and: [
              { $gt: ['$sellingEndTime', new Date()] },
              { $lt: ['$currentReservations', '$capacity'] },
            ],
          },
        },
      },
    },
  ]);
  return new Map(rows.map(({ _id, ...seats }) => [_id.toString(), seats]));
};

/**
 * @function
 * @description - Adds to each trail whether it still has permits on sale (`permitsAvailable`: '1' or '0')
 * and the total revenue of its permits (`totalprice`). Revenue comes from Ordering (API composition)
 * and is null when Ordering can't be reached.
 * @param {object[]} trails - Trail documents.
 * @returns {Promise<object[]>} Plain trail objects with the extra fields.
 */
const addRevenueSummary = async (trails) => {
  const [seatsByTrail, revenueByTrail] = await Promise.all([
    getSeatsByTrail(trails),
    fetchRevenueByTrail(trails.map((trail) => trail.id)),
  ]);

  return trails.map((trail) => {
    const seats = seatsByTrail.get(trail.id);
    return {
      ...trail.toObject(),
      permitsAvailable: seats && seats.onSale ? '1' : '0',
      totalprice: revenueByTrail ? revenueByTrail.get(trail.id) || 0 : null,
    };
  });
};

/**
 * Sends all the ranger's trails as a CSV file.
 * @param {object} req
 * @param {object} res
 */
const sendTrailsCsv = async (req, res) => {
  const trails = await Trail.find({ rangerID: req.user._id })
    .select(['-rangerID'])
    .sort({ startDate: 1 });
  const seatsByTrail = await getSeatsByTrail(trails);

  const headers = [
    'Trail',
    'Date',
    'Status',
    'PermitTypes Sold',
    'PermitTypes Available',
  ];
  const rows = trails.map((trail) => {
    const seats = seatsByTrail.get(trail.id);
    return [
      trail.name,
      trail.startDate,
      trail.draft ? 'draft' : 'live',
      seats ? seats.sold : 0,
      seats ? seats.capacity - seats.sold : '0',
    ];
  });

  return sendCsv(res, 'YourTrails.csv', headers, rows);
};

/**
 * @function
 * @description - Returns the ranger's trails for Manage Trails, paginated and optionally filtered by `?time=past|future`.
 * With `?csv=true` all trails are exported as CSV instead.
 * @param {object} req  -The request object
 * @param {object} res  -The response object
 * @returns {object} - Returns the response object
 */
exports.getTrails = catchAsync(async (req, res) => {
  await Trail.makeDuePrivateTrailsPublic();

  if (req.query.csv === 'true') return sendTrailsCsv(req, res);

  const { skip, limit } = getPagination(req.query, 20);
  const filter = { rangerID: req.user._id };
  if (req.query.time === 'past') filter.endDate = { $lt: Date.now() };
  else if (req.query.time === 'future') filter.startDate = { $gt: Date.now() };

  const trails = await Trail.find(filter)
    .select(['-rangerID'])
    .skip(skip)
    .limit(limit)
    .sort({ startDate: 1 });

  return res.status(200).json({
    status: 'success',
    data: { trails: await addRevenueSummary(trails) },
  });
});

/**
 * @description -Returns one of the ranger's trails by its id.
 * @param {object} req -the request object
 * @param {object} res -the response object
 * @returns {object} -returns the res object
 */
exports.getTrail = catchAsync(async (req, res) => {
  await Trail.makeDuePrivateTrailsPublic();

  const trail = await Trail.findById(req.params.id);
  if (!trail) {
    return res.status(404).json({
      status: 'fail',
      message: 'No trail found with this id ',
    });
  }
  if (!trail.isManagedBy(req.user)) {
    return res.status(404).json({
      status: 'fail',
      message: 'You cannot access trails that are not yours ',
    });
  }

  res.status(200).json({
    status: 'success',
    data: trail,
  });
});

/**
 * @function
 * @description - Deletes a trail with its permit types and pass codes, and publishes catalog.trail.closed
 * so Ordering cancels the permits and notifies the hikers (choreography). Accessible only by the ranger.
 * Answers immediately: the permits are cancelled moments later, when Ordering processes the trail.
 * @param {object} req  -The request object
 * @param {object} res  -The response object
 * @returns {object} - Returns the response object
 */
exports.deleteTrail = catchAsync(async (req, res) => {
  const trail = await Trail.findById(req.params.id);
  if (!trail) {
    return res.status(404).json({
      status: 'fail',
      message: 'No trail found with this id ',
    });
  }
  if (!trail.isManagedBy(req.user)) {
    return res.status(401).json({
      status: 'fail',
      message: 'You cannot access trails that are not yours ',
    });
  }

  await withTransaction(async (session) => {
    await PermitType.deleteMany({ trailID: req.params.id }, { session });
    await PassCode.deleteMany({ trailID: req.params.id }, { session });
    await Trail.deleteOne({ _id: req.params.id }, { session });
    await publishTrailClosed(session, req.params.id);
  });

  res.status(200).json({
    status: 'success',
    message: 'Trail deleted successfully',
  });
});

/**
 * @function
 * @description -Returns all of a trail's permits for its ranger (paginated), without the on-sale time restrictions applied to hikers.
 * @param {object} req  -The request object
 * @param {object} res  -The response object
 * @returns {object} - Returns the response object
 */
exports.getTrailPermitTypesByRanger = catchAsync(async (req, res) => {
  const { skip, limit } = getPagination(req.query, 10);

  const trail = await Trail.findById(req.params.id);
  if (!trail) {
    return res.status(404).json({
      status: 'fail',
      message: 'invalid trail',
    });
  }
  if (!trail.isManagedBy(req.user)) {
    return res.status(404).json({
      status: 'fail',
      message: 'this permit type is not associated with this ranger',
    });
  }

  const permitTypes = await PermitType.find({ trailID: req.params.id })
    .skip(skip)
    .limit(limit);

  return res.status(200).json({
    status: 'success',
    data: { permitTypes },
  });
});
