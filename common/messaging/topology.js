/**
 * Every message type in the system, and which exchange carries it.
 *
 * - Events ("this happened") go to a topic exchange: any number of services may subscribe.
 * - Commands and replies ("please do this" / "here is the result") go to a direct exchange:
 *   each one has exactly one intended receiver.
 *
 * A message's type is also its routing key.
 */
const EVENTS_EXCHANGE = 'trailhead.events';
const COMMANDS_EXCHANGE = 'trailhead.commands';

const MessageTypes = Object.freeze({
  // Identity -> everyone (keeps the services' user copies up to date)
  USER_REGISTERED: 'identity.user.registered',
  USER_UPDATED: 'identity.user.updated',
  USER_DELETED: 'identity.user.deleted',

  // Catalog -> Ordering
  TRAIL_UPSERTED: 'catalog.trail.upserted',
  TRAIL_CLOSED: 'catalog.trail.closed',
  PERMIT_TYPE_UPSERTED: 'catalog.permittype.upserted',

  // Ordering -> Catalog (display of availability) and Ordering itself (emails)
  INVENTORY_CHANGED: 'ordering.inventory.changed',
  PERMIT_CONFIRMED: 'ordering.permit.confirmed',
  PERMIT_CANCELLED: 'ordering.permit.cancelled',

  // Saga commands (Ordering -> Catalog) and replies (Catalog -> Ordering)
  RESERVE_PASS_CODE: 'catalog.passcode.reserve',
  RELEASE_PASS_CODE: 'catalog.passcode.release',
  SAGA_REPLY: 'ordering.saga.reply',
});

const COMMAND_TYPES = new Set([
  MessageTypes.RESERVE_PASS_CODE,
  MessageTypes.RELEASE_PASS_CODE,
  MessageTypes.SAGA_REPLY,
]);

/** The exchange a message type (or a binding pattern such as "identity.user.*") belongs to. */
const exchangeFor = (typeOrPattern) =>
  COMMAND_TYPES.has(typeOrPattern) ? COMMANDS_EXCHANGE : EVENTS_EXCHANGE;

/**
 * Every queue in the system and the message types routed to it: one queue per consuming service.
 *
 * Each service declares ALL of these when it connects, not just its own. RabbitMQ drops messages that no
 * queue is bound to, so if Catalog's queue only appeared when Catalog first started, users who signed up
 * before that would never reach Catalog. Declaring the whole topology up front means a queue exists (and
 * collects messages) whichever service starts first.
 */
const QUEUES = Object.freeze({
  catalog: [
    MessageTypes.USER_REGISTERED,
    MessageTypes.USER_UPDATED,
    MessageTypes.USER_DELETED,
    MessageTypes.INVENTORY_CHANGED,
    MessageTypes.RESERVE_PASS_CODE,
    MessageTypes.RELEASE_PASS_CODE,
  ],
  ordering: [
    MessageTypes.USER_REGISTERED,
    MessageTypes.USER_UPDATED,
    MessageTypes.USER_DELETED,
    MessageTypes.TRAIL_UPSERTED,
    MessageTypes.TRAIL_CLOSED,
    MessageTypes.PERMIT_TYPE_UPSERTED,
    MessageTypes.SAGA_REPLY,
    // Ordering consumes its own event to send the permit email asynchronously
    MessageTypes.PERMIT_CONFIRMED,
  ],
});

module.exports = {
  EVENTS_EXCHANGE,
  COMMANDS_EXCHANGE,
  MessageTypes,
  QUEUES,
  exchangeFor,
};
