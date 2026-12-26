// backend/mock-services/userService2.ts
import 'dotenv/config';
import express, { Request, Response } from 'express';
import { createMockLogin } from '../auth/mockLogin';

const app = express();
const PORT = process.env.USER_SERVICE_2_PORT ? parseInt(process.env.USER_SERVICE_2_PORT, 10) : 4003;
const SECRET_KEY = process.env.SECRET_KEY;
const legacyJwtEnabled = process.env.ALLOW_LEGACY_JWT === 'true';
if (process.env.NODE_ENV === 'production' && legacyJwtEnabled) {
  throw new Error('ALLOW_LEGACY_JWT=true is not permitted in production');
}
if (legacyJwtEnabled && !SECRET_KEY) {
  throw new Error('SECRET_KEY is required for mock legacy JWT login');
}

app.use(express.json());

app.post('/auth/login', (req: Request, res: Response) => {
  const { username, password } = req.body;
  const result = createMockLogin(username, password);
  return res.status(result.status).json(result.body);
});

app.get('/api/users/profile', (req: Request, res: Response) => {
  res.json({
    service: 'User Microservice Instance 2 (Port 4003)',
    status: 'SUCCESS',
    instanceId: 'USER-REPLICA-2',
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
    service: 'User Microservice Instance 2',
    status: 'UP',
    port: PORT,
    timestamp: new Date().toISOString()
  });
});

app.listen(PORT, () => {
  console.log(`👤 User Service Instance 2 running on http://localhost:${PORT}`);
});
