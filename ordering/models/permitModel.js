const mongoose = require('mongoose');
const validator = require('validator');
const nameSchema = require('./shared/nameModel');

/**
 * Permit lifecycle:
 * - CONFIRMED: seats are held and the permit stands.
 * - PENDING: seats are held while the pass-code saga waits for Catalog's answer.
 * - REJECTED: the saga failed (invalid pass code, usage limit, timeout); its seats were released.
 * - CANCELLED: the trail was deleted.
 * Only CONFIRMED permits count as revenue or appear in rangers' permit lists.
 */
const PERMIT_STATUSES = ['PENDING', 'CONFIRMED', 'REJECTED', 'CANCELLED'];

const permitSchema = new mongoose.Schema({
  // Hiker name
  name: nameSchema,
  prefix: {
    type: String,
    trim: true,
    enum: {
      values: ['Mr', 'Ms', 'Miss', 'Mrs'],
      message: '{VALUE} is not supported as a prefix',
    },
  },
  gender: {
    type: String,
    trim: true,
    required: [true, 'Gender type is required'],
    enum: {
      values: ['Male', 'Female'],
      message: '{VALUE} is not supported as a gender ',
    },
  },
  phoneNumber: {
    type: String,
    required: [true, 'Please provide your phone number'],
    validate: {
      validator: (val) => val.toString().length === 11,
      message: 'Phone number has to be 11 digits only',
    },
  },
  guestEmail: {
    type: String,
    trim: true,
    required: [true, 'Please enter your email address'],
    validate: [validator.isEmail, 'Provided Email address is not valid '],
  },
  homeAdress: String,
  shippingAdress: String,
  // Price of a single permit in this permit (after any pass code)
  price: {
    type: Number,
    required: [true, 'Permit must have a price'],
    min: 0,
  },
  purchasedOn: {
    type: Date,
    default: Date.now,
    validate: [validator.isDate, 'Must be right date format.'],
  },
  quantity: {
    type: Number,
    required: [true, 'Permit must have a quantity'],
    default: 1,
    min: [1, 'Cannot have quantity less than 1'],
  },
  // The hiker, or the ranger when the permit was made through add-hiker
  userID: {
    type: mongoose.Schema.ObjectId,
    required: [true, 'The booked seat must belong to user ID'],
  },
  permitTypeID: {
    type: mongoose.Schema.ObjectId,
    required: [true, 'The booked seat must belong to a permitType'],
  },
  trailID: {
    type: mongoose.Schema.ObjectId,
    required: [true, 'The booked permit must belong to a trail'],
  },
  status: {
    type: String,
    enum: PERMIT_STATUSES,
    default: 'CONFIRMED',
  },
  // Set on permits made with a pass code: the saga that confirms or rejects them
  sagaId: { type: String, index: true },
});

permitSchema.pre(/^find/, function (next) {
  this.select({
    __v: 0,
    'name._id': 0,
  });
  next();
});

const Permit = mongoose.model('Permit', permitSchema);
module.exports = Permit;
module.exports.PERMIT_STATUSES = PERMIT_STATUSES;
