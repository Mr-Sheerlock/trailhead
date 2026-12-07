const {
  catchAsync,
  AppError,
  filterObj,
  getPagination,
  csv: { parseCsv },
} = require('@trailhead/common');
const multer = require('multer');
const Trail = require('../models/trailModel');
const PassCode = require('../models/passCodeModel');

/**
 * The Controller responsible for handling requests relating to passcodes
 * @module Controllers/passCodeController
 */

// Fields a ranger may set on a pass code (`uses` is managed by the server)
const PASS_CODE_FIELDS = [
  'codeName',
  'limits',
  'percentage',
  'discountAmount',
  'discountOrPercentage',
];

const csvFilter = (req, file, cb) => {
  if (
    file.mimetype.includes('csv') ||
    file.mimetype === 'application/octet-stream' //for cross platform compatibility
  ) {
    cb(null, true);
  } else {
    cb(new AppError('Please upload only CSV file type.', 400), false);
  }
};

exports.uploadCSV = multer({
  storage: multer.memoryStorage(),
  fileFilter: csvFilter,
  // 5MB, one field (trailID) and one file
  limits: { fileSize: 5 * 10 ** 6, fields: 1, files: 1 },
});

/**
 * Finds the trail a pass code request is for and checks the user created it.
 * Sends the error response itself and returns null when the request can't proceed.
 * @param {object} req
 * @param {object} res
 * @param {number} notOwnerStatus - Status code to use when the user isn't the ranger.
 * @returns {Promise<object|null>} The trail.
 */
const findOwnTrail = async (req, res, notOwnerStatus) => {
  const trail = await Trail.findById(req.body.trailID).catch(() => null);
  if (!trail) {
    res.status(400).json({
      status: 'fail',
      message: 'No trail found with this id ',
    });
    return null;
  }
  if (!trail.isManagedBy(req.user)) {
    res.status(notOwnerStatus).json({
      status: 'fail',
      message: 'You cannot access trails that are not yours ',
    });
    return null;
  }
  return trail;
};

/**
 * @function
 * @description - Called by ranger to create a passcode for one of their trails.
 * @param {object} req  -The request object
 * @param {object} res  -The response object
 * @returns {object} - Returns the response object
 */
exports.createPassCode = catchAsync(async (req, res) => {
  const trail = await findOwnTrail(req, res, 404);
  if (!trail) return;

  await PassCode.create({
    ...filterObj(req.body, ...PASS_CODE_FIELDS),
    trailID: trail._id,
  });

  res.status(200).json({
    status: 'success',
    message: 'Pass code created successfully.',
  });
});

/**
 * @function
 * @description - Called by ranger to create passcodes in bulk from an uploaded CSV file (field `csvFile`).
 * The first row holds the field names. Either all the passcodes are created, or none are.
 * @param {object} req  -The request object
 * @param {object} res  -The response object
 * @returns {object} - Returns the response object
 */
exports.createPassCodeCSV = catchAsync(async (req, res) => {
  const trail = await findOwnTrail(req, res, 401);
  if (!trail) return;

  if (!req.file) {
    return res.status(400).send('Please upload a CSV file!');
  }

  // No need to check the CSV format: misplaced data fails the model validation
  const { headers, rows } = parseCsv(req.file.buffer);
  const passCodes = rows.map((row) => ({
    ...filterObj(
      Object.fromEntries(headers.map((header, i) => [header, row[i]])),
      ...PASS_CODE_FIELDS
    ),
    trailID: trail._id,
  }));

  const createdIDs = [];
  // Created one at a time so a failure can be rolled back
  // eslint-disable-next-line no-restricted-syntax
  for (const passCode of passCodes) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const created = await PassCode.create(passCode);
      createdIDs.push(created._id);
    } catch (err) {
      // eslint-disable-next-line no-await-in-loop
      await PassCode.deleteMany({ _id: { $in: createdIDs } });
      return res.status(400).json({
        status: 'fail',
        message: 'Error creating passcodes',
      });
    }
  }

  res.status(200).json({
    status: 'success',
    message: 'Pass codes created successfully.',
  });
});

/**
 * @function
 * @description - Called by ranger to get a certain trail's passcodes with pagination and limit
 * @param {object} req  -The request object
 * @param {object} res  -The response object
 * @returns {object} - Returns the response object
 */
exports.getTrailPassCodes = catchAsync(async (req, res) => {
  const { skip, limit } = getPagination(req.query, 20);
  const trailId = req.params.id;

  const trail = await Trail.findById(trailId);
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

  const passcodes = await PassCode.find({ trailID: trailId })
    .skip(skip)
    .limit(limit);

  return res.status(200).json({
    status: 'success',
    data: { passcodes },
  });
});
