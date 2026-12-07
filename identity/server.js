const { startService } = require('@trailhead/common');
const createApp = require('./app');

// Identity publishes events (identity.user.*) but doesn't consume any.
startService({ name: 'identity', createApp }).catch((err) => {
  console.error('[identity] failed to start', err);
  process.exit(1);
});
