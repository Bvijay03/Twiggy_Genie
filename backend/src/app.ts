import express, { type NextFunction, type Request, type Response } from 'express';
import { AppError, toStructuredError } from './core/errors.js';
import type { DbInstance } from './db/client.js';
import { OrderSimulator } from './simulator/orderSimulator.js';
import { createApiRouter } from './api/routes.js';
import { createMcpRouter } from './mcp/router.js';

export function createApp(db: DbInstance, simulator: OrderSimulator): express.Express {
  const app = express();
  app.use(express.json());

  app.use(createApiRouter(db, simulator));
  app.use(createMcpRouter(db, simulator));

  app.use((_req: Request, _res: Response, next: NextFunction) => {
    next(
      new AppError(
        404,
        'ROUTE_NOT_FOUND',
        'The requested API endpoint does not exist.',
        'Check the HTTP method and path and try again.'
      )
    );
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const { statusCode, body } = toStructuredError(err);
    res.status(statusCode).json(body);
  });

  return app;
}
