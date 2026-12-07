const {
  catchAsync,
  AppError,
  filterObj,
  getPagination,
  db: { withTransaction },
} = require('@trailhead/common');
const multer = require('multer');
const { uploadBuffer } = require('@trailhead/common/utils/cloudinary');
const Trail = require('../models/trailModel');
const PermitType = require('../models/permitTypeModel');
const { publishTrailUpserted } = require('../catalogEvents');

/**
 * The Controller responsible for handling trail Requests
 * @module Controllers/trailController
 */

// Yosemite Valley Visitor Center, as [longitude, latitude]
const DEFAULT_COORDINATES = [-119.5383, 37.7456];
const SEARCH_RADIUS_METERS = 50 * 1000;

// Fields that are never shown to the public
const PUBLIC_TRAIL_PROJECTION = {
  rangerID: 0,
  permitsIssued: 0,
  password: 0,
  draft: 0,
  goPublicDate: 0,
};

// Accepts either an array (JSON bodies) or a comma-separated string (multipart forms)
const toList = (value) =>
  (Array.isArray(value) ? value : String(value).split(','))
    .map((item) => String(item).trim())
    .filter(Boolean);

//////////////////////////////// Multer ////////////////////////////////
const imageFilter = (req, file, callback) => {
  if (
    file.mimetype.startsWith('image') ||
    file.mimetype === 'application/octet-stream' //for cross platform compatibility
  ) {
    callback(null, true);
  } else {
    callback(
      new AppError('Not an image please upload only images', 400),
      false
    );
  }
};
const upload = multer({
  storage: multer.memoryStorage(),
  fileFilter: imageFilter,
});
exports.uploadTrailPhoto = upload.single('image');
////////////////////////////////////////////////////////////////////////

/**
 * Builds a query for published, public trails, newest first.
 * @param {object} filter - Extra conditions.
 * @param {{skip: number, limit: number}} pagination
 */
const findPublicTrails = (filter, { skip, limit }) =>
  Trail.find({ privacy: false, draft: false, ...filter })
    .select(PUBLIC_TRAIL_PROJECTION)
    .skip(skip)
    .limit(limit)
    .sort({ endDate: -1 });

const nearLocation = (coordinates) => ({
  $near: {
    $geometry: { type: 'Point', coordinates },
    $maxDistance: SEARCH_RADIUS_METERS,
  },
});

/**
 * Finds public trails near a location that still have free permits on sale.
 */
const findFreeTrails = (coordinates, { skip, limit }) => {
  const now = new Date();
  return Trail.aggregate([
    // $geoNear must be the first stage
    {
      $geoNear: {
        near: { type: 'Point', coordinates },
        includeLocs: 'location',
        maxDistance: SEARCH_RADIUS_METERS,
        distanceField: 'distance',
        spherical: true,
      },
    },
    { $match: { privacy: false, draft: false } },
    // Attach the free permits that are currently on sale and not sold out
    {
      $lookup: {
        from: 'permitTypes',
        localField: '_id',
        foreignField: 'trailID',
        as: 'permitTypes',
        pipeline: [
          {
            $match: {
              price: 0,
              sellingStartTime: { $lte: now },
              sellingEndTime: { $gte: now },
              $expr: { $lt: ['$currentReservations', '$capacity'] },
            },
          },
        ],
      },
    },
    { $match: { permitTypes: { $ne: [] } } },
    { $project: { ...PUBLIC_TRAIL_PROJECTION, permitTypes: 0 } },
  ])
    .skip(skip)
    .limit(limit);
};

/**
 * @function
 * @description - Called by client to get all trails in the main page or filter them according to Category and Time. The function also handles pagination and geoquery.
 * Only one filter is applied, in this order of priority: category, date range, free, virtual.
 * @param {object} req  -The request object
 * @param {object} res  -The response object
 * @returns {object} - Returns the response object
 */
exports.getTrails = catchAsync(async (req, res) => {
  await Trail.makeDuePrivateTrailsPublic();

  const pagination = getPagination(req.query, 20);
  const coordinates = req.query.location
    ? req.query.location.split(',').map(Number) // "longitude,latitude"
    : DEFAULT_COORDINATES;
  const { category, startDate, endDate, free, virtual } = req.query;

  let trails;
  if (category) {
    trails = await findPublicTrails(
      { category, location: nearLocation(coordinates) },
      pagination
    );
  } else if (startDate && endDate) {
    // Works with both ISO and UTC formats; other formats are not checked
    trails = await findPublicTrails(
      {
        $or: [
          // The trail starts or ends within the range
          { startDate: { $gte: startDate, $lte: endDate } },
          { endDate: { $gte: startDate, $lte: endDate } },
          // The range lies within the trail's time limits
          { startDate: { $lte: startDate }, endDate: { $gte: endDate } },
        ],
        location: nearLocation(coordinates),
      },
      pagination
    );
  } else if (free) {
    trails = await findFreeTrails(coordinates, pagination);
  } else if (virtual) {
    // Virtual trails are exempt from the location restriction
    trails = await findPublicTrails({ virtual: true }, pagination);
  } else {
    trails = await findPublicTrails(
      { location: nearLocation(coordinates) },
      pagination
    );
  }

  return res.status(200).json({
    status: 'success',
    data: { trails },
  });
});

