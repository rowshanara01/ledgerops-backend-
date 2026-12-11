import { hashPassword, verifyPassword } from './auth.ts';
import { utcNowString, type DbClient, type DbExecutor } from './db.ts';
import type {
  AuditLogEntry,
  Customer,
  CustomerCreateInput,
  CustomerPaymentInput,
  DashboardSummary,
  OrderCreateInput,
  OrderDetail,
  OrderItemDetail,
  OrderSummary,
  Product,
  ProductCreateInput,
  ProductUpdateInput,
  RevenueDayPoint,
  StockAdjustmentInput,
  TeamMember,
} from '../shared/schemas.ts';

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function mapProductRow(row: Record<string, unknown>): Product {
  return {
    id: Number(row.id),
    sku: String(row.sku),
    name: String(row.name),
    category: String(row.category),
    unitPrice: roundMoney(Number(row.unit_price)),
    costPrice: roundMoney(Number(row.cost_price)),
    stock: Number(row.stock),
    reorderLevel: Number(row.reorder_level),
    updatedAt: String(row.updated_at),
  };
}

function mapCustomerRow(row: Record<string, unknown>): Customer {
  return {
    id: Number(row.id),
    name: String(row.name),
    phone: String(row.phone),
    company: String(row.company ?? ''),
    creditLimit: roundMoney(Number(row.credit_limit)),
    totalDue: roundMoney(Number(row.total_due)),
    totalSpent: roundMoney(Number(row.total_spent)),
    createdAt: String(row.created_at),
  };
}

function mapOrderRow(row: Record<string, unknown>): OrderSummary {
  return {
    id: Number(row.id),
    invoiceNumber: String(row.invoice_number),
    customerId: Number(row.customer_id),
    customerName: String(row.customer_name),
    subtotal: roundMoney(Number(row.subtotal)),
    discountAmount: roundMoney(Number(row.discount_amount)),
    totalAmount: roundMoney(Number(row.total_amount)),
    paidAmount: roundMoney(Number(row.paid_amount)),
    dueAmount: roundMoney(Number(row.due_amount)),
    paymentStatus: row.payment_status as 'paid' | 'partial' | 'due',
    notes: String(row.notes ?? ''),
    createdBy: String(row.created_by),
    createdAt: String(row.created_at),
  };
}

async function recordAudit(
  db: DbExecutor,
  workspaceId: number,
  actor: string,
  action: string,
  entityType: string,
  entityLabel: string,
  details: string,
): Promise<void> {
  await db.execute(
    `
    INSERT INTO audit_logs (workspace_id, actor, action, entity_type, entity_label, details, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `,
    [workspaceId, actor, action, entityType, entityLabel, details, utcNowString()],
  );
}

export async function listProducts(
  db: DbExecutor,
  workspaceId: number,
  search = '',
  stockFilter = 'all',
): Promise<Product[]> {
  const conditions: string[] = ['workspace_id = ?'];
  const params: Array<string | number> = [workspaceId];

  if (search.trim()) {
    const pattern = `%${search.trim().toLowerCase()}%`;
    conditions.push('(LOWER(name) LIKE ? OR LOWER(sku) LIKE ? OR LOWER(category) LIKE ?)');
    params.push(pattern, pattern, pattern);
  }

  if (stockFilter === 'low') {
    conditions.push('stock > 0 AND stock <= reorder_level');
  } else if (stockFilter === 'out') {
    conditions.push('stock = 0');
  } else if (stockFilter === 'in') {
    conditions.push('stock > reorder_level');
  }

  const whereClause = `WHERE ${conditions.join(' AND ')}`;
  const rows = await db.queryAll(`SELECT * FROM products ${whereClause} ORDER BY id DESC`, params);

  return rows.map(mapProductRow);
}

