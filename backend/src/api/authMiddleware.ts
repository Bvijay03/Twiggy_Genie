import { eq } from 'drizzle-orm';
import type { NextFunction, Request, Response } from 'express';
import { hashToken } from '../core/auth.js';
import { AppError } from '../core/errors.js';
import type { DietType } from '../core/guardrails.js';
import type { DbInstance } from '../db/client.js';
import { auth_tokens, users } from '../db/schema.js';

export interface AuthenticatedUser {
  id: string;
  email: string;
  address: string;
  lat: number;
  lng: number;
  diet: DietType;
  allergens: string[];
  default_budget: number | null;
  city: string;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthenticatedUser;
    }
  }
}

function resolveUserFromHeader(db: DbInstance, authHeader: string | undefined): AuthenticatedUser | null {
  if (!authHeader) return null;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  if (!match) return null;

  const rawToken = match[1].trim();
  if (!rawToken) return null;

  const tokenHash = hashToken(rawToken);
  const tokenRow = db.select().from(auth_tokens).where(eq(auth_tokens.token_hash, tokenHash)).get();
  if (!tokenRow) return null;

  if (tokenRow.expires_at !== null && tokenRow.expires_at <= Date.now()) {
    return null;
  }

  const userRow = db.select().from(users).where(eq(users.id, tokenRow.user_id)).get();
  if (!userRow) return null;

  return {
    id: userRow.id,
    email: userRow.email,
    address: userRow.address,
    lat: userRow.lat,
    lng: userRow.lng,
    diet: userRow.diet as DietType,
    allergens: JSON.parse(userRow.allergens) as string[],
    default_budget: userRow.default_budget ?? null,
    city: userRow.city,
  };
}

export function requireAuth(db: DbInstance) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const authHeader = req.header('authorization');
    if (!authHeader) {
      return next(
        new AppError(
          401,
          'MISSING_BEARER_TOKEN',
          'Authorization Bearer token is required.',
          'Provide "Authorization: Bearer <token>" from /api/auth/login or /api/eval/token.'
        )
      );
    }

    const user = resolveUserFromHeader(db, authHeader);
    if (!user) {
      return next(
        new AppError(
          401,
          'INVALID_BEARER_TOKEN',
          'The provided bearer token is invalid or expired.',
          'Authenticate again via POST /api/auth/login or POST /api/eval/token.'
        )
      );
    }

    req.user = user;
    next();
  };
}

export function optionalAuth(db: DbInstance) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    req.user = resolveUserFromHeader(db, req.header('authorization')) ?? undefined;
    next();
  };
}