/**
 * @function
 * @description -The Ranger calls this function to create a new trail. The trail image (if any) is uploaded to Cloudinary and its URL is stored with the trail.
 * @param {object} req -the request object
 * @param {object} res -the response object
 * @returns {object} -returns the res object
 */
exports.createTrail = catchAsync(async (req, res) => {
  const {
    name,
    startDate,
    endDate,
    locationName,
    category,
    privacy,
    password,
    tags,
    location,
  } = req.body;

  let imgURL = '';
  if (req.file) {
    const uploadResult = await uploadBuffer(req.file.buffer, {
      folder: 'trails',
    });
    imgURL = uploadResult.secure_url;
  }

  try {
    const trail = await withTransaction(async (session) => {
      const [created] = await Trail.create(
        [
          {
            name,
            privacy,
            password,
            category,
            rangerID: req.user.id,
            img_url: imgURL,
            startDate,
            endDate,
            locationName,
            tags: tags ? toList(tags) : undefined,
            // "longitude,latitude"; the model applies a default when omitted
            location: location ? { coordinates: toList(location) } : undefined,
          },
        ],
        { session }
      );
      await publishTrailUpserted(session, created);
      return created;
    });

    return res.status(200).json({
      status: 'success',
      data: { trail },
    });
  } catch (err) {
    if (err.name !== 'ValidationError') throw err;
    return res.status(400).json({
      status: 'fail',
      message: err.message,
    });
  }
});

/**
 * @function
 * @description -Returns a published trail by its id. Password-protected private trails require getTrailWithPassword instead.
 * @param {object} req -the request object
 * @param {object} res -the response object
 * @returns {object} -returns the res object
 */
exports.getTrail = catchAsync(async (req, res) => {
  await Trail.makeDuePrivateTrailsPublic();

  // These fields are not hidden in the find middleware because some
  // queries (e.g. the ranger's) need them.
  const trail = await Trail.findById(req.params.id).select({
    rangerID: 0,
    permitsIssued: 0,
    draft: 0,
    goPublicDate: 0,
  });
  if (!trail) {
    return res.status(404).json({
      status: 'fail',
      message: 'No such trail found with id',
    });
  }
  if (trail.privacy && trail.password) {
    return res.status(401).json({
      status: 'Unauthorized',
      message: 'You must enter the trail password',
    });
  }

  const { privacy, password, ...publicTrail } = trail.toObject();
  return res.status(200).json({
    status: 'success',
    data: publicTrail,
  });
});

/**
 * @function
 * @description -Returns a password-protected trail if the given password is correct.
 * @param {object} req -the request object
 * @param {object} res -the response object
 * @returns {object} -returns the res object
 */
exports.getTrailWithPassword = catchAsync(async (req, res) => {
  if (!req.body.password) {
    return res.status(400).json({
      status: 'fail',
      message: 'Please provide the trail password',
    });
  }

  const trail = await Trail.findById(req.params.id).select({
    rangerID: 0,
    permitsIssued: 0,
    privacy: 0,
    draft: 0,
    goPublicDate: 0,
  });
  if (!trail) {
    return res.status(404).json({
      status: 'fail',
      message: 'No such trail found with id',
    });
  }
  if (trail.password !== Trail.hashPassword(req.body.password)) {
    return res.status(404).json({
      status: 'fail',
      message: 'Invalid password',
    });
  }

  trail.password = undefined;
  return res.status(200).json({
    status: 'success',
    data: trail,
  });
});

/**
 * @description -Lets the trail's ranger edit a whitelisted set of fields. Publishing (draft: false) requires the trail to have permit types, and a published trail can't go back to being a draft.
 * @param {object} req -The request object
 * @param {object} res -The response object
 * @returns {object} -returns the response object
 */
exports.editTrail = catchAsync(async (req, res) => {
  const filteredBody = filterObj(
    req.body,
    'description',
    'tags',
    'privacy',
    'goPublicDate',
    'draft',
    'password'
  );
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
      message: 'You cannot edit trails that are not yours ',
    });
  }
  if (filteredBody.draft === false) {
    const hasPermitTypes = await PermitType.exists({ trailID: req.params.id });
    if (!hasPermitTypes) {
      return res.status(400).json({
        status: 'fail',
        message: 'You cannot publish a trail if it has no permit types ',
      });
    }
  }
  // A published trail can't be set back to being a draft
  if (trail.draft === false) filteredBody.draft = false;

  trail.set(filteredBody);
  await withTransaction(async (session) => {
    await trail.save({ session });
    await publishTrailUpserted(session, trail);
  });

  trail.password = undefined;
  return res.status(200).json({
    status: 'success',
    data: trail,
  });
});
