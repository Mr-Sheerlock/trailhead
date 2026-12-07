/** @module module:Utils */
const nodemailer = require('nodemailer');
const sgMail = require('@sendgrid/mail');

const DEFAULT_SENDER = 'Trailhead Permits <permits@trailhead.example>';

/**
 * @function sendEmail
 * @description Sends an email through the transport chosen by EMAIL_TRANSPORT:
 *   - "smtp": any SMTP server (EMAIL_HOST / EMAIL_PORT, optional EMAIL_USERNAME / EMAIL_PASSWORD).
 *     docker-compose points this at Mailpit, a local inbox with a web UI on :8025.
 *   - "sendgrid": SendGrid (SENDGRID_API_KEY, SENDGRID_VERIFIED_EMAIL).
 *   - anything else / unset: no email is sent.
 * @param {object} options
 * @param {string} options.email - Recipient address.
 * @param {string} options.subject - Email subject.
 * @param {string} [options.message] - Plain-text body.
 * @param {string} [options.html] - HTML body.
 */
const sendEmail = async ({ email, subject, message, html }) => {
  const content = { to: email, subject };
  if (message !== undefined) content.text = message;
  if (html !== undefined) content.html = html;

  if (process.env.EMAIL_TRANSPORT === 'smtp') {
    const transporter = nodemailer.createTransport({
      host: process.env.EMAIL_HOST,
      port: Number(process.env.EMAIL_PORT),
      // Fail fast if the mail server is down, instead of holding the request for minutes
      connectionTimeout: 5000,
      greetingTimeout: 5000,
      socketTimeout: 10000,
      auth: process.env.EMAIL_USERNAME
        ? { user: process.env.EMAIL_USERNAME, pass: process.env.EMAIL_PASSWORD }
        : undefined,
    });
    await transporter.sendMail({ from: DEFAULT_SENDER, ...content });
  } else if (process.env.EMAIL_TRANSPORT === 'sendgrid') {
    sgMail.setApiKey(process.env.SENDGRID_API_KEY);
    await sgMail.send({
      from: process.env.SENDGRID_VERIFIED_EMAIL,
      ...content,
    });
  }
};

module.exports = sendEmail;
