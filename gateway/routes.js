/**
 * Which service handles which part of the public API.
 * First match wins, so more specific rules come first: /trails/:id/permits and /trails/:id/revenue belong
 * to Ordering even though every other /trails URL belongs to Catalog.
 */
module.exports = (targets) => [
  {
    service: 'identity',
    target: targets.identity,
    pattern:
      /^\/api\/v1\/(signup|signup-confirm|login|logout|forgotpassword|resetpassword|updatepassword|oauth)(\/|$)/,
  },
  {
    service: 'ordering',
    target: targets.ordering,
    pattern: /^\/api\/v1\/(permits|notifications)(\/|$)/,
  },
  {
    service: 'ordering',
    target: targets.ordering,
    pattern: /^\/api\/v1\/trails\/[^/]+\/(permits|revenue)(\/|$)/,
  },
  {
    service: 'catalog',
    target: targets.catalog,
    pattern:
      /^\/api\/v1\/(trails|permit-types|passcodes|rangers\/trails)(\/|$)/,
  },
];
