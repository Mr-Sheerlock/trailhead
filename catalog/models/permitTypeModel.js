const mongoose = require('mongoose');
const validator = require('validator');

const MAX_CAPACITY = 10000000;

const isInFuture = (value) => new Date(value) > new Date();

const permitTypeSchema = new mongoose.Schema({
  name: {
    type: String,
    required: [true, 'Please provide a permit name'],
    minlength: [1, 'PermitType name can not be less than 1 character.'],
    maxlength: [30, 'PermitType name can not be more than 30 characters long.'],
  },
  type: {
    type: String,
    required: [true, 'Please specify the permit type'],
    enum: {
      values: ['Overnight', 'Day use'],
      message: '{VALUE} is not supported',
    },
  },
  price: {
    type: Number,
    required: [true, 'A permit must have a price'],
    min: 0,
  },
  capacity: {
    type: Number,
    required: [true, 'Please specify permit capacity'],
    max: [MAX_CAPACITY, 'Maximum Conceivable capacity reached'],
    min: [1, 'Minimum enumerable capacity should be greater than 0'],
    default: 1,
    validate: {
      validator: function (val) {
        return val >= this.currentReservations;
      },
      message: 'Capacity is below the current reservations',
    },
  },
  sellingStartTime: {
    type: Date,
    required: [true, 'Please provide a selling start date'],
    validate: [
      {
        validator: validator.isDate,
        message: 'Date must be in the right date format.',
      },
      {
        validator: isInFuture,
        message: 'Date must be in the future',
      },
      {
        validator: function (value) {
          return value < this.sellingEndTime;
        },
        message: 'Start selling date must be before end selling date',
      },
    ],
  },
  sellingEndTime: {
    type: Date,
    required: [true, 'Please provide a selling end date'],
    validate: [
      {
        validator: validator.isDate,
        message: 'Must be right date format.',
      },
      {
        validator: isInFuture,
        message: 'Date must be in the future',
      },
      {
        validator: function (value) {
          return value > this.sellingStartTime;
        },
        message: 'End selling date must be after start selling date',
      },
    ],
  },
  // Catalog's COPY of the seats reserved in Ordering (the owner of seat inventory), updated from
  // ordering.inventory.changed events. Used for display only; Ordering makes the real check when permit.
  currentReservations: {
    type: Number,
    default: 0,
    max: [MAX_CAPACITY, 'Maximum Conceivable capacity reached'],
    validate: {
      validator: function (val) {
        return val <= this.capacity;
      },
      message: 'Current reservations exceeds the allowed capacity',
    },
  },
  // Version of the inventory snapshot above, so an older update never overwrites a newer one
  inventoryVersion: { type: Number, default: 0 },
  trailID: {
    type: mongoose.Schema.ObjectId,
    ref: 'Trail',
    required: [true, 'PermitType Type must belong to a trail.'],
  },
});

permitTypeSchema.pre(/^find/, function (next) {
  this.select({
    __v: 0,
  });
  next();
});

const PermitType = mongoose.model(
  'PermitType',
  permitTypeSchema,
  'permit_types'
);

module.exports = PermitType;
