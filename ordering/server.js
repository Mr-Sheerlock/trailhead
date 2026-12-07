const { startService } = require('@trailhead/common');
const createApp = require('./app');
const { subscribe } = require('./handlers');
const { startSagaWatchdog } = require('./saga/passCodePermitSaga');

startService({
  name: 'ordering',
  createApp,
  subscribe,
  // Compensates pass-code sagas left pending, e.g. by a restart mid-permit
  onStarted: () => startSagaWatchdog(),
}).catch((err) => {
  console.error('[ordering] failed to start', err);
  process.exit(1);
});