export async function createProduct(
  db: DbClient,
  workspaceId: number,
  input: ProductCreateInput,
  actor: string,
): Promise<Product> {
  const existing = await db.queryOne<{ id: number }>(
    'SELECT id FROM products WHERE workspace_id = ? AND UPPER(sku) = UPPER(?)',
    [workspaceId, input.sku],
  );
  if (existing) {
    throw new AppError(409, 'DUPLICATE_SKU', `SKU "${input.sku}" already exists in your workspace.`);
  }

  const now = utcNowString();
  const createdId = await db.insertReturningId(
    `
      INSERT INTO products (workspace_id, sku, name, category, unit_price, cost_price, stock, reorder_level, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    [
      workspaceId,
      input.sku.toUpperCase(),
      input.name,
      input.category,
      roundMoney(input.unitPrice),
      roundMoney(input.costPrice),
      input.stock,
      input.reorderLevel,
      now,
    ],
  );

  const created = (await db.queryOne('SELECT * FROM products WHERE id = ? AND workspace_id = ?', [
    createdId,
    workspaceId,
  ]))!;
  await recordAudit(
    db,
    workspaceId,
    actor,
    'CREATE_PRODUCT',
    'product',
    input.sku.toUpperCase(),
    `Added "${input.name}" with initial stock ${input.stock} at $${roundMoney(input.unitPrice)}.`,
  );
  return mapProductRow(created);
}

export async function updateProduct(
  db: DbClient,
  workspaceId: number,
  id: number,
  input: ProductUpdateInput,
  actor: string,
): Promise<Product> {
  const current = await db.queryOne('SELECT * FROM products WHERE id = ? AND workspace_id = ?', [
    id,
    workspaceId,
  ]);
  if (!current) {
    throw new AppError(404, 'PRODUCT_NOT_FOUND', 'Product not found.');
  }

  const nextSku = input.sku ? input.sku.toUpperCase() : String(current.sku);
  if (nextSku !== String(current.sku)) {
    const conflict = await db.queryOne(
      'SELECT id FROM products WHERE workspace_id = ? AND UPPER(sku) = UPPER(?) AND id != ?',
      [workspaceId, nextSku, id],
    );
    if (conflict) {
      throw new AppError(
        409,
        'DUPLICATE_SKU',
        `SKU "${nextSku}" is already assigned to another item.`,
      );
    }
  }

  await db.execute(
    `
    UPDATE products
    SET sku = ?, name = ?, category = ?, unit_price = ?, cost_price = ?, reorder_level = ?, updated_at = ?
    WHERE id = ? AND workspace_id = ?
  `,
    [
      nextSku,
      input.name ?? String(current.name),
      input.category ?? String(current.category),
      input.unitPrice !== undefined ? roundMoney(input.unitPrice) : Number(current.unit_price),
      input.costPrice !== undefined ? roundMoney(input.costPrice) : Number(current.cost_price),
      input.reorderLevel !== undefined ? input.reorderLevel : Number(current.reorder_level),
      utcNowString(),
      id,
      workspaceId,
    ],
  );

  await recordAudit(
    db,
    workspaceId,
    actor,
    'UPDATE_PRODUCT',
    'product',
    nextSku,
    `Updated catalog details for ${input.name ?? current.name}.`,
  );
  const updated = (await db.queryOne('SELECT * FROM products WHERE id = ? AND workspace_id = ?', [
    id,
    workspaceId,
  ]))!;
  return mapProductRow(updated);
}

export async function adjustProductStock(
  db: DbClient,
  workspaceId: number,
  id: number,
  input: StockAdjustmentInput,
  actor: string,
): Promise<Product> {
  return db.withTransaction(async (tx) => {
    const lockSuffix = tx.dialect === 'postgres' ? ' FOR UPDATE' : '';
    const current = await tx.queryOne(
      `SELECT * FROM products WHERE id = ? AND workspace_id = ?${lockSuffix}`,
      [id, workspaceId],
    );
    if (!current) {
      throw new AppError(404, 'PRODUCT_NOT_FOUND', 'Product not found.');
    }

    const currentStock = Number(current.stock);
    const nextStock = currentStock + input.delta;
    if (nextStock < 0) {
      throw new AppError(
        409,
        'NEGATIVE_STOCK',
        `Cannot reduce stock by ${Math.abs(input.delta)}; only ${currentStock} units available.`,
      );
    }

    await tx.execute(
      'UPDATE products SET stock = ?, updated_at = ? WHERE id = ? AND workspace_id = ?',
      [nextStock, utcNowString(), id, workspaceId],
    );
    await recordAudit(
      tx,
      workspaceId,
      actor,
      'ADJUST_STOCK',
      'product',
      String(current.sku),
      `Stock changed from ${currentStock} to ${nextStock} (${input.delta > 0 ? '+' : ''}${input.delta}). Reason: ${input.reason}`,
    );

    const updated = (await tx.queryOne('SELECT * FROM products WHERE id = ? AND workspace_id = ?', [
      id,
      workspaceId,
    ]))!;
    return mapProductRow(updated);
  });
}

export async function deleteProduct(
  db: DbClient,
  workspaceId: number,
  id: number,
  actor: string,
): Promise<void> {
  const current = await db.queryOne('SELECT * FROM products WHERE id = ? AND workspace_id = ?', [
    id,
    workspaceId,
  ]);
  if (!current) {
    throw new AppError(404, 'PRODUCT_NOT_FOUND', 'Product not found.');
  }

  const usedInOrder = await db.queryOne<{ count: number | string }>(
    `
      SELECT COUNT(*) as count
      FROM order_items oi
      JOIN orders o ON o.id = oi.order_id
      WHERE oi.product_id = ? AND o.workspace_id = ?
    `,
    [id, workspaceId],
  );
  if (Number(usedInOrder?.count ?? 0) > 0) {
    throw new AppError(
      409,
      'PRODUCT_REFERENCED',
      'Cannot delete a product that appears on historical invoices. Adjust stock to 0 instead.',
    );
  }

  await db.execute('DELETE FROM products WHERE id = ? AND workspace_id = ?', [id, workspaceId]);
  await recordAudit(
    db,
    workspaceId,
    actor,
    'DELETE_PRODUCT',
    'product',
    String(current.sku),
    `Removed ${current.name} from catalog.`,
  );
}

export async function listCustomers(
  db: DbExecutor,
  workspaceId: number,
  search = '',
  dueFilter = 'all',
): Promise<Customer[]> {
  const conditions: string[] = ['workspace_id = ?'];
  const params: Array<string | number> = [workspaceId];

  if (search.trim()) {
    const pattern = `%${search.trim().toLowerCase()}%`;
    conditions.push('(LOWER(name) LIKE ? OR LOWER(company) LIKE ? OR LOWER(phone) LIKE ?)');
    params.push(pattern, pattern, pattern);
  }

  if (dueFilter === 'due') {
    conditions.push('total_due > 0');
  } else if (dueFilter === 'clear') {
    conditions.push('total_due = 0');
  }

  const whereClause = `WHERE ${conditions.join(' AND ')}`;
  const rows = await db.queryAll(
    `SELECT * FROM customers ${whereClause} ORDER BY total_due DESC, id ASC`,
    params,
  );

  return rows.map(mapCustomerRow);
}

export async function createCustomer(
  db: DbClient,
  workspaceId: number,
  input: CustomerCreateInput,
  actor: string,
): Promise<Customer> {
  const createdId = await db.insertReturningId(
    `
      INSERT INTO customers (workspace_id, name, phone, company, credit_limit, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `,
    [
      workspaceId,
      input.name,
      input.phone,
      input.company ?? '',
      roundMoney(input.creditLimit),
      utcNowString(),
    ],
  );

  const created = (await db.queryOne('SELECT * FROM customers WHERE id = ? AND workspace_id = ?', [
    createdId,
    workspaceId,
  ]))!;
  await recordAudit(
    db,
    workspaceId,
    actor,
    'CREATE_CUSTOMER',
    'customer',
    input.name,
    `Created customer account (credit limit $${roundMoney(input.creditLimit)}).`,
  );
  return mapCustomerRow(created);
}

export async function recordCustomerPayment(
  db: DbClient,
  workspaceId: number,
  customerId: number,
  input: CustomerPaymentInput,
  actor: string,
): Promise<Customer> {
  return db.withTransaction(async (tx) => {
    const lockSuffix = tx.dialect === 'postgres' ? ' FOR UPDATE' : '';
    const customerRow = await tx.queryOne(
      `SELECT * FROM customers WHERE id = ? AND workspace_id = ?${lockSuffix}`,
      [customerId, workspaceId],
    );
    if (!customerRow) {
      throw new AppError(404, 'CUSTOMER_NOT_FOUND', 'Customer account not found.');
    }

    const currentDue = roundMoney(Number(customerRow.total_due));
    const paymentAmount = roundMoney(input.amount);

    if (currentDue <= 0) {
      throw new AppError(
        409,
        'NO_OUTSTANDING_DUE',
        'This customer currently has zero outstanding due.',
      );
    }
    if (paymentAmount > currentDue) {
      throw new AppError(
        400,
        'OVERPAYMENT_REJECTED',
        `Payment ($${paymentAmount.toFixed(2)}) exceeds outstanding due ($${currentDue.toFixed(2)}).`,
      );
    }

    // Settle oldest open/partial invoices FIFO inside this workspace
    let remainingToAllocate = paymentAmount;
    const openOrders = await tx.queryAll<{
      id: number;
      paid_amount: number;
      due_amount: number;
    }>(
      `
        SELECT id, paid_amount, due_amount
        FROM orders
        WHERE workspace_id = ? AND customer_id = ? AND due_amount > 0
        ORDER BY id ASC${lockSuffix}
      `,
      [workspaceId, customerId],
    );

    let firstSettledOrderId: number | null = null;
    for (const ord of openOrders) {
      if (remainingToAllocate <= 0) break;
      if (firstSettledOrderId === null) firstSettledOrderId = Number(ord.id);
      const ordDue = roundMoney(Number(ord.due_amount));
      const applied = Math.min(remainingToAllocate, ordDue);
      const nextPaid = roundMoney(Number(ord.paid_amount) + applied);
      const nextDue = roundMoney(ordDue - applied);
      const nextStatus = nextDue === 0 ? 'paid' : 'partial';
      await tx.execute(
        `
        UPDATE orders
        SET paid_amount = ?, due_amount = ?, payment_status = ?
        WHERE id = ? AND workspace_id = ?
      `,
        [nextPaid, nextDue, nextStatus, Number(ord.id), workspaceId],
      );
      remainingToAllocate = roundMoney(remainingToAllocate - applied);
    }

    await tx.execute(
      `
      INSERT INTO payments (workspace_id, customer_id, order_id, amount, payment_method, note, recorded_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `,
      [
        workspaceId,
        customerId,
        firstSettledOrderId,
        paymentAmount,
        input.paymentMethod,
        input.note ?? '',
        actor,
        utcNowString(),
      ],
    );

    const nextCustomerDue = roundMoney(currentDue - paymentAmount);
    await tx.execute('UPDATE customers SET total_due = ? WHERE id = ? AND workspace_id = ?', [
      nextCustomerDue,
      customerId,
      workspaceId,
    ]);

    await recordAudit(
      tx,
      workspaceId,
      actor,
      'RECORD_PAYMENT',
      'customer',
      String(customerRow.name),
      `Collected $${paymentAmount.toFixed(2)} via ${input.paymentMethod}. Remaining due: $${nextCustomerDue.toFixed(2)}.`,
    );

    const updated = (await tx.queryOne('SELECT * FROM customers WHERE id = ? AND workspace_id = ?', [
      customerId,
      workspaceId,
    ]))!;
    return mapCustomerRow(updated);
  });
}

export async function createOrder(
  db: DbClient,
  workspaceId: number,
  input: OrderCreateInput,
  actor: string,
): Promise<OrderDetail> {
  return db.withTransaction(async (tx) => {
    const lockSuffix = tx.dialect === 'postgres' ? ' FOR UPDATE' : '';
    const customerRow = await tx.queryOne(
      `SELECT * FROM customers WHERE id = ? AND workspace_id = ?${lockSuffix}`,
      [input.customerId, workspaceId],
    );
    if (!customerRow) {
      throw new AppError(404, 'CUSTOMER_NOT_FOUND', 'Selected customer does not exist.');
    }

    const mergedItems = new Map<number, number>();
    for (const item of input.items) {
      mergedItems.set(item.productId, (mergedItems.get(item.productId) ?? 0) + item.quantity);
    }

    let subtotal = 0;
    const resolvedItems: Array<{
      productId: number;
      sku: string;
      productName: string;
      quantity: number;
      unitPrice: number;
      lineTotal: number;
    }> = [];

    const now = utcNowString();
    for (const [productId, quantity] of mergedItems.entries()) {
      const product = await tx.queryOne(
        `SELECT * FROM products WHERE id = ? AND workspace_id = ?${lockSuffix}`,
        [productId, workspaceId],
      );
      if (!product) {
        throw new AppError(404, 'PRODUCT_NOT_FOUND', `Product #${productId} was not found.`);
      }

      const updateResult = await tx.execute(
        `
        UPDATE products
        SET stock = stock - ?, updated_at = ?
        WHERE id = ? AND workspace_id = ? AND stock >= ?
      `,
        [quantity, now, productId, workspaceId, quantity],
      );
      if (updateResult.changes === 0) {
        throw new AppError(
          409,
          'INSUFFICIENT_STOCK',
          `Insufficient stock for "${product.name}" (SKU ${product.sku}). Available: ${product.stock}, requested: ${quantity}.`,
        );
      }

      const unitPrice = roundMoney(Number(product.unit_price));
      const lineTotal = roundMoney(unitPrice * quantity);
      subtotal = roundMoney(subtotal + lineTotal);

      resolvedItems.push({
        productId,
        sku: String(product.sku),
        productName: String(product.name),
        quantity,
        unitPrice,
        lineTotal,
      });
    }

    const discountAmount = roundMoney(input.discountAmount);
    if (discountAmount > subtotal) {
      throw new AppError(400, 'INVALID_DISCOUNT', 'Discount cannot exceed order subtotal.');
    }

    const totalAmount = roundMoney(subtotal - discountAmount);
    const paidAmount = roundMoney(input.paidAmount);
    if (paidAmount > totalAmount) {
      throw new AppError(
        400,
        'OVERPAYMENT_REJECTED',
        'Paid amount cannot exceed invoice total.',
      );
    }

    const dueAmount = roundMoney(totalAmount - paidAmount);
    const currentDue = roundMoney(Number(customerRow.total_due));
    const creditLimit = roundMoney(Number(customerRow.credit_limit));

    if (dueAmount > 0 && currentDue + dueAmount > creditLimit) {
      throw new AppError(
        409,
        'CREDIT_LIMIT_EXCEEDED',
        `Customer credit limit ($${creditLimit.toFixed(2)}) exceeded. Current due: $${currentDue.toFixed(2)}, new due: $${dueAmount.toFixed(2)}.`,
      );
    }

    const paymentStatus: 'paid' | 'partial' | 'due' =
      dueAmount === 0 ? 'paid' : paidAmount === 0 ? 'due' : 'partial';

    const countRow = await tx.queryOne<{ count: number | string }>(
      'SELECT COUNT(*) as count FROM orders WHERE workspace_id = ?',
      [workspaceId],
    );
    const invoiceNumber = `INV-2026-${1001 + Number(countRow?.count ?? 0)}`;

    const orderId = await tx.insertReturningId(
      `
        INSERT INTO orders (
          workspace_id, invoice_number, customer_id, subtotal, discount_amount,
          total_amount, paid_amount, due_amount, payment_status,
          notes, created_by, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      [
        workspaceId,
        invoiceNumber,
        input.customerId,
        subtotal,
        discountAmount,
        totalAmount,
        paidAmount,
        dueAmount,
        paymentStatus,
        input.notes ?? '',
        actor,
        now,
      ],
    );

    for (const item of resolvedItems) {
      await tx.execute(
        `
        INSERT INTO order_items (order_id, product_id, sku, product_name, quantity, unit_price, line_total)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `,
        [
          orderId,
          item.productId,
          item.sku,
          item.productName,
          item.quantity,
          item.unitPrice,
          item.lineTotal,
        ],
      );
    }

    if (paidAmount > 0) {
      await tx.execute(
        `
        INSERT INTO payments (workspace_id, customer_id, order_id, amount, payment_method, note, recorded_by, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `,
        [
          workspaceId,
          input.customerId,
          orderId,
          paidAmount,
          input.paymentMethod,
          `Payment for ${invoiceNumber}`,
          actor,
          now,
        ],
      );
    }

    await tx.execute(
      `
      UPDATE customers
      SET total_due = total_due + ?, total_spent = total_spent + ?
      WHERE id = ? AND workspace_id = ?
    `,
      [dueAmount, totalAmount, input.customerId, workspaceId],
    );

    await recordAudit(
      tx,
      workspaceId,
      actor,
      'CREATE_ORDER',
      'order',
      invoiceNumber,
      `Created invoice for ${customerRow.name}: Total $${totalAmount.toFixed(2)}, Paid $${paidAmount.toFixed(2)}, Due $${dueAmount.toFixed(2)}.`,
    );

    return getOrderDetails(tx, workspaceId, orderId);
  });
}

export async function listOrders(
  db: DbExecutor,
  workspaceId: number,
  search = '',
  statusFilter = 'all',
): Promise<OrderSummary[]> {
  const conditions: string[] = ['o.workspace_id = ?'];
  const params: Array<string | number> = [workspaceId];

  if (search.trim()) {
    const pattern = `%${search.trim().toLowerCase()}%`;
    conditions.push('(LOWER(o.invoice_number) LIKE ? OR LOWER(c.name) LIKE ?)');
    params.push(pattern, pattern);
  }

  if (statusFilter === 'paid' || statusFilter === 'partial' || statusFilter === 'due') {
    conditions.push('o.payment_status = ?');
    params.push(statusFilter);
  }

  const whereClause = `WHERE ${conditions.join(' AND ')}`;
  const rows = await db.queryAll(
    `
      SELECT o.*, c.name AS customer_name
      FROM orders o
      JOIN customers c ON c.id = o.customer_id AND c.workspace_id = o.workspace_id
      ${whereClause}
      ORDER BY o.id DESC
    `,
    params,
  );

  return rows.map(mapOrderRow);
}

export async function getOrderDetails(
  db: DbExecutor,
  workspaceId: number,
  orderId: number,
): Promise<OrderDetail> {
  const row = await db.queryOne(
    `
      SELECT o.*, c.name AS customer_name
      FROM orders o
      JOIN customers c ON c.id = o.customer_id AND c.workspace_id = o.workspace_id
      WHERE o.id = ? AND o.workspace_id = ?
    `,
    [orderId, workspaceId],
  );

  if (!row) {
    throw new AppError(404, 'ORDER_NOT_FOUND', 'Invoice not found.');
  }

  const itemRows = await db.queryAll(
    'SELECT * FROM order_items WHERE order_id = ? ORDER BY id ASC',
    [orderId],
  );

  const items: OrderItemDetail[] = itemRows.map((r) => ({
    id: Number(r.id),
    productId: Number(r.product_id),
    sku: String(r.sku),
    productName: String(r.product_name),
    quantity: Number(r.quantity),
    unitPrice: roundMoney(Number(r.unit_price)),
    lineTotal: roundMoney(Number(r.line_total)),
  }));

  return {
    ...mapOrderRow(row),
    items,
  };
}

export async function listAuditLogs(
  db: DbExecutor,
  workspaceId: number,
  limit = 30,
): Promise<AuditLogEntry[]> {
  const rows = await db.queryAll(
    'SELECT * FROM audit_logs WHERE workspace_id = ? ORDER BY id DESC LIMIT ?',
    [workspaceId, limit],
  );

  return rows.map((r) => ({
    id: Number(r.id),
    actor: String(r.actor),
    action: String(r.action),
    entityType: String(r.entity_type),
    entityLabel: String(r.entity_label),
    details: String(r.details),
    createdAt: String(r.created_at),
  }));
}

export async function getDashboardSummary(
  db: DbExecutor,
  workspaceId: number,
): Promise<DashboardSummary> {
  const totals = (await db.queryOne<{
    total_revenue: number | string;
    total_collected: number | string;
    total_due: number | string;
    order_count: number | string;
  }>(
    `
    SELECT
      COALESCE(SUM(total_amount), 0) AS total_revenue,
      COALESCE(SUM(paid_amount), 0) AS total_collected,
      COALESCE(SUM(due_amount), 0) AS total_due,
      COUNT(*) AS order_count
    FROM orders
    WHERE workspace_id = ?
  `,
    [workspaceId],
  ))!;

  const stockCounts = (await db.queryOne<{
    low_stock: number | string | null;
    out_of_stock: number | string | null;
  }>(
    `
    SELECT
      SUM(CASE WHEN stock > 0 AND stock <= reorder_level THEN 1 ELSE 0 END) AS low_stock,
      SUM(CASE WHEN stock = 0 THEN 1 ELSE 0 END) AS out_of_stock
    FROM products
    WHERE workspace_id = ?
  `,
    [workspaceId],
  ))!;

  const customerCountRow = (await db.queryOne<{ count: number | string }>(
    'SELECT COUNT(*) as count FROM customers WHERE workspace_id = ?',
    [workspaceId],
  ))!;

  const seriesRows = await db.queryAll<{
    day: string;
    revenue: number | string;
    collected: number | string;
  }>(
    `
    SELECT
      substr(created_at, 1, 10) AS day,
      SUM(total_amount) AS revenue,
      SUM(paid_amount) AS collected
    FROM orders
    WHERE workspace_id = ?
    GROUP BY substr(created_at, 1, 10)
    ORDER BY day ASC
    LIMIT 14
  `,
    [workspaceId],
  );

  const revenueSeries: RevenueDayPoint[] = seriesRows.map((r) => ({
    day: String(r.day),
    revenue: roundMoney(Number(r.revenue)),
    collected: roundMoney(Number(r.collected)),
  }));

  const recentOrders = (await listOrders(db, workspaceId)).slice(0, 6);
  const lowStockRows = await db.queryAll(
    'SELECT * FROM products WHERE workspace_id = ? AND stock <= reorder_level ORDER BY stock ASC, id ASC LIMIT 6',
    [workspaceId],
  );

  return {
    totalRevenue: roundMoney(Number(totals.total_revenue)),
    totalCollected: roundMoney(Number(totals.total_collected)),
    totalOutstandingDue: roundMoney(Number(totals.total_due)),
    lowStockCount: Number(stockCounts.low_stock ?? 0),
    outOfStockCount: Number(stockCounts.out_of_stock ?? 0),
    orderCount: Number(totals.order_count),
    customerCount: Number(customerCountRow.count),
    revenueSeries,
    recentOrders,
    lowStockProducts: lowStockRows.map(mapProductRow),
  };
}

function escapeCsvCell(raw: string | number): string {
  const str = String(raw);
  const safe = /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
  return `"${safe.replace(/"/g, '""')}"`;
}

export async function exportOrdersToCsv(db: DbExecutor, workspaceId: number): Promise<string> {
  const orders = await listOrders(db, workspaceId);
  const header = [
    'Invoice',
    'Customer',
    'Subtotal',
    'Discount',
    'Total',
    'Paid',
    'Due',
    'Status',
    'Created By',
    'Date',
  ];
  const lines = [header.join(',')];
  for (const o of orders) {
    lines.push(
      [
        escapeCsvCell(o.invoiceNumber),
        escapeCsvCell(o.customerName),
        o.subtotal.toFixed(2),
        o.discountAmount.toFixed(2),
        o.totalAmount.toFixed(2),
        o.paidAmount.toFixed(2),
        o.dueAmount.toFixed(2),
        escapeCsvCell(o.paymentStatus),
        escapeCsvCell(o.createdBy),
        escapeCsvCell(o.createdAt),
      ].join(','),
    );
  }
  return lines.join('\n');
}

export async function listTeamMembers(
  db: DbExecutor,
  workspaceId: number,
): Promise<TeamMember[]> {
  const rows = await db.queryAll(
    'SELECT id, workspace_id, name, email, role, created_at FROM users WHERE workspace_id = ? ORDER BY id ASC',
    [workspaceId],
  );
  return rows.map((r) => ({
    id: Number(r.id),
    workspaceId: Number(r.workspace_id),
    name: String(r.name),
    email: String(r.email),
    role: r.role as 'admin' | 'staff',
    createdAt: String(r.created_at),
  }));
}

export async function createTeamMember(
  db: DbClient,
  workspaceId: number,
  input: { name: string; email: string; password: string; role: 'admin' | 'staff' },
  actorName: string,
): Promise<TeamMember> {
  const emailNormalized = input.email.toLowerCase();
  const existing = await db.queryOne('SELECT id FROM users WHERE email = ?', [emailNormalized]);
  if (existing) {
    throw new AppError(409, 'EMAIL_EXISTS', 'An account with this email already exists.');
  }

  const now = utcNowString();
  const passwordHash = hashPassword(input.password);
  const id = await db.insertReturningId(
    `
      INSERT INTO users (workspace_id, name, email, password_hash, role, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `,
    [workspaceId, input.name, emailNormalized, passwordHash, input.role, now],
  );

  await recordAudit(
    db,
    workspaceId,
    actorName,
    'ADD_TEAM_MEMBER',
    'auth',
    emailNormalized,
    `Added ${input.name} (${input.role}) to workspace team.`,
  );

  return {
    id,
    workspaceId,
    name: input.name,
    email: emailNormalized,
    role: input.role,
    createdAt: now,
  };
}

export async function changeUserPassword(
  db: DbClient,
  workspaceId: number,
  userId: number,
  currentPassword: string,
  newPassword: string,
  actorName: string,
): Promise<void> {
  if (userId <= 0) {
    throw new AppError(
      400,
      'PASSCODE_ACCOUNT',
      'Environment passcode sessions cannot change password here; update ADMIN_PASSCODE in server environment.',
    );
  }
  const row = await db.queryOne<{ id: number; email: string; password_hash: string }>(
    'SELECT id, email, password_hash FROM users WHERE id = ? AND workspace_id = ?',
    [userId, workspaceId],
  );
  if (!row) {
    throw new AppError(404, 'USER_NOT_FOUND', 'User account was not found.');
  }
  if (!verifyPassword(currentPassword, row.password_hash)) {
    throw new AppError(401, 'INVALID_CURRENT_PASSWORD', 'Current password is incorrect.');
  }
  if (currentPassword === newPassword) {
    throw new AppError(
      400,
      'PASSWORD_UNCHANGED',
      'New password must be different from your current password.',
    );
  }

  const nextHash = hashPassword(newPassword);
  await db.execute('UPDATE users SET password_hash = ? WHERE id = ? AND workspace_id = ?', [
    nextHash,
    userId,
    workspaceId,
  ]);
  await recordAudit(
    db,
    workspaceId,
    actorName,
    'CHANGE_PASSWORD',
    'auth',
    String(row.email),
    'Account password updated by user.',
  );
}

export async function adminResetMemberPassword(
  db: DbClient,
  workspaceId: number,
  targetUserId: number,
  newPassword: string,
  actorName: string,
): Promise<TeamMember> {
  const row = await db.queryOne<{
    id: number;
    workspace_id: number;
    name: string;
    email: string;
    role: 'admin' | 'staff';
    created_at: string;
  }>('SELECT id, workspace_id, name, email, role, created_at FROM users WHERE id = ? AND workspace_id = ?', [
    targetUserId,
    workspaceId,
  ]);

  if (!row) {
    throw new AppError(404, 'USER_NOT_FOUND', 'Target user account not found.');
  }

  const nextHash = hashPassword(newPassword);
  await db.execute('UPDATE users SET password_hash = ? WHERE id = ? AND workspace_id = ?', [
    nextHash,
    targetUserId,
    workspaceId,
  ]);
  await recordAudit(
    db,
    workspaceId,
    actorName,
    'RESET_USER_PASSWORD',
    'auth',
    String(row.email),
    `Administrator reset password for ${row.name}.`,
  );

  return {
    id: Number(row.id),
    workspaceId: Number(row.workspace_id),
    name: String(row.name),
    email: String(row.email),
    role: row.role,
    createdAt: String(row.created_at),
  };
}

export async function adminUpdateMemberRole(
  db: DbClient,
  workspaceId: number,
  targetUserId: number,
  nextRole: 'admin' | 'staff',
  actorUserId: number,
  actorName: string,
): Promise<TeamMember> {
  return db.withTransaction(async (tx) => {
    const lockSuffix = tx.dialect === 'postgres' ? ' FOR UPDATE' : '';
    const row = await tx.queryOne<{
      id: number;
      workspace_id: number;
      name: string;
      email: string;
      role: 'admin' | 'staff';
      created_at: string;
    }>(
      `SELECT id, workspace_id, name, email, role, created_at FROM users WHERE id = ? AND workspace_id = ?${lockSuffix}`,
      [targetUserId, workspaceId],
    );

    if (!row) {
      throw new AppError(404, 'USER_NOT_FOUND', 'Target user account not found.');
    }

    if (row.role === 'admin' && nextRole === 'staff') {
      const adminCountRow = await tx.queryOne<{ count: number | string }>(
        "SELECT COUNT(*) as count FROM users WHERE workspace_id = ? AND role = 'admin'",
        [workspaceId],
      );
      if (Number(adminCountRow?.count ?? 0) <= 1) {
        throw new AppError(
          409,
          'LAST_ADMIN_PROTECTED',
          'At least one Administrator account must remain active in the workspace.',
        );
      }
      if (Number(row.id) === actorUserId) {
        throw new AppError(
          409,
          'SELF_DEMOTION_BLOCKED',
          'You cannot demote your own currently signed-in Administrator session.',
        );
      }
    }

    await tx.execute('UPDATE users SET role = ? WHERE id = ? AND workspace_id = ?', [
      nextRole,
      targetUserId,
      workspaceId,
    ]);
    await recordAudit(
      tx,
      workspaceId,
      actorName,
      'UPDATE_USER_ROLE',
      'auth',
      String(row.email),
      `Updated role for ${row.name} from ${row.role} to ${nextRole}.`,
    );

    return {
      id: Number(row.id),
      workspaceId: Number(row.workspace_id),
      name: String(row.name),
      email: String(row.email),
      role: nextRole,
      createdAt: String(row.created_at),
    };
  });
}
