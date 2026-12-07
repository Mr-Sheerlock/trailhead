const { startService } = require('@trailhead/common');
const createApp = require('./app');
const { subscribe } = require('./handlers');

startService({ name: 'catalog', createApp, subscribe }).catch((err) => {
  console.error('[catalog] failed to start', err);
  process.exit(1);
});
