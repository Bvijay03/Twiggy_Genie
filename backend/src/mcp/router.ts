import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { Router, type Request, type Response } from 'express';
import { requireAuth } from '../api/authMiddleware.js';
import type { DbInstance } from '../db/client.js';
import type { OrderSimulator } from '../simulator/orderSimulator.js';
import { createStatelessMcpServer } from './server.js';

function methodNotAllowed(_req: Request, res: Response): void {
  res
    .status(405)
    .set('Allow', 'POST')
    .json({
      jsonrpc: '2.0',
      error: {
        code: -32000,
        message: 'Method not allowed.',
      },
      id: null,
    });
}

export function createMcpRouter(db: DbInstance, simulator: OrderSimulator): Router {
  const router = Router();

  router.get('/mcp', methodNotAllowed);
  router.delete('/mcp', methodNotAllowed);

  router.post('/mcp', requireAuth(db), async (req: Request, res: Response) => {
    const server = createStatelessMcpServer(db, simulator, req.user!);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });

    res.on('close', () => {
      transport.close().catch(() => undefined);
      server.close().catch(() => undefined);
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch {
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: {
            code: -32603,
            message: 'Internal server error',
          },
          id: null,
        });
      }
    }
  });

  return router;
}
