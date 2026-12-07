const {
  catchAsync,
  AppError,
  filterObj,
  getPagination,
  db: { withTransaction },
} = require('@trailhead/common');
const PermitType = require('../models/permitTypeModel');
const Trail = require('../models/trailModel');
const { publishPermitTypeUpserted } = require('../catalogEvents');

/**
 * The Controller responsible for dealing with permit types
 * @module Controllers/permitTypeController
 */

/**
 * @function
 * @description -Creates a new permit type for a trail (given by `trailID` in the body). Accessible only by the trail's ranger.
 * @param {object} req  -The request object
 * @param {object} res  -The response object
 * @param {object} next -The next object for express middleware
 * @returns {object} - Returns the response object
 */
exports.createPermitType = catchAsync(async (req, res, next) => {
  const trail = await Trail.findById(req.body.trailID);
  if (!trail) return next(new AppError('No trail found with this id', 404));
  if (!trail.isManagedBy(req.user)) {
    return res.status(401).json({
      status: 'fail',
      message: 'You cannot access trails that are not yours ',
    });
  }

  await withTransaction(async (session) => {
    const [permitType] = await PermitType.create(
      [
        filterObj(
          req.body,
          'name',
          'trailID',
          'type',
          'price',
          'capacity',
          'sellingStartTime',
          'sellingEndTime'
        ),
      ],
      { session }
    );
    // Ordering creates the seat inventory for it from this trail
    await publishPermitTypeUpserted(session, permitType);
  });

  res.status(200).json({
    status: 'success',
    message: 'Permit type created successfully',
  });
});

/**
 * @function
 * @description -Returns the trail's permits that are currently on sale and not sold out. "Sold out" uses Catalog's copy of the reservation counts (kept current by Ordering's trails), so it can lag by a moment; Ordering makes the real check when permit.
 * @param {object} req  -The request object
 * @param {object} res  -The response object
 * @returns {object} - Returns the response object
 */
exports.getTrailPermitTypes = catchAsync(async (req, res) => {
  const { skip, limit } = getPagination(req.query, 20);
  const trailId = req.params.id;

  if (!(await Trail.exists({ _id: trailId }))) {
    return res.status(404).json({ status: 'fail', message: 'invalid trailID' });
  }

  const now = Date.now();
  const permitTypes = await PermitType.find({
    trailID: trailId,
    sellingStartTime: { $lte: now },
    sellingEndTime: { $gt: now },
    $expr: { $lt: ['$currentReservations', '$capacity'] },
  })
    .skip(skip)
    .limit(limit);

  res.status(200).json({
    status: 'success',
    data: { permitTypes },
  });
});

/**
@function
@description Edits a permitType. Accessible only by the ranger of the permit's trail.
@async
@param {object} req - Express request object.
@param {object} res - Express response object.
*/
exports.editPermitType = catchAsync(async (req, res) => {
  const filteredBody = filterObj(
    req.body,
    'capacity',
    'sellingEndTime',
    'sellingStartTime',
    'name',
    'price',
    'type'
  );

  const permitType = await PermitType.findById(req.params.id);
  if (!permitType) {
    return res.status(404).json({
      status: 'fail',
      message: "Couldn't find permit with this id",
    });
  }

  const trail = await Trail.findById(permitType.trailID);
  if (!trail || !trail.isManagedBy(req.user)) {
    return res.status(401).json({
      status: 'fail',
      message: 'You are not authorized to edit this permit type',
    });
  }

  // currentReservations is not editable: seat reservations are owned by Ordering
  permitType.set(filteredBody);
  await withTransaction(async (session) => {
    await permitType.save({ session });
    await publishPermitTypeUpserted(session, permitType);
  });

  res.status(200).json({
    status: 'success',
    data: { permitType },
  });
});
