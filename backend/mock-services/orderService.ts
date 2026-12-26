// backend/mock-services/orderService.ts
import 'dotenv/config';
import express, { Request, Response } from 'express';

const app = express();
const PORT = process.env.ORDER_SERVICE_PORT ? parseInt(process.env.ORDER_SERVICE_PORT, 10) : 4002;

const createdOrders: any[] = [];
let nextOrderId = 903;

app.post('/api/orders', express.raw({ type: 'application/json', limit: '1mb' }), (req: Request, res: Response) => {
  let body: any = {};
  try {
    body = req.body && req.body.length
      ? JSON.parse(Buffer.isBuffer(req.body) ? req.body.toString('utf8') : req.body)
      : {};
  } catch {
    return res.status(400).json({ error: 'Bad Request', message: 'Request body must be valid JSON.' });
  }

  const order = {
    id: `ORD-${nextOrderId++}`,
    item: body.item || 'Mock Order',
    price: body.price || '$0',
    status: 'Created',
    quantity: body.quantity || 1
  };
  createdOrders.push(order);
  res.status(201).json(order);
});

app.get('/api/orders/my-orders', (req: Request, res: Response) => {
  res.json({
    service: 'Order Microservice (Port 4002)',
    status: 'SUCCESS',
    orders: [
      { id: 'ORD-901', item: 'MacBook Pro M3 Max', price: '$2,499', status: 'Delivered' },
      { id: 'ORD-902', item: 'UltraWide Curved Monitor', price: '$799', status: 'In Transit' }
    ]
  });
});

app.get('/health', (req: Request, res: Response) => {
  res.json({
    service: 'Order Microservice',
    status: 'UP',
    timestamp: new Date().toISOString()
  });
});

app.listen(PORT, () => {
  console.log(`📦 Order Service running on http://localhost:${PORT}`);
});
