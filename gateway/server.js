const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const { createProxyMiddleware } = require('http-proxy-middleware');
const buildRoutes = require('./routes');

const targets = {
  identity: process.env.IDENTITY_URL || 'http://identity:3000',
  catalog: process.env.CATALOG_URL || 'http://catalog:3000',
  ordering: process.env.ORDERING_URL || 'http://ordering:3000',
};
const routes = buildRoutes(targets);

const app = express();
app.enable('trust proxy');
app.use(cors());
app.use(helmet());

// One proxy per service. Bodies are not parsed here, so uploads stream straight through.
const proxies = Object.fromEntries(
  Object.entries(targets).map(([service, target]) => [
    service,
    createProxyMiddleware({
      target,
      // Keep the client's Host header, so services build correct links (e.g. in confirmation emails)
      changeOrigin: false,
      xfwd: true,
      proxyTimeout: 30000,
      on: {
        error: (err, req, res) => {
          console.error(`[gateway] ${service} unavailable: ${err.message}`);
          if (!res.headersSent) {
            res.writeHead(502, { 'Content-Type': 'application/json' });
          }
          res.end(
            JSON.stringify({
              status: 'error',
              message: `The ${service} service is unavailable. Please try again later.`,
            })
          );
        },
      },
    }),
  ])
);

// Health of the gateway and every service behind it
app.get('/health', async (req, res) => {
  const checks = await Promise.all(
    Object.entries(targets).map(async ([service, target]) => {
      try {
        const response = await fetch(`${target}/health`, {
          signal: AbortSignal.timeout(2000),
        });
        return [service, { ok: response.ok, ...(await response.json()) }];
      } catch (err) {
        return [service, { ok: false, error: err.message }];
      }
    })
  );
  const services = Object.fromEntries(checks);
  const healthy = Object.values(services).every((check) => check.ok);
  res.status(healthy ? 200 : 503).json({ gateway: 'ok', services });
});

app.use((req, res, next) => {
  const route = routes.find(({ pattern }) => pattern.test(req.path));
  if (!route) return next();
  return proxies[route.service](req, res, next);
});

app.all('*', (req, res) => {
  res.status(404).json({
    status: 'fail',
    message: `Can't find ${req.originalUrl} on this server!`,
  });
});

const port = Number(process.env.PORT) || 4000;
app.listen(port, () => {
  console.log(`[gateway] listening on port ${port}`);
  console.log(`[gateway] routing to ${JSON.stringify(targets)}`);
});
