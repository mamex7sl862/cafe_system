import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import { env } from './config/env.js';
import healthRouter from './routes/health.js';
import authRouter from './routes/auth.js';
import usersRouter from './routes/users.js';
import menuRouter from './routes/menu.js';
import ordersRouter from './routes/orders.js';
import orderChangesRouter from './routes/orderChanges.js';
import cashEntriesRouter from './routes/cashEntries.js';
import cashCountsRouter from './routes/cashCounts.js';
import reportsRouter from './routes/reports.js';
import rolesCheckRouter from './routes/rolesCheck.js';
import { errorHandler, notFound } from './middleware/errorHandler.js';

export function createApp() {
  const app = express();

  app.use(helmet());
  app.use(
    cors({
      origin: env.CLIENT_ORIGIN.split(',').map((o) => o.trim()),
      credentials: true,
    })
  );
  app.use(express.json({ limit: '100kb' }));
  app.use(cookieParser());

  app.use('/api/health', healthRouter);
  app.use('/api/auth', authRouter);
  app.use('/api/users', usersRouter);
  app.use('/api/menu', menuRouter);
  app.use('/api/orders', orderChangesRouter);
  app.use('/api/orders', ordersRouter);
  app.use('/api/cash-entries', cashEntriesRouter);
  app.use('/api/cash-counts', cashCountsRouter);
  app.use('/api/reports', reportsRouter);
  app.use('/api/role-check', rolesCheckRouter);

  app.use(notFound);
  app.use(errorHandler);

  return app;
}
