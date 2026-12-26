import type { RequestHandler } from 'express';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { config } from '../config';
import { AppError } from '../errors';

export const roleSchema = z.enum(['customer', 'restaurant', 'rider', 'admin']);
export type ActorRole = z.infer<typeof roleSchema>;

export interface AuthenticatedActor {
  id: string;
  role: ActorRole;
}

declare global {
  namespace Express {
    interface Request {
      actor?: AuthenticatedActor;
    }
  }
}

const tokenPayloadSchema = z.object({
  sub: z.string().min(1),
  role: roleSchema,
});

const TOKEN_EXPIRY = '24h';

export function signToken(
  actor: AuthenticatedActor,
  secret: string = config.JWT_SECRET,
): string {
  return jwt.sign({ sub: actor.id, role: actor.role }, secret, {
    algorithm: 'HS256',
    expiresIn: TOKEN_EXPIRY,
  });
}

export function verifyToken(
  token: string,
  secret: string = config.JWT_SECRET,
): AuthenticatedActor {
  let decoded: unknown;
  try {
    decoded = jwt.verify(token, secret, { algorithms: ['HS256'] });
  } catch {
    throw new AppError(401, 'UNAUTHORIZED', 'Invalid or expired token');
  }

  const parsed = tokenPayloadSchema.safeParse(decoded);
  if (!parsed.success) {
    throw new AppError(401, 'UNAUTHORIZED', 'Invalid token payload');
  }

  return {
    id: parsed.data.sub,
    role: parsed.data.role,
  };
}

function extractBearerToken(authorizationHeader: string | undefined): string {
  if (!authorizationHeader) {
    throw new AppError(401, 'UNAUTHORIZED', 'Missing Authorization header');
  }

  const parts = authorizationHeader.split(' ');
  if (parts.length !== 2 || parts[0] !== 'Bearer' || !parts[1]) {
    throw new AppError(
      401,
      'UNAUTHORIZED',
      'Authorization header must use Bearer <token>',
    );
  }

  return parts[1];
}

export function createRequireAuth(
  secret: string = config.JWT_SECRET,
): RequestHandler {
  return (req, _res, next) => {
    try {
      const token = extractBearerToken(req.headers.authorization);
      req.actor = verifyToken(token, secret);
      next();
    } catch (err) {
      next(err);
    }
  };
}

export const requireAuth: RequestHandler = createRequireAuth();

export function requireRole(...roles: ActorRole[]): RequestHandler {
  return (req, _res, next) => {
    if (!req.actor) {
      next(new AppError(401, 'UNAUTHORIZED', 'Authentication required'));
      return;
    }

    if (!roles.includes(req.actor.role)) {
      next(
        new AppError(
          403,
          'FORBIDDEN',
          `Role '${req.actor.role}' is not allowed to access this resource`,
        ),
      );
      return;
    }

    next();
  };
}
