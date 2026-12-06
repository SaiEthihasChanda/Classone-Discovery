import cors from 'cors';
import express from 'express';
import { env } from './config/env.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';
import { apiRouter } from './routes/index.js';

export function createApp() {
  const app = express();
  // Behind Caddy (deploy/): read the visitor's address from X-Forwarded-For set by the local proxy only.
  app.set('trust proxy', 'loopback');

  app.use(
    cors({
      origin: env.corsOrigins,
      credentials: true,
      // The CSV export names its file in Content-Disposition; the page reads it cross-origin.
      exposedHeaders: ['Content-Disposition', 'X-Export-Truncated'],
    }),
  );
  // Campaign image uploads arrive as base64 JSON: this route alone may be larger.
  app.use('/api/campaigns/assets', express.json({ limit: '3mb' }));
  app.use(express.json({ limit: '1mb' }));

  if (!env.isProduction) {
    app.use((req, _res, next) => {
      console.log(`[api] ${req.method} ${req.path}`);
      next();
    });
  }

  app.use('/api', apiRouter);

  // Order matters: unmatched routes first, then the error handler last.
  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
