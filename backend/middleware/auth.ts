// backend/middleware/auth.ts
import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import jwksClient from 'jwks-rsa';

export const SECRET_KEY = process.env.SECRET_KEY;
const roleClaimName = process.env.AUTH_ROLE_CLAIM || 'role';

class SigningKeyUnavailableError extends Error {}

function readJwtHeader(token: string): jwt.JwtHeader | undefined {
  const [encodedHeader] = token.split('.');
  if (!encodedHeader) return undefined;
  try {
    return JSON.parse(Buffer.from(encodedHeader, 'base64url').toString('utf8')) as jwt.JwtHeader;
  } catch {
    return undefined;
  }
}

function clerkJwksUrl() {
  return process.env.CLERK_JWKS_URL;
}

function allowLegacyJwt() {
  return process.env.ALLOW_LEGACY_JWT === 'true';
}

let jwksClientInstance: ReturnType<typeof jwksClient> | undefined;
let jwksClientUrl: string | undefined;

function getJwksClient() {
  const url = clerkJwksUrl();
  if (!url) return undefined;
  if (!jwksClientInstance || jwksClientUrl !== url) {
    jwksClientUrl = url;
    jwksClientInstance = jwksClient({
      jwksUri: url,
      cache: true,
      cacheMaxAge: 10 * 60 * 1000,
      rateLimit: true
    });
  }
  return jwksClientInstance;
}

export interface AuthenticatedRequest extends Request {
  user?: any;
}

export function getUserRole(decoded: any): string | undefined {
  const value = roleClaimName.split('.').reduce((current, key) => current?.[key], decoded);
  return typeof value === 'string' ? value : undefined;
}

export function hasAdminRole(req: AuthenticatedRequest): boolean {
  const role = String(getUserRole(req.user) || '').toLowerCase();
  return role === 'admin' || role === 'org:admin';
}

async function verifyClerkToken(token: string): Promise<any> {
  const client = getJwksClient();
  const issuer = process.env.CLERK_ISSUER;
  const audience = process.env.CLERK_AUDIENCE;
  if (!client) {
    throw new SigningKeyUnavailableError('CLERK_JWKS_URL is not configured');
  }

  const header = readJwtHeader(token);
  const kid = header?.kid;
  if (!kid) {
    throw new SigningKeyUnavailableError('JWT header does not contain a kid');
  }

  const signingKey = await new Promise<string>((resolve, reject) => {
    client.getSigningKey(kid, (error, key) => {
      if (error || !key) {
        reject(new SigningKeyUnavailableError('Unable to fetch signing key'));
        return;
      }
      resolve(key.getPublicKey());
    });
  });

  return new Promise((resolve, reject) => {
    jwt.verify(
      token,
      signingKey,
      {
        algorithms: ['RS256'],
        issuer,
        audience
      },
      (error, decoded) => error ? reject(error) : resolve(decoded)
    );
  });
}

export function validateAuthConfig(environment: NodeJS.ProcessEnv = process.env) {
  const production = environment.NODE_ENV === 'production';
  const clerkUrl = environment.CLERK_JWKS_URL;

  if (production && environment.ALLOW_LEGACY_JWT === 'true') {
    throw new Error('ALLOW_LEGACY_JWT=true is not permitted in production');
  }
  if (clerkUrl) {
    if (!environment.CLERK_ISSUER) throw new Error('CLERK_ISSUER is required when Clerk is enabled');
    if (!environment.CLERK_AUDIENCE) throw new Error('CLERK_AUDIENCE is required when Clerk is enabled');
  }
  if (environment.ALLOW_LEGACY_JWT === 'true' && !environment.SECRET_KEY) {
    throw new Error('SECRET_KEY is required when legacy JWT is enabled');
  }
  if (!clerkUrl && environment.ALLOW_LEGACY_JWT !== 'true') {
    throw new Error('No authentication mode is configured');
  }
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

  const parts = authHeader.trim().split(/\s+/);
  if (parts.length !== 2 || parts[0].toLowerCase() !== 'bearer') {
    return res.status(401).json({
      error: 'Unauthorized',
      message: 'Access denied. Invalid Authorization header.'
    });
  }

  const algorithm = readJwtHeader(token)?.alg;

  if (algorithm === 'RS256') {
    try {
      const clerkDecoded = await verifyClerkToken(token);
      req.user = clerkDecoded;
      req.headers['x-user-id'] = clerkDecoded.sub || 'CLERK-USER';
      req.headers['x-user-role'] = getUserRole(clerkDecoded) || '';
      return next();
    } catch (error) {
      if (error instanceof SigningKeyUnavailableError) {
        return res.status(503).json({
          error: 'Service Unavailable',
          message: 'Unable to retrieve the token signing key.'
        });
      }
      return res.status(401).json({
        error: 'Unauthorized',
        message: 'Invalid or expired JWT token.'
      });
    }
  }

  if (algorithm === 'HS256') {
    if (!allowLegacyJwt()) {
      return res.status(401).json({
        error: 'Unauthorized',
        message: 'Legacy JWT authentication is disabled.'
      });
    }
    if (!process.env.SECRET_KEY) {
      return res.status(503).json({
        error: 'Service Unavailable',
        message: 'Legacy JWT signing secret is not configured.'
      });
    }
    try {
      const decoded = jwt.verify(token, process.env.SECRET_KEY, { algorithms: ['HS256'] }) as jwt.JwtPayload;
      req.user = decoded;
      req.headers['x-user-id'] = decoded.userId || 'USR-101';
      req.headers['x-user-role'] = getUserRole(decoded) || '';
      return next();
    } catch {
      return res.status(401).json({
        error: 'Unauthorized',
        message: 'Invalid or expired JWT token.'
      });
    }
  }

  return res.status(401).json({
    error: 'Unauthorized',
    message: 'Invalid or unsupported JWT token.'
  });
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
