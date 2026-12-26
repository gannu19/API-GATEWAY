// backend/mock-services/userService4.ts
import 'dotenv/config';
import express, { Request, Response } from 'express';
import jwt from 'jsonwebtoken';

const app = express();
const PORT = process.env.USER_SERVICE_4_PORT ? parseInt(process.env.USER_SERVICE_4_PORT, 10) : 4005;
const SECRET_KEY = process.env.SECRET_KEY;
const legacyJwtEnabled = process.env.ALLOW_LEGACY_JWT === 'true';
if (process.env.NODE_ENV === 'production' && legacyJwtEnabled) {
  throw new Error('ALLOW_LEGACY_JWT=true is not permitted in production');
}
if (legacyJwtEnabled && !SECRET_KEY) {
  throw new Error('SECRET_KEY is required for mock legacy JWT login');
}

app.use(express.json());

const mockDelayMs = parseInt(process.env.MOCK_USER4_DELAY_MS || '0', 10);

app.post('/auth/login', (req: Request, res: Response) => {
  if (!legacyJwtEnabled || !SECRET_KEY) {
    return res.status(503).json({ error: 'Legacy login disabled. Configure Clerk authentication.' });
  }
  const { username, password } = req.body;
  if (username === 'sde_user' && password === 'pass123') {
    const token = jwt.sign({ userId: 'USR-101', role: 'SDE Developer' }, SECRET_KEY, { expiresIn: '1h' });
    return res.json({ message: 'Login successful (Instance 4)', token, userId: 'USR-101' });
  }
  return res.status(400).json({ error: 'Invalid credentials. Use username: sde_user, password: pass123' });
});

app.get('/api/users/profile', (req: Request, res: Response) => {
  if (mockDelayMs > 0) {
    setTimeout(() => {
      res.json({
        service: 'User Microservice Instance 4 (Port 4005)',
        status: 'SUCCESS',
        instanceId: 'USER-REPLICA-4',
        profile: {
          userId: req.headers['x-user-id'] || 'USR-101',
          name: 'Ganapathi Bhukya',
          role: req.headers['x-user-role'] || 'SDE Developer',
          location: 'India'
        }
      });
    }, mockDelayMs);
    return;
  }
  res.json({
    service: 'User Microservice Instance 4 (Port 4005)',
    status: 'SUCCESS',
    instanceId: 'USER-REPLICA-4',
    profile: {
      userId: req.headers['x-user-id'] || 'USR-101',
      name: 'Ganapathi Bhukya',
      role: req.headers['x-user-role'] || 'SDE Developer',
      location: 'India'
    }
  });
});

app.get('/health', (req: Request, res: Response) => {
  res.json({
    service: 'User Microservice Instance 4',
    status: 'UP',
    port: PORT,
    timestamp: new Date().toISOString()
  });
});

app.listen(PORT, () => {
  console.log(`👤 User Service Instance 4 running on http://localhost:${PORT}`);
});
