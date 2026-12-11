import http from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/server/app.ts';
import { createDatabase, utcNowString, type DbClient } from '../src/server/db.ts';
import { hashPassword, signAuthToken, verifyAuthToken, verifyPassword } from '../src/server/auth.ts';
import {
  AppError,
  createCustomer,
  createOrder,
  createProduct,
  exportOrdersToCsv,
  getOrderDetails,
  recordCustomerPayment,
} from '../src/server/ledgerService.ts';
import { OrderCreateSchema, ProductCreateSchema } from '../src/shared/schemas.ts';

describe('LedgerOps Core Logic & Security', () => {
  let db: DbClient;
  let defaultWorkspaceId: number;

  beforeEach(async () => {
    db = await createDatabase(':memory:');
    defaultWorkspaceId = await db.insertReturningId(
      'INSERT INTO workspaces (name, created_at) VALUES (?, ?)',
      ['Test Workspace', utcNowString()],
    );
  });

  afterEach(async () => {
    await db.close();
  });

  it('rejects invalid product SKUs and empty order carts via Zod validation', () => {
    const badProduct = ProductCreateSchema.safeParse({
      sku: 'BAD SKU!',
      name: 'Hammer',
      category: 'Tools',
      unitPrice: -5,
      costPrice: 2,
      stock: 10,
    });
    expect(badProduct.success).toBe(false);

    const emptyOrder = OrderCreateSchema.safeParse({
      customerId: 1,
      items: [],
      paidAmount: 0,
    });
    expect(emptyOrder.success).toBe(false);
  });

  it('rolls back entire order transaction if any item lacks stock (overselling prevention)', async () => {
    const p1 = await createProduct(
      db,
      defaultWorkspaceId,
      { sku: 'ITEM-1', name: 'Cable Roll', category: 'Electrical', unitPrice: 50, costPrice: 30, stock: 10, reorderLevel: 2 },
      'Tester',
    );
    const p2 = await createProduct(
      db,
      defaultWorkspaceId,
      { sku: 'ITEM-2', name: 'Switch', category: 'Electrical', unitPrice: 10, costPrice: 5, stock: 2, reorderLevel: 2 },
      'Tester',
    );
    const customer = await createCustomer(
      db,
      defaultWorkspaceId,
      { name: 'Test Buyer', phone: '+8801700000001', company: 'Buyer Co', creditLimit: 1000 },
      'Tester',
    );

    await expect(
      createOrder(
        db,
        defaultWorkspaceId,
        {
          customerId: customer.id,
          items: [
            { productId: p1.id, quantity: 3 },
            { productId: p2.id, quantity: 5 },
          ],
          discountAmount: 0,
          paidAmount: 0,
          paymentMethod: 'cash',
          notes: '',
        },
        'Tester',
      ),
    ).rejects.toThrowError(AppError);

    const row = await db.queryOne<{ stock: number }>('SELECT stock FROM products WHERE id = ?', [p1.id]);
    expect(row?.stock).toBe(10);
  });

  it('enforces customer credit limits and settles oldest open invoices FIFO on payment', async () => {
    const p1 = await createProduct(
      db,
      defaultWorkspaceId,
      { sku: 'PIPE-1', name: 'Steel Pipe', category: 'Plumbing', unitPrice: 100, costPrice: 60, stock: 20, reorderLevel: 5 },
      'Tester',
    );
    const customer = await createCustomer(
      db,
      defaultWorkspaceId,
      { name: 'Metro Works', phone: '+8801800000002', company: 'Metro', creditLimit: 250 },
      'Tester',
    );

    const order1 = await createOrder(
      db,
      defaultWorkspaceId,
      {
        customerId: customer.id,
        items: [{ productId: p1.id, quantity: 2 }],
        discountAmount: 0,
        paidAmount: 50,
        paymentMethod: 'cash',
        notes: '',
      },
      'Tester',
    );
    expect(order1.dueAmount).toBe(150);
    expect(order1.paymentStatus).toBe('partial');

    await expect(
      createOrder(
        db,
        defaultWorkspaceId,
        {
          customerId: customer.id,
          items: [{ productId: p1.id, quantity: 2 }],
          discountAmount: 0,
          paidAmount: 0,
          paymentMethod: 'cash',
          notes: '',
        },
        'Tester',
      ),
    ).rejects.toThrowError(/credit limit/i);

    await expect(
      recordCustomerPayment(
        db,
        defaultWorkspaceId,
        customer.id,
        { amount: 200, paymentMethod: 'cash', note: '' },
        'Tester',
      ),
    ).rejects.toThrowError(/exceeds outstanding due/i);

    const updatedCustomer = await recordCustomerPayment(
      db,
      defaultWorkspaceId,
      customer.id,
      { amount: 150, paymentMethod: 'bank_transfer', note: 'Bank slip #92' },
      'Tester',
    );
    expect(updatedCustomer.totalDue).toBe(0);

    const settledOrder = await getOrderDetails(db, defaultWorkspaceId, order1.id);
    expect(settledOrder.dueAmount).toBe(0);
    expect(settledOrder.paymentStatus).toBe('paid');
  });

  it('hashes passwords with scrypt and rejects tampered Bearer tokens', () => {
    const hash = hashPassword('StrongPass#2026');
    expect(verifyPassword('StrongPass#2026', hash)).toBe(true);
    expect(verifyPassword('WrongPassword', hash)).toBe(false);

    const token = signAuthToken({
      id: 1,
      workspaceId: 1,
      name: 'Admin',
      email: 'admin@test.com',
      role: 'admin',
    });
    const verified = verifyAuthToken(token);
    expect(verified?.email).toBe('admin@test.com');
    expect(verified?.workspaceId).toBe(1);

    const tampered = `${token.slice(0, -3)}xyz`;
    expect(verifyAuthToken(tampered)).toBeNull();
  });

  it('escapes formula injection characters in CSV exports', async () => {
    const p1 = await createProduct(
      db,
      defaultWorkspaceId,
      { sku: 'SAFE-1', name: 'Bolt', category: 'Hardware', unitPrice: 10, costPrice: 5, stock: 50, reorderLevel: 5 },
      'Tester',
    );
    const maliciousCustomer = await createCustomer(
      db,
      defaultWorkspaceId,
      { name: '=CMD("calc")', phone: '+8801700000009', company: '', creditLimit: 500 },
      'Tester',
    );
    await createOrder(
      db,
      defaultWorkspaceId,
      {
        customerId: maliciousCustomer.id,
        items: [{ productId: p1.id, quantity: 1 }],
        discountAmount: 0,
        paidAmount: 10,
        paymentMethod: 'cash',
        notes: '',
      },
      'Tester',
    );

    const csv = await exportOrdersToCsv(db, defaultWorkspaceId);
    expect(csv).toContain(`"'=CMD(""calc"")"`);
  });

  it('enforces authentication, strict cross-workspace data isolation, CORS allowlisting, and RBAC', async () => {
    const app = createApp(db, { corsOrigins: ['https://ledgerops-web.vercel.app'] });
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const requestJson = async (path: string, method = 'GET', body?: unknown, token?: string) => {
      const headers: Record<string, string> = {};
      if (body) headers['Content-Type'] = 'application/json';
      if (token) headers.Authorization = `Bearer ${token}`;
      const res = await fetch(`${baseUrl}${path}`, {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      return { status: res.status, data: text ? JSON.parse(text) : null };
    };

    try {
      const allowedPreflight = await fetch(`${baseUrl}/api/auth/status`, {
        method: 'OPTIONS',
        headers: { Origin: 'https://ledgerops-web.vercel.app' },
      });
      expect(allowedPreflight.status).toBe(204);
      expect(allowedPreflight.headers.get('access-control-allow-origin')).toBe(
        'https://ledgerops-web.vercel.app',
      );

      const blockedPreflight = await fetch(`${baseUrl}/api/auth/status`, {
        method: 'OPTIONS',
        headers: { Origin: 'https://untrusted-origin.example' },
      });
      expect(blockedPreflight.status).toBe(403);
      expect(blockedPreflight.headers.get('access-control-allow-origin')).toBeNull();

      for (const readRoute of [
        '/api/dashboard',
        '/api/products',
        '/api/customers',
        '/api/orders',
        '/api/audit-logs',
        '/api/export/orders.csv',
      ]) {
        const res = await fetch(`${baseUrl}${readRoute}`);
        expect(res.status).toBe(401);
      }

      // 1. User A claims Workspace #1
      const ownerA = await requestJson('/api/auth/bootstrap', 'POST', {
        name: 'Owner A',
        email: 'ownera@ledgerops.test',
        password: 'Password123',
        workspaceName: 'Alpha Traders',
      });
      expect(ownerA.status).toBe(201);
      expect(ownerA.data.user.role).toBe('admin');

      const prodA = await requestJson(
        '/api/products',
        'POST',
        { sku: 'SHARED-1', name: 'Alpha Private Item', category: 'Tools', unitPrice: 50, costPrice: 25, stock: 10 },
        ownerA.data.token,
      );
      expect(prodA.status).toBe(201);

      const custA = await requestJson(
        '/api/customers',
        'POST',
        { name: 'Alpha Secret Client', phone: '+8801711000111', creditLimit: 2000 },
        ownerA.data.token,
      );
      expect(custA.status).toBe(201);

      const orderA = await requestJson(
        '/api/orders',
        'POST',
        {
          customerId: custA.data.id,
          items: [{ productId: prodA.data.id, quantity: 2 }],
          discountAmount: 0,
          paidAmount: 40,
          paymentMethod: 'cash',
        },
        ownerA.data.token,
      );
      expect(orderA.status).toBe(201);

      // 2. User B registers publicly -> receives a completely separate isolated Workspace #2
      const userB = await requestJson('/api/auth/register', 'POST', {
        name: 'Owner B',
        email: 'ownerb@otherbiz.test',
        password: 'Password123',
        workspaceName: 'Beta Hardware',
      });
      expect(userB.status).toBe(201);
      expect(userB.data.user.workspaceId).not.toBe(ownerA.data.user.workspaceId);

      // User B sees ZERO of User A's products, customers, orders, dashboard totals, or users
      const dashB = await requestJson('/api/dashboard', 'GET', undefined, userB.data.token);
      expect(dashB.status).toBe(200);
      expect(dashB.data.totalRevenue).toBe(0);
      expect(dashB.data.orderCount).toBe(0);
      expect(dashB.data.customerCount).toBe(0);

      const prodsB = await requestJson('/api/products', 'GET', undefined, userB.data.token);
      expect(prodsB.data.items).toHaveLength(0);

      const custsB = await requestJson('/api/customers', 'GET', undefined, userB.data.token);
      expect(custsB.data.items).toHaveLength(0);

      const ordersB = await requestJson('/api/orders', 'GET', undefined, userB.data.token);
      expect(ordersB.data.items).toHaveLength(0);

      const usersB = await requestJson('/api/users', 'GET', undefined, userB.data.token);
      expect(usersB.data.items).toHaveLength(1);
      expect(usersB.data.items[0].email).toBe('ownerb@otherbiz.test');

      // User B CANNOT access or mutate User A's records by guessing IDs (IDOR blocked -> 404)
      expect((await requestJson(`/api/orders/${orderA.data.id}`, 'GET', undefined, userB.data.token)).status).toBe(404);
      expect(
        (await requestJson(`/api/products/${prodA.data.id}`, 'PATCH', { name: 'Hacked' }, userB.data.token)).status,
      ).toBe(404);
      expect(
        (await requestJson(`/api/products/${prodA.data.id}`, 'DELETE', undefined, userB.data.token)).status,
      ).toBe(404);
      expect(
        (
          await requestJson(
            `/api/customers/${custA.data.id}/payments`,
            'POST',
            { amount: 10, paymentMethod: 'cash' },
            userB.data.token,
          )
        ).status,
      ).toBe(404);
      expect(
        (
          await requestJson(
            `/api/users/${ownerA.data.user.id}/reset-password`,
            'POST',
            { newPassword: 'HackPassword#1' },
            userB.data.token,
          )
        ).status,
      ).toBe(404);

      // User B can use the same SKU in their own isolated workspace without collision
      const prodB = await requestJson(
        '/api/products',
        'POST',
        { sku: 'SHARED-1', name: 'Beta Own Item', category: 'Tools', unitPrice: 80, costPrice: 40, stock: 5 },
        userB.data.token,
      );
      expect(prodB.status).toBe(201);

      // 3. Owner A invites a Staff operator inside Workspace #1; RBAC & refresh cookies enforced
      const staffCreate = await requestJson(
        '/api/users',
        'POST',
        { name: 'Staff A', email: 'staffa@ledgerops.test', password: 'Password123', role: 'staff' },
        ownerA.data.token,
      );
      expect(staffCreate.status).toBe(201);
      expect(staffCreate.data.workspaceId).toBe(ownerA.data.user.workspaceId);

      const staffLogin = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'staffa@ledgerops.test', password: 'Password123' }),
      });
      expect(staffLogin.status).toBe(200);
      const staffLoginJson = (await staffLogin.json()) as { token: string; user: { role: string } };
      expect(staffLoginJson.user.role).toBe('staff');

      // Staff A cannot delete Workspace #1 products or view /api/users
      expect(
        (await requestJson(`/api/products/${prodA.data.id}`, 'DELETE', undefined, staffLoginJson.token)).status,
      ).toBe(403);
      expect((await requestJson('/api/users', 'GET', undefined, staffLoginJson.token)).status).toBe(403);

      // Verify HttpOnly refresh cookie + CSRF guard
      const setCookie = staffLogin.headers.get('set-cookie') ?? '';
      expect(setCookie).toContain('ledgerops_refresh=');
      expect(setCookie.toLowerCase()).toContain('httponly');
      const cookiePair = setCookie.split(';')[0];

      const refreshMissingHeader = await fetch(`${baseUrl}/api/auth/refresh`, {
        method: 'POST',
        headers: { Cookie: cookiePair },
      });
      expect(refreshMissingHeader.status).toBe(403);

      const refreshOk = await fetch(`${baseUrl}/api/auth/refresh`, {
        method: 'POST',
        headers: {
          Cookie: cookiePair,
          'X-Requested-With': 'XMLHttpRequest',
        },
      });
      expect(refreshOk.status).toBe(200);
      const refreshedData = (await refreshOk.json()) as { token: string; user: { email: string } };
      expect(refreshedData.user.email).toBe('staffa@ledgerops.test');

      const changePass = await requestJson(
        '/api/auth/change-password',
        'POST',
        { currentPassword: 'Password123', newPassword: 'UpdatedPass#2026' },
        refreshedData.token,
      );
      expect(changePass.status).toBe(204);

      const adminReset = await requestJson(
        `/api/users/${staffCreate.data.id}/reset-password`,
        'POST',
        { newPassword: 'TempReset#2026' },
        ownerA.data.token,
      );
      expect(adminReset.status).toBe(200);

      const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
        method: 'POST',
        headers: {
          Cookie: cookiePair,
          'X-Requested-With': 'XMLHttpRequest',
        },
      });
      expect(logoutRes.status).toBe(204);
      expect(logoutRes.headers.get('set-cookie')).toContain('Max-Age=0');
    } finally {
      server.close();
    }
  });
});
