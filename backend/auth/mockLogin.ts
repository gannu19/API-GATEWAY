import jwt from 'jsonwebtoken';

export interface MockLoginEnvironment {
  SECRET_KEY?: string;
  ALLOW_LEGACY_JWT?: string;
  DEMO_ADMIN_USERNAME?: string;
  DEMO_ADMIN_PASSWORD?: string;
  NODE_ENV?: string;
}

export type MockLoginResult =
  | { status: 503; body: { error: string } }
  | { status: 400; body: { error: string } }
  | { status: 200; body: { message: string; token: string; userId: string } };

export function createMockLogin(
  username: string,
  password: string,
  environment: MockLoginEnvironment = process.env
): MockLoginResult {
  if (environment.ALLOW_LEGACY_JWT !== 'true' || !environment.SECRET_KEY) {
    return {
      status: 503,
      body: { error: 'Legacy login disabled. Configure Clerk authentication.' }
    };
  }

  if (username === 'sde_user' && password === 'pass123') {
    const token = jwt.sign(
      { userId: 'USR-101', role: 'user' },
      environment.SECRET_KEY,
      { algorithm: 'HS256', expiresIn: '1h' }
    );
    return {
      status: 200,
      body: { message: 'Login successful!', token, userId: 'USR-101' }
    };
  }

  const adminUsername = environment.DEMO_ADMIN_USERNAME;
  const adminPassword = environment.DEMO_ADMIN_PASSWORD;
  if (adminUsername && adminPassword && username === adminUsername && password === adminPassword) {
    const token = jwt.sign(
      { userId: 'ADMIN-101', role: 'admin' },
      environment.SECRET_KEY,
      { algorithm: 'HS256', expiresIn: '1h' }
    );
    return {
      status: 200,
      body: { message: 'Admin login successful!', token, userId: 'ADMIN-101' }
    };
  }

  return {
    status: 400,
    body: { error: 'Invalid credentials.' }
  };
}
