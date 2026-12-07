const mongoose = require('mongoose');
const { catchAsync, getPagination } = require('@trailhead/common');
const Permit = require('../models/permitModel');
const Inventory = require('../models/inventoryModel');
const TrailCopy = require('../models/trailCopyModel');

// Share of gross revenue kept by the platform
const PLATFORM_FEE_RATE = 0.225;

/** Revenue of confirmed permits, per trail. */
const revenueByTrail = (trailIds) =>
  Permit.aggregate([
    {
      $match: {
        trailID: { $in: trailIds.map((id) => new mongoose.Types.ObjectId(id)) },
        status: 'CONFIRMED',
      },
    },
    {
      $group: {
        _id: '$trailID',
        total: { $sum: { $multiply: ['$price', '$quantity'] } },
      },
    },
  ]);

/**
 * @function
 * @description -Returns the trail's permit types (paginated) for its ranger. With `?netrevenue=true` it also
 * returns the gross and net revenue over the trail's confirmed permits.
 */
exports.getTrailRevenue = catchAsync(async (req, res) => {
  const { skip, limit } = getPagination(req.query, 10);

  const trail = mongoose.isValidObjectId(req.params.id)
    ? await TrailCopy.findLive(req.params.id)
    : null;
  if (!trail || !trail.isManagedBy(req.user)) {
    return res.status(404).json({
      status: 'fail',
      message: 'Invalid trail or ranger',
    });
  }

  const revenueByType = await Inventory.find({ trailID: trail._id })
    .select(Inventory.PUBLIC_FIELDS)
    .skip(skip)
    .limit(limit);

  if (!req.query.netrevenue) {
    return res.status(200).json({
      status: 'success',
      data: { revenueByType },
    });
  }

  if (!(await Inventory.exists({ trailID: trail._id }))) {
    return res.status(404).json({
      status: 'fail',
      message: 'No permits found for this trail',
    });
  }

  const [revenue] = await revenueByTrail([trail.id]);
  const totalGrossRevenue = revenue ? revenue.total : 0;

  return res.status(200).json({
    status: 'success',
    data: {
      totalGrossRevenue,
      totalNetRevenue: totalGrossRevenue * (1 - PLATFORM_FEE_RATE),
      revenueByType,
    },
  });
});

/**
 * @function
 * @description -Internal API for Catalog's ranger dashboard (API composition): revenue per trail.
 * GET /internal/revenue-summary?trailIds=a,b,c -> { data: { revenue: { a: 300, b: 0 } } }
 * Only reachable inside the Docker network: the gateway never routes /internal.
 */
exports.getRevenueSummary = catchAsync(async (req, res) => {
  const trailIds = String(req.query.trailIds || '')
    .split(',')
    .filter((id) => mongoose.isValidObjectId(id));

  const rows = trailIds.length ? await revenueByTrail(trailIds) : [];
  const revenue = Object.fromEntries(
    trailIds
      .map((id) => [id, 0])
      .concat(rows.map(({ _id, total }) => [String(_id), total]))
  );

  res.status(200).json({ status: 'success', data: { revenue } });
});
