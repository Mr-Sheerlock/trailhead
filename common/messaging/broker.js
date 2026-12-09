const { EventEmitter } = require('events');
const amqp = require('amqplib');
const {
  EVENTS_EXCHANGE,
  COMMANDS_EXCHANGE,
  QUEUES,
  exchangeFor,
} = require('./topology');

const RECONNECT_DELAY_MS = 2000;
// Part of the topology (every service declares every retry queue, and RabbitMQ rejects re-declaring a
// queue with different arguments), so it is a constant rather than per-service configuration.
const RETRY_DELAY_MS = 2000;
const MAX_ATTEMPTS = Number(process.env.MESSAGE_MAX_ATTEMPTS) || 5;

const sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * A RabbitMQ connection that survives broker restarts.
 *
 * - Publishing uses a confirm channel: `publish` only resolves once RabbitMQ has stored the message.
 * - On connect it declares the whole topology (QUEUES in topology.js): every service queue with its
 *   bindings, a retry queue (failed messages wait there, then go back to the main queue) and a dead-letter
 *   queue (messages that kept failing, kept for inspection).
 * - If the connection drops, it reconnects and resumes consuming. While disconnected, `publish` throws,
 *   so the outbox relay keeps the messages; it publishes them on the 'connected' event, emitted on every
 *   (re)connection.
 */
class Broker extends EventEmitter {
  constructor(url, serviceName) {
    super();
    this.url = url;
    this.serviceName = serviceName;
    this.connection = null;
    this.publishChannel = null;
    this.subscriptions = [];
  }

  get connected() {
    return Boolean(this.publishChannel);
  }

  /** Connects, retrying until RabbitMQ is reachable. */
  async connect() {
    for (;;) {
      try {
        // eslint-disable-next-line no-await-in-loop
        await this.setup();
        return;
      } catch (err) {
        console.error(`[broker] cannot connect (${err.message}), retrying`);
        // eslint-disable-next-line no-await-in-loop
        await sleep(RECONNECT_DELAY_MS);
      }
    }
  }

  async setup() {
    const connection = await amqp.connect(this.url);
    connection.on('error', (err) =>
      console.error('[broker] connection error:', err.message)
    );
    connection.on('close', () => {
      console.error('[broker] connection closed, reconnecting');
      this.connection = null;
      this.publishChannel = null;
      setTimeout(() => this.connect(), RECONNECT_DELAY_MS);
    });

    const channel = await connection.createConfirmChannel();
    await channel.assertExchange(EVENTS_EXCHANGE, 'topic', { durable: true });
    await channel.assertExchange(COMMANDS_EXCHANGE, 'direct', {
      durable: true,
    });
    await Broker.assertQueues(channel);

    this.connection = connection;
    this.publishChannel = channel;
    // eslint-disable-next-line no-restricted-syntax
    for (const subscription of this.subscriptions) {
      // eslint-disable-next-line no-await-in-loop
      await this.startConsuming(subscription);
    }
    console.log('[broker] connected');
    this.emit('connected');
  }

  /** Declares every queue in the topology, with its bindings, retry queue and dead-letter queue. */
  static async assertQueues(channel) {
    // eslint-disable-next-line no-restricted-syntax
    for (const [queue, types] of Object.entries(QUEUES)) {
      // eslint-disable-next-line no-await-in-loop
      await channel.assertQueue(queue, { durable: true });
      // Messages wait here for RETRY_DELAY_MS, then RabbitMQ moves them back to the main queue
      // eslint-disable-next-line no-await-in-loop
      await channel.assertQueue(`${queue}.retry`, {
        durable: true,
        arguments: {
          'x-message-ttl': RETRY_DELAY_MS,
          'x-dead-letter-exchange': '',
          'x-dead-letter-routing-key': queue,
        },
      });
      // eslint-disable-next-line no-await-in-loop
      await channel.assertQueue(`${queue}.dlq`, { durable: true });
      // eslint-disable-next-line no-restricted-syntax
      for (const type of types) {
        // eslint-disable-next-line no-await-in-loop
        await channel.bindQueue(queue, exchangeFor(type), type);
      }
    }
  }

  /**
   * Publishes a message (see outbox.js for the envelope) and waits for RabbitMQ to confirm it.
   * @param {object} message
   */
  async publish(message) {
    if (!this.publishChannel) throw new Error('Not connected to RabbitMQ');
    const channel = this.publishChannel;
    await new Promise((resolve, reject) => {
      channel.publish(
        exchangeFor(message.type),
        message.type,
        Buffer.from(JSON.stringify(message)),
        {
          persistent: true,
          contentType: 'application/json',
          messageId: message.messageId,
          correlationId: message.correlationId,
          type: message.type,
        },
        (err) => (err ? reject(err) : resolve())
      );
    });
  }

  /**
   * Consumes this service's queue (declared in topology.js). Messages are handled one at a time, in order.
   * @param {string} queue - Queue name, e.g. "ordering".
   * @param {(message: object) => Promise<void>} handler - Throw to have the message retried.
   */
  async subscribe(queue, handler) {
    if (!QUEUES[queue]) {
      throw new Error(`Unknown queue "${queue}": declare it in topology.js`);
    }
    const subscription = { queue, handler };
    this.subscriptions.push(subscription);
    if (this.connection) await this.startConsuming(subscription);
  }

  async startConsuming({ queue, handler }) {
    const channel = await this.connection.createChannel();
    const retryQueue = `${queue}.retry`;
    const deadLetterQueue = `${queue}.dlq`;

    await channel.prefetch(1);
    await channel.consume(queue, async (delivery) => {
      if (!delivery) return;
      const attempts = (delivery.properties.headers || {})['x-attempts'] || 0;
      let message;
      try {
        message = JSON.parse(delivery.content.toString());
        await handler(message);
      } catch (err) {
        const nextAttempt = attempts + 1;
        const target =
          nextAttempt < MAX_ATTEMPTS ? retryQueue : deadLetterQueue;
        console.error(
          `[broker] ${queue}: ${
            message ? message.type : 'unparseable message'
          } failed (attempt ${nextAttempt}/${MAX_ATTEMPTS}), sending to ${target}: ${
            err.message
          }`
        );
        channel.sendToQueue(target, delivery.content, {
          ...delivery.properties,
          headers: {
            ...delivery.properties.headers,
            'x-attempts': nextAttempt,
            'x-last-error': err.message,
          },
        });
      }
      channel.ack(delivery);
    });
    console.log(`[broker] consuming ${queue} (${QUEUES[queue].join(', ')})`);
  }

  async close() {
    if (this.connection) {
      this.connection.removeAllListeners('close');
      await this.connection.close();
    }
  }
}

module.exports = Broker;
