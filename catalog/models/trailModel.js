const { hashToken } = require('@trailhead/common');
const mongoose = require('mongoose');
const validator = require('validator');
const locationSchema = require('./shared/locationModel');

const DEFAULT_COORDINATES = [-119.5383, 37.7456]; // [longitude, latitude]

const trailSchema = new mongoose.Schema({
  // ---------------------------- Basic info ----------------------------
  name: {
    type: String,
    required: [true, 'A trail must have a name.'],
    trim: true,
    maxlength: [40, 'A trail name must be at most 40 characters'],
    minlength: [1, 'A trail name must be at least 1 character'],
  },
  startDate: {
    type: Date,
    required: [true, 'A trail must have a start date.'],
    validate: [validator.isDate, 'Must be right date format.'],
  },
  endDate: {
    type: Date,
    required: [true, 'A trail must have an end date.'],
    validate: [validator.isDate, 'Must be right date format.'],
  },
  img_url: {
    type: String,
    default: '',
    validate: [
      // An empty string means "no image"
      (val) => val.length === 0 || validator.isURL(val),
      'The image URL must be valid.',
    ],
  },
  location: {
    type: locationSchema,
  },
  locationName: {
    type: String,
    required: true,
    maxlength: [100, 'A location name must have no more than 100 characters'],
    minlength: [1, 'A location name must have at least 1 character'],
    default: 'Yosemite Valley Visitor Center',
  },
  category: {
    type: String,
    enum: {
      values: ['Day hike', 'Backcountry', 'Campsite'],
      message: '{VALUE} is not supported in trail categories',
    },
    required: [true, 'A trail must have a category.'],
  },
  // ------------------------- End of basic info -------------------------
  description: {
    type: String,
    trim: true,
    maxlength: [400, 'A trail description must be at most 400 characters'],
  },
  tags: {
    type: [
      {
        type: String,
        trim: true,
        maxlength: [79, 'A tag must be at most 79 characters'],
      },
    ],
    default: [],
  },
  virtual: {
    type: Boolean,
  },
  draft: {
    type: Boolean,
    default: true,
    required: true,
  },
  goPublicDate: {
    type: Date,
    validate: [validator.isDate, 'Must be right date format.'],
  },
  // Stored as a SHA-256 hash (see the pre-save hook below)
  password: {
    type: String,
    minlength: 8,
    default: null,
  },
  privacy: {
    type: Boolean,
    default: false,
    required: true,
  },
  permitsIssued: {
    type: Number,
    min: [0, 'PermitTypes Sold can not be lower than zero.'],
    default: 0,
  },
  rangerID: {
    type: mongoose.Schema.ObjectId,
    ref: 'User',
  },
});
trailSchema.index({ location: '2dsphere' });

/**
 * Hashes a plain-text trail password the same way it is stored.
 * @param {string} password
 * @returns {string}
 */
trailSchema.statics.hashPassword = hashToken;

/**
 * Makes private trails public once their goPublicDate has passed.
 * @returns {Promise<object>} The update result.
 */
trailSchema.statics.makeDuePrivateTrailsPublic = function () {
  return this.updateMany(
    { privacy: true, goPublicDate: { $lte: Date.now() } },
    { privacy: false }
  );
};

/**
 * Whether the given user created this trail.
 * @param {object} user - A user document (or anything with an `_id`).
 * @returns {boolean}
 */
trailSchema.methods.isManagedBy = function (user) {
  return Boolean(this.rangerID && user && this.rangerID.equals(user._id));
};

trailSchema.pre('save', function (next) {
  if (this.isNew && !this.location) {
    this.location = { coordinates: DEFAULT_COORDINATES };
  }
  // Only hash a newly set password, otherwise every save would re-hash the stored hash
  if (this.isModified('password') && this.password) {
    this.password = hashToken(this.password);
  }
  next();
});

trailSchema.pre(/^find/, function (next) {
  this.select({
    __v: 0,
    'location.type': 0,
    'location._id': 0,
  });
  next();
});

const Trail = mongoose.model('Trail', trailSchema);

module.exports = Trail;
