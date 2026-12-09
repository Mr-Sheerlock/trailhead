const { startService } = require('@trailhead/common');
const createApp = require('./app');
const { subscribe } = require('./handlers');
const { startSagaWatchdog } = require('./saga/passCodePermitSaga');
const { startSagaOutcomeStream } = require('./saga/sagaOutcomes');

startService({
  name: 'ordering',
  createApp,
  subscribe,
  onStarted: () => {
    // Compensates pass-code sagas left pending, e.g. by a restart mid-permit
    const watchdog = startSagaWatchdog();
    // Wakes requests waiting for their saga's outcome
    const closeOutcomeStream = startSagaOutcomeStream();
    return async () => {
      clearInterval(watchdog);
      await closeOutcomeStream();
    };
  },
}).catch((err) => {
  console.error('[ordering] failed to start', err);
  process.exit(1);
});
