import express, { type NextFunction, type Request, type Response } from 'express';
import { ZodError } from 'zod';
import {
  AdminResetPasswordSchema,
  AuthBootstrapSchema,
  AuthLoginSchema,
  AuthPasscodeLoginSchema,
  ChangePasswordSchema,
  CustomerCreateSchema,
  CustomerPaymentSchema,
  OrderCreateSchema,
  ProductCreateSchema,
  ProductUpdateSchema,
  StockAdjustmentSchema,
  TeamMemberCreateSchema,
  UserRoleUpdateSchema,
  type UserProfile,
} from '../shared/schemas.ts';
import {
  REFRESH_COOKIE_NAME,
  getAuthStatus,
  hashPassword,
  isEnvAdminPasscodeConfigured,
  parseCookies,
  signAuthToken,
  signRefreshToken,
  verifyAuthToken,
  verifyEnvAdminPasscode,
  verifyPassword,
  verifyRefreshToken,
} from './auth.ts';
import { utcNowString, type DbClient } from './db.ts';
import {
  AppError,
  adjustProductStock,
  adminResetMemberPassword,
  adminUpdateMemberRole,
  changeUserPassword,
  createCustomer,
  createOrder,
  createProduct,
  createTeamMember,
  deleteProduct,
  exportOrdersToCsv,
  getDashboardSummary,
  getOrderDetails,
  listAuditLogs,
  listCustomers,
  listOrders,
  listProducts,
  listTeamMembers,
  recordCustomerPayment,
  updateProduct,
} from './ledgerService.ts';

interface AuthenticatedRequest extends Request {
  user?: UserProfile;
}

export interface CreateAppOptions {
  corsOrigins?: string[];
}

function asyncHandler(
  fn: (req: AuthenticatedRequest, res: Response, next: NextFunction) => Promise<void>,
) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

function createRateLimiter(maxRequests: number, windowMs: number) {
  const buckets = new Map<string, { count: number; resetAt: number }>();

  return (req: Request, res: Response, next: NextFunction) => {
    if (req.method === 'OPTIONS') {
      return next();
    }
    const key = req.ip || 'unknown';
    const now = Date.now();

    if (buckets.size > 2000) {
      for (const [k, bucket] of buckets.entries()) {
        if (bucket.resetAt <= now) {
          buckets.delete(k);
        }
      }
    }

    const existing = buckets.get(key);

    if (!existing || existing.resetAt <= now) {
      buckets.set(key, { count: 1, resetAt: now + windowMs });
      return next();
    }

    if (existing.count >= maxRequests) {
      return res.status(429).json({
        error: {
          code: 'RATE_LIMITED',
          message: 'Too many requests. Please wait a moment and try again.',
        },
      });
    }

    existing.count += 1;
    return next();
  };
}

function normalizeOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/, '');
}

function resolveAllowedOrigins(extra?: string[]): Set<string> {
  const allowed = new Set<string>();
  const rawCors = process.env.CORS_ORIGIN ?? '';
  for (const part of rawCors.split(',')) {
    const norm = normalizeOrigin(part);
    if (norm && norm !== '*') {
      allowed.add(norm);
    }
  }
  const appUrl = process.env.APP_URL;
  if (appUrl && /^https?:\/\//i.test(appUrl)) {
    allowed.add(normalizeOrigin(appUrl));
  }
  if (process.env.NODE_ENV !== 'production') {
    allowed.add('http://localhost:3000');
    allowed.add('http://127.0.0.1:3000');
    allowed.add('http://localhost:5173');
    allowed.add('http://127.0.0.1:5173');
  }
  if (extra) {
    for (const item of extra) {
      const norm = normalizeOrigin(item);
      if (norm && norm !== '*') {
        allowed.add(norm);
      }
    }
  }
  return allowed;
}

function isHttpsRequest(req: Request): boolean {
  const forwarded = req.headers['x-forwarded-proto'];
  if (typeof forwarded === 'string' && forwarded.split(',')[0]?.trim().toLowerCase() === 'https') {
    return true;
  }
  return req.secure;
}

