// backend/middleware/auth.ts
import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import jwksClient from 'jwks-rsa';

export const SECRET_KEY = process.env.SECRET_KEY || 'super_secret_sde_placement_key';
const clerkJwksUrl = process.env.CLERK_JWKS_URL;
const clerkIssuer = process.env.CLERK_ISSUER;
const clerkAudience = process.env.CLERK_AUDIENCE;
const allowLegacyJwt = process.env.ALLOW_LEGACY_JWT !== 'false';

const client = clerkJwksUrl
  ? jwksClient({
      jwksUri: clerkJwksUrl,
      cache: true,
      cacheMaxAge: 10 * 60 * 1000,
      rateLimit: true
    })
  : null;

export interface AuthenticatedRequest extends Request {
  user?: any;
}

function getUserRole(decoded: any): string | undefined {
  return decoded.role
    || decoded.user_role
    || decoded.org_role
    || decoded.metadata?.role
    || decoded['urn:clerk:role'];
}

export function hasAdminRole(req: AuthenticatedRequest): boolean {
  const role = String(
    req.user?.role
      || req.user?.user_role
      || req.user?.org_role
      || req.user?.metadata?.role
      || req.headers['x-user-role']
      || ''
  ).toLowerCase();
  return role === 'admin' || role === 'org:admin';
}

async function verifyClerkToken(token: string): Promise<any> {
  if (!client) {
    throw new Error('CLERK_JWKS_URL is not configured');
  }

  const getSigningKey = (header: jwt.JwtHeader, callback: (error: Error | null, key?: string) => void) => {
    if (!header.kid) {
      callback(new Error('JWT header does not contain a kid'));
      return;
    }
    client.getSigningKey(header.kid, (error, key) => {
      callback(error, key?.getPublicKey());
    });
  };

  return new Promise((resolve, reject) => {
    jwt.verify(
      token,
      getSigningKey,
      {
        algorithms: ['RS256'],
        issuer: clerkIssuer,
        audience: clerkAudience
      },
      (error, decoded) => error ? reject(error) : resolve(decoded)
    );
  });
}

export async function authenticateToken(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    return res.status(401).json({
      error: 'Unauthorized',
      message: 'Access denied. No JWT token provided in Authorization header.'
    });
  }

  try {
    const clerkDecoded = await verifyClerkToken(token);
    req.user = clerkDecoded;
    req.headers['x-user-id'] = clerkDecoded.sub || 'CLERK-USER';
    req.headers['x-user-role'] = getUserRole(clerkDecoded) || 'Clerk Authenticated User';
    return next();
  } catch (clerkError) {
    if (!allowLegacyJwt) {
      return res.status(403).json({
        error: 'Forbidden',
        message: 'Invalid or expired JWT token signature.'
      });
    }

    try {
      const decoded = jwt.verify(token, SECRET_KEY) as jwt.JwtPayload;
      req.user = decoded;
      req.headers['x-user-id'] = decoded.userId || 'USR-101';
      req.headers['x-user-role'] = getUserRole(decoded) || 'SDE Developer';
      return next();
    } catch {
      return res.status(403).json({
        error: 'Forbidden',
        message: 'Invalid or expired JWT token signature.'
      });
    }
  }
}

export function requireAdminRole(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  if (!hasAdminRole(req)) {
    return res.status(403).json({
      error: 'Forbidden',
      message: 'Admin role required.'
    });
  }
  return next();
}
