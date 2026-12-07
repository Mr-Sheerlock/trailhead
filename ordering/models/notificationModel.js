const mongoose = require('mongoose');
const nameSchema = require('./shared/nameModel');

const notificationSchema = new mongoose.Schema({
  hikerID: {
    type: mongoose.Schema.ObjectId,
    ref: 'User',
    required: true,
  },
  hikerName: nameSchema,
  rangerName: nameSchema,
  trailName: {
    type: String,
    required: [true, 'A trail must have a name.'],
    trim: true,
    maxlength: [40, 'A trail name must be at most 40 characters'],
    minlength: [1, 'A trail name must be at least 1 character'],
  },
  // HIKER_ADDED: a ranger added you to their trail. TRAIL_CLOSED: a trail you're booked on was deleted.
  type: {
    type: String,
    enum: ['HIKER_ADDED', 'TRAIL_CLOSED'],
    default: 'HIKER_ADDED',
  },
});

notificationSchema.pre(/^find/, function (next) {
  this.select({
    __v: 0,
    hikerID: 0,
    'hikerName._id': 0,
    'rangerName._id': 0,
  });
  next();
});

const Notification = mongoose.model('Notification', notificationSchema);

module.exports = Notification;
