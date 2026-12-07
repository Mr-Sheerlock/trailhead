const QRCode = require('qrcode');
const {
  sendEmail,
  handleSideEffectOnce,
  MessageTypes,
} = require('@trailhead/common');

const QR_CODE_OPTIONS = {
  errorCorrectionLevel: 'H',
  type: 'image/jpeg',
  quality: 0.3,
  margin: 1,
};

const cloudinaryConfigured = () =>
  process.env.CLOUD_NAME && process.env.CLOUD_NAME !== 'not-configured';

/**
 * Hosts the QR code on Cloudinary when it's configured; otherwise embeds it in the email itself
 * (fine for Mailpit; some real mail clients block embedded images).
 */
const getQrCodeImageUrl = async (dataURI) => {
  if (!cloudinaryConfigured()) return dataURI;
  // eslint-disable-next-line global-require
  const { cloudinary } = require('@trailhead/common/utils/cloudinary');
  const { secure_url: url } = await cloudinary.uploader.upload(dataURI, {
    folder: 'QRCodes',
  });
  return url;
};

/**
 * ordering.permit.confirmed: emails the guest a QR code linking to the trail page.
 *
 * Runs asynchronously from the permit request (Ordering consumes its own event), so a slow or failing
 * mail server never delays or fails a permit; failed sends are retried by the broker. An email can't be
 * rolled back, so this is "at least once": a crash right after sending may send it twice.
 */
const sendPermitEmail = (message) =>
  handleSideEffectOnce('permit-email', message, async () => {
    const { trailID, guestEmail, source } = message.payload;
    // Permits added by a ranger (add-hiker) get an in-app notification instead
    if (source !== 'purchase') return;

    const trailURL = `${
      process.env.FRONTEND_URL || 'https://trailhead.example'
    }/trails/${trailID}`;
    const dataURI = await QRCode.toDataURL(trailURL, QR_CODE_OPTIONS);
    const qrCodeURL = await getQrCodeImageUrl(dataURI);

    await sendEmail({
      email: guestEmail,
      subject: 'Trail reservation',
      html: `<!DOCTYPE html>
        <p>You Successfully booked the permits you ordered.</p>
        <p>To access trail page kindly, scan the attached QR code.</p>
        <p>Here is your QR code:</p><img src="${qrCodeURL}">
        <p>Thanks.</p>
        <p>Trailhead team.</p>`,
    });
  });

module.exports = {
  [MessageTypes.PERMIT_CONFIRMED]: sendPermitEmail,
};
