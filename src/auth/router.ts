import { Router } from 'express';
import { createRequireAuth } from './jwt';

export function createAuthRouter(jwtSecret?: string): Router {
  const router = Router();
  const requireAuthMiddleware = createRequireAuth(jwtSecret);

  router.get('/me', requireAuthMiddleware, (req, res) => {
    res.status(200).json({ actor: req.actor });
  });

  return router;
}