function setRefreshCookie(req: Request, res: Response, user: UserProfile): void {
  const refreshToken = signRefreshToken(user);
  const secure = isHttpsRequest(req);
  const parts = [
    `${REFRESH_COOKIE_NAME}=${encodeURIComponent(refreshToken)}`,
    'Path=/api/auth',
    `Max-Age=${7 * 24 * 60 * 60}`,
    'HttpOnly',
    secure ? 'SameSite=None' : 'SameSite=Lax',
  ];
  if (secure) {
    parts.push('Secure', 'Partitioned');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearRefreshCookie(req: Request, res: Response): void {
  const secure = isHttpsRequest(req);
  const parts = [
    `${REFRESH_COOKIE_NAME}=`,
    'Path=/api/auth',
    'Max-Age=0',
    'HttpOnly',
    secure ? 'SameSite=None' : 'SameSite=Lax',
  ];
  if (secure) {
    parts.push('Secure', 'Partitioned');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

function getRequestHostOrigin(req: Request): string {
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  if (typeof host !== 'string' || !host) return '';
  const proto = isHttpsRequest(req) ? 'https' : req.protocol || 'http';
  return normalizeOrigin(`${proto}://${host.split(',')[0]?.trim()}`);
}

function verifyCsrfForCookieEndpoint(req: Request, allowedOrigins: Set<string>): void {
  if (req.headers['x-requested-with'] !== 'XMLHttpRequest') {
    throw new AppError(403, 'CSRF_REQUIRED', 'Missing required request security header.');
  }
  const rawOrigin = req.headers.origin;
  if (typeof rawOrigin === 'string' && rawOrigin.length > 0) {
    const normalized = normalizeOrigin(rawOrigin);
    const sameHostOrigin = getRequestHostOrigin(req);
    if (normalized !== sameHostOrigin && !allowedOrigins.has(normalized)) {
      throw new AppError(403, 'CORS_FORBIDDEN', 'Origin is not permitted.');
    }
  }
}

function parsePositiveId(raw: string): number {
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new AppError(400, 'INVALID_ID', 'Resource identifier must be a positive integer.');
  }
  return parsed;
}

function requireAuth(req: AuthenticatedRequest, _res: Response, next: NextFunction): void {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    throw new AppError(401, 'UNAUTHORIZED', 'Sign in is required to perform this action.');
  }
  const token = authHeader.slice('Bearer '.length).trim();
  const user = verifyAuthToken(token);
  if (!user) {
    throw new AppError(
      401,
      'INVALID_TOKEN',
      'Your session has expired or is invalid. Please sign in again.',
    );
  }
  req.user = user;
  next();
}

function requireAdmin(req: AuthenticatedRequest, _res: Response, next: NextFunction): void {
  if (!req.user || req.user.role !== 'admin') {
    throw new AppError(403, 'FORBIDDEN', 'Administrator permission is required for this action.');
  }
  next();
}

export function createApp(db: DbClient, options: CreateAppOptions = {}): express.Express {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '256kb' }));

  const allowedOrigins = resolveAllowedOrigins(options.corsOrigins);

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');

    const rawOrigin = req.headers.origin;
    if (typeof rawOrigin === 'string' && rawOrigin.length > 0) {
      const normalized = normalizeOrigin(rawOrigin);
      const sameHostOrigin = getRequestHostOrigin(req);
      if (normalized === sameHostOrigin || allowedOrigins.has(normalized)) {
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Origin', normalized);
        res.setHeader('Access-Control-Allow-Credentials', 'true');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, PUT, DELETE, OPTIONS');
        res.setHeader(
          'Access-Control-Allow-Headers',
          'Content-Type, Authorization, X-Requested-With',
        );
        res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
        if (req.method === 'OPTIONS') {
          res.status(204).end();
          return;
        }
      } else if (req.method === 'OPTIONS') {
        res.status(403).json({
          error: {
            code: 'CORS_FORBIDDEN',
            message: 'Origin is not permitted by CORS policy.',
          },
        });
        return;
      }
    }

    next();
  });

  const apiLimiter = createRateLimiter(240, 60_000);
  const authLimiter = createRateLimiter(30, 60_000);

  app.use('/api', apiLimiter);
  app.use('/api/auth', authLimiter);

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, database: db.dialect });
  });

  // Authentication Routes
  app.get(
    '/api/auth/status',
    asyncHandler(async (_req, res) => {
      res.json(await getAuthStatus(db));
    }),
  );

  app.post(
    '/api/auth/bootstrap',
    asyncHandler(async (req, res) => {
      const input = AuthBootstrapSchema.parse(req.body);
      if (isEnvAdminPasscodeConfigured()) {
        throw new AppError(
          409,
          'BOOTSTRAP_LOCKED',
          'Admin authentication is managed via environment passcode.',
        );
      }

      const user = await db.withTransaction(async (tx) => {
        const countRow = await tx.queryOne<{ count: number | string }>(
          'SELECT COUNT(*) as count FROM users',
        );
        if (Number(countRow?.count ?? 0) > 0) {
          throw new AppError(
            409,
            'BOOTSTRAP_LOCKED',
            'An administrator account has already been claimed.',
          );
        }

        const now = utcNowString();
        const preferredWsName = input.workspaceName?.trim() || `${input.name}'s Workspace`;
        const preSeededWs = await tx.queryOne<{ id: number; name: string }>(
          'SELECT id, name FROM workspaces ORDER BY id ASC LIMIT 1',
        );
        let workspaceId: number;
        let workspaceName: string;
        if (preSeededWs) {
          workspaceId = Number(preSeededWs.id);
          workspaceName = input.workspaceName?.trim() || String(preSeededWs.name);
          if (input.workspaceName?.trim()) {
            await tx.execute('UPDATE workspaces SET name = ? WHERE id = ?', [
              workspaceName,
              workspaceId,
            ]);
          }
        } else {
          workspaceName = preferredWsName;
          workspaceId = await tx.insertReturningId(
            'INSERT INTO workspaces (name, created_at) VALUES (?, ?)',
            [workspaceName, now],
          );
        }

        const passwordHash = hashPassword(input.password);
        const userId = await tx.insertReturningId(
          `
            INSERT INTO users (workspace_id, name, email, password_hash, role, created_at)
            VALUES (?, ?, ?, ?, 'admin', ?)
          `,
          [workspaceId, input.name, input.email.toLowerCase(), passwordHash, now],
        );

        const createdUser: UserProfile = {
          id: userId,
          workspaceId,
          workspaceName,
          name: input.name,
          email: input.email.toLowerCase(),
          role: 'admin',
        };

        await tx.execute(
          `
          INSERT INTO audit_logs (workspace_id, actor, action, entity_type, entity_label, details, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `,
          [
            workspaceId,
            createdUser.name,
            'CLAIM_ADMIN',
            'auth',
            createdUser.email,
            'Initial workspace administrator account claimed.',
            now,
          ],
        );

        return createdUser;
      });

      const token = signAuthToken(user);
      setRefreshCookie(req, res, user);
      res.status(201).json({ token, user });
    }),
  );

  app.post(
    '/api/auth/register',
    asyncHandler(async (req, res) => {
      const input = AuthBootstrapSchema.parse(req.body);
      const existingCount = await db.queryOne<{ count: number | string }>(
        'SELECT COUNT(*) as count FROM users',
      );
      if (Number(existingCount?.count ?? 0) === 0 && !isEnvAdminPasscodeConfigured()) {
        throw new AppError(409, 'NEEDS_BOOTSTRAP', 'Please complete initial admin setup first.');
      }

      const emailNormalized = input.email.toLowerCase();
      const user = await db.withTransaction(async (tx) => {
        const existing = await tx.queryOne('SELECT id FROM users WHERE email = ?', [emailNormalized]);
        if (existing) {
          throw new AppError(409, 'EMAIL_EXISTS', 'An account with this email already exists.');
        }

        const now = utcNowString();
        const workspaceName = input.workspaceName?.trim() || `${input.name}'s Workspace`;
        const workspaceId = await tx.insertReturningId(
          'INSERT INTO workspaces (name, created_at) VALUES (?, ?)',
          [workspaceName, now],
        );

        const passwordHash = hashPassword(input.password);
        const userId = await tx.insertReturningId(
          `
            INSERT INTO users (workspace_id, name, email, password_hash, role, created_at)
            VALUES (?, ?, ?, ?, 'admin', ?)
          `,
          [workspaceId, input.name, emailNormalized, passwordHash, now],
        );

        await tx.execute(
          `
          INSERT INTO audit_logs (workspace_id, actor, action, entity_type, entity_label, details, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `,
          [
            workspaceId,
            input.name,
            'CREATE_WORKSPACE',
            'workspace',
            workspaceName,
            'Created isolated business ledger workspace.',
            now,
          ],
        );

        return {
          id: userId,
          workspaceId,
          workspaceName,
          name: input.name,
          email: emailNormalized,
          role: 'admin' as const,
        };
      });

      const token = signAuthToken(user);
      setRefreshCookie(req, res, user);
      res.status(201).json({ token, user });
    }),
  );

  app.post(
    '/api/auth/login',
    asyncHandler(async (req, res) => {
      const input = AuthLoginSchema.parse(req.body);
      const row = await db.queryOne<{
        id: number;
        workspace_id: number;
        workspace_name: string | null;
        name: string;
        email: string;
        password_hash: string;
        role: 'admin' | 'staff';
      }>(
        `
          SELECT u.id, u.workspace_id, w.name AS workspace_name, u.name, u.email, u.password_hash, u.role
          FROM users u
          LEFT JOIN workspaces w ON w.id = u.workspace_id
          WHERE u.email = ?
        `,
        [input.email.toLowerCase()],
      );

      if (!row || !verifyPassword(input.password, row.password_hash)) {
        throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password.');
      }

      const user: UserProfile = {
        id: Number(row.id),
        workspaceId: Number(row.workspace_id),
        workspaceName: row.workspace_name ?? undefined,
        name: row.name,
        email: row.email,
        role: row.role,
      };
      const token = signAuthToken(user);
      setRefreshCookie(req, res, user);
      res.json({ token, user });
    }),
  );

  app.post('/api/auth/passcode', (req, res) => {
    if (!isEnvAdminPasscodeConfigured()) {
      throw new AppError(400, 'PASSCODE_UNCONFIGURED', 'Environment passcode is not configured.');
    }
    const input = AuthPasscodeLoginSchema.parse(req.body);
    if (!verifyEnvAdminPasscode(input.passcode)) {
      throw new AppError(401, 'INVALID_PASSCODE', 'Invalid administrator passcode.');
    }

    const user: UserProfile = {
      id: 0,
      workspaceId: 1,
      workspaceName: 'Primary Workspace',
      name: 'Workspace Admin',
      email: 'admin@workspace.local',
      role: 'admin',
    };
    const token = signAuthToken(user);
    setRefreshCookie(req, res, user);
    res.json({ token, user });
  });

  app.post(
    '/api/auth/refresh',
    asyncHandler(async (req, res) => {
      verifyCsrfForCookieEndpoint(req, allowedOrigins);
      const cookies = parseCookies(req.headers.cookie);
      const rawRefresh = cookies[REFRESH_COOKIE_NAME];
      if (!rawRefresh) {
        throw new AppError(401, 'NO_REFRESH_SESSION', 'No active session cookie.');
      }

      const claims = verifyRefreshToken(rawRefresh);
      if (!claims) {
        clearRefreshCookie(req, res);
        throw new AppError(401, 'INVALID_REFRESH_SESSION', 'Session expired. Please sign in.');
      }

      let currentUser: UserProfile;
      if (claims.id === 0) {
        if (!isEnvAdminPasscodeConfigured()) {
          clearRefreshCookie(req, res);
          throw new AppError(401, 'PASSCODE_UNCONFIGURED', 'Session no longer valid.');
        }
        currentUser = claims;
      } else {
        const dbUser = await db.queryOne<{
          id: number;
          workspace_id: number;
          workspace_name: string | null;
          name: string;
          email: string;
          role: 'admin' | 'staff';
        }>(
          `
            SELECT u.id, u.workspace_id, w.name AS workspace_name, u.name, u.email, u.role
            FROM users u
            LEFT JOIN workspaces w ON w.id = u.workspace_id
            WHERE u.id = ?
          `,
          [claims.id],
        );
        if (!dbUser) {
          clearRefreshCookie(req, res);
          throw new AppError(401, 'USER_NOT_FOUND', 'Account no longer exists.');
        }
        currentUser = {
          id: Number(dbUser.id),
          workspaceId: Number(dbUser.workspace_id),
          workspaceName: dbUser.workspace_name ?? undefined,
          name: dbUser.name,
          email: dbUser.email,
          role: dbUser.role,
        };
      }

      const token = signAuthToken(currentUser);
      setRefreshCookie(req, res, currentUser);
      res.json({ token, user: currentUser });
    }),
  );

  app.post('/api/auth/logout', (req, res) => {
    verifyCsrfForCookieEndpoint(req, allowedOrigins);
    clearRefreshCookie(req, res);
    res.status(204).end();
  });

  app.post(
    '/api/auth/change-password',
    requireAuth,
    asyncHandler(async (req, res) => {
      const input = ChangePasswordSchema.parse(req.body);
      await changeUserPassword(
        db,
        req.user!.workspaceId,
        req.user!.id,
        input.currentPassword,
        input.newPassword,
        req.user!.name,
      );
      res.status(204).end();
    }),
  );

  app.get('/api/auth/me', requireAuth, (req: AuthenticatedRequest, res) => {
    res.json({ user: req.user });
  });

  // Administrator Team & Security Management Routes (strictly scoped to req.user.workspaceId)
  app.get(
    '/api/users',
    requireAuth,
    requireAdmin,
    asyncHandler(async (req, res) => {
      res.json({ items: await listTeamMembers(db, req.user!.workspaceId) });
    }),
  );

  app.post(
    '/api/users',
    requireAuth,
    requireAdmin,
    asyncHandler(async (req, res) => {
      const input = TeamMemberCreateSchema.parse(req.body);
      const created = await createTeamMember(db, req.user!.workspaceId, input, req.user!.name);
      res.status(201).json(created);
    }),
  );

  app.post(
    '/api/users/:id/reset-password',
    requireAuth,
    requireAdmin,
    asyncHandler(async (req, res) => {
      const id = parsePositiveId(String(req.params.id));
      const input = AdminResetPasswordSchema.parse(req.body);
      const updated = await adminResetMemberPassword(
        db,
        req.user!.workspaceId,
        id,
        input.newPassword,
        req.user!.name,
      );
      res.json(updated);
    }),
  );

  app.patch(
    '/api/users/:id/role',
    requireAuth,
    requireAdmin,
    asyncHandler(async (req, res) => {
      const id = parsePositiveId(String(req.params.id));
      const input = UserRoleUpdateSchema.parse(req.body);
      const updated = await adminUpdateMemberRole(
        db,
        req.user!.workspaceId,
        id,
        input.role,
        req.user!.id,
        req.user!.name,
      );
      res.json(updated);
    }),
  );

  // Protected operational workspace read routes (strictly scoped to req.user.workspaceId)
  app.get(
    '/api/dashboard',
    requireAuth,
    asyncHandler(async (req, res) => {
      res.json(await getDashboardSummary(db, req.user!.workspaceId));
    }),
  );

  app.get(
    '/api/products',
    requireAuth,
    asyncHandler(async (req, res) => {
      const search = typeof req.query.search === 'string' ? req.query.search : '';
      const filter = typeof req.query.filter === 'string' ? req.query.filter : 'all';
      res.json({ items: await listProducts(db, req.user!.workspaceId, search, filter) });
    }),
  );

  app.get(
    '/api/customers',
    requireAuth,
    asyncHandler(async (req, res) => {
      const search = typeof req.query.search === 'string' ? req.query.search : '';
      const filter = typeof req.query.filter === 'string' ? req.query.filter : 'all';
      res.json({ items: await listCustomers(db, req.user!.workspaceId, search, filter) });
    }),
  );

  app.get(
    '/api/orders',
    requireAuth,
    asyncHandler(async (req, res) => {
      const search = typeof req.query.search === 'string' ? req.query.search : '';
      const status = typeof req.query.status === 'string' ? req.query.status : 'all';
      res.json({ items: await listOrders(db, req.user!.workspaceId, search, status) });
    }),
  );

  app.get(
    '/api/orders/:id',
    requireAuth,
    asyncHandler(async (req, res) => {
      const id = parsePositiveId(String(req.params.id));
      res.json(await getOrderDetails(db, req.user!.workspaceId, id));
    }),
  );

  app.get(
    '/api/audit-logs',
    requireAuth,
    asyncHandler(async (req, res) => {
      res.json({ items: await listAuditLogs(db, req.user!.workspaceId, 30) });
    }),
  );

  app.get(
    '/api/export/orders.csv',
    requireAuth,
    asyncHandler(async (req, res) => {
      const csv = await exportOrdersToCsv(db, req.user!.workspaceId);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="ledgerops-orders.csv"');
      res.send(csv);
    }),
  );

  // Protected mutation routes (strictly scoped to req.user.workspaceId)
  app.post(
    '/api/products',
    requireAuth,
    asyncHandler(async (req, res) => {
      const input = ProductCreateSchema.parse(req.body);
      const created = await createProduct(db, req.user!.workspaceId, input, req.user!.name);
      res.status(201).json(created);
    }),
  );

  app.patch(
    '/api/products/:id',
    requireAuth,
    asyncHandler(async (req, res) => {
      const id = parsePositiveId(String(req.params.id));
      const input = ProductUpdateSchema.parse(req.body);
      const updated = await updateProduct(db, req.user!.workspaceId, id, input, req.user!.name);
      res.json(updated);
    }),
  );

  app.post(
    '/api/products/:id/adjust-stock',
    requireAuth,
    asyncHandler(async (req, res) => {
      const id = parsePositiveId(String(req.params.id));
      const input = StockAdjustmentSchema.parse(req.body);
      const updated = await adjustProductStock(
        db,
        req.user!.workspaceId,
        id,
        input,
        req.user!.name,
      );
      res.json(updated);
    }),
  );

  app.delete(
    '/api/products/:id',
    requireAuth,
    requireAdmin,
    asyncHandler(async (req, res) => {
      const id = parsePositiveId(String(req.params.id));
      await deleteProduct(db, req.user!.workspaceId, id, req.user!.name);
      res.status(204).end();
    }),
  );

  app.post(
    '/api/customers',
    requireAuth,
    asyncHandler(async (req, res) => {
      const input = CustomerCreateSchema.parse(req.body);
      const created = await createCustomer(db, req.user!.workspaceId, input, req.user!.name);
      res.status(201).json(created);
    }),
  );

  app.post(
    '/api/customers/:id/payments',
    requireAuth,
    asyncHandler(async (req, res) => {
      const id = parsePositiveId(String(req.params.id));
      const input = CustomerPaymentSchema.parse(req.body);
      const updated = await recordCustomerPayment(
        db,
        req.user!.workspaceId,
        id,
        input,
        req.user!.name,
      );
      res.json(updated);
    }),
  );

  app.post(
    '/api/orders',
    requireAuth,
    asyncHandler(async (req, res) => {
      const input = OrderCreateSchema.parse(req.body);
      const created = await createOrder(db, req.user!.workspaceId, input, req.user!.name);
      res.status(201).json(created);
    }),
  );

  // Centralized error handler
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof ZodError) {
      return res.status(400).json({
        error: {
          code: 'VALIDATION_ERROR',
          message: err.issues[0]?.message ?? 'Invalid request payload.',
          issues: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
        },
      });
    }

    if (err instanceof AppError) {
      return res.status(err.statusCode).json({
        error: {
          code: err.code,
          message: err.message,
        },
      });
    }

    console.error('Unhandled server error:', err);
    return res.status(500).json({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'An unexpected server error occurred. Please try again.',
      },
    });
  });

  return app;
}
