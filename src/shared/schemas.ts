import { z } from 'zod';

export const ProductCreateSchema = z.object({
  sku: z
    .string()
    .trim()
    .min(2, 'SKU must be at least 2 characters')
    .max(32, 'SKU cannot exceed 32 characters')
    .regex(/^[A-Za-z0-9_-]+$/, 'SKU may only contain letters, numbers, hyphens, and underscores'),
  name: z.string().trim().min(2, 'Product name is required').max(120),
  category: z.string().trim().min(2, 'Category is required').max(60),
  unitPrice: z.coerce.number().positive('Unit price must be greater than 0').max(1_000_000),
  costPrice: z.coerce.number().nonnegative('Cost price cannot be negative').max(1_000_000),
  stock: z.coerce.number().int('Stock must be a whole number').min(0, 'Stock cannot be negative').max(1_000_000),
  reorderLevel: z.coerce.number().int().min(0).max(100_000).default(10),
});

export const ProductUpdateSchema = ProductCreateSchema.partial().omit({ stock: true });

export const StockAdjustmentSchema = z.object({
  delta: z.coerce
    .number()
    .int('Adjustment must be a whole number')
    .refine((n) => n !== 0, 'Adjustment delta cannot be zero'),
  reason: z.string().trim().min(3, 'Please provide a brief reason').max(200),
});

export const CustomerCreateSchema = z.object({
  name: z.string().trim().min(2, 'Customer name is required').max(120),
  phone: z
    .string()
    .trim()
    .min(6, 'Phone number is too short')
    .max(24, 'Phone number is too long')
    .regex(/^[+0-9\s()-]+$/, 'Phone number contains invalid characters'),
  company: z.string().trim().max(120).optional().default(''),
  creditLimit: z.coerce.number().nonnegative('Credit limit cannot be negative').max(10_000_000).default(5000),
});

export const OrderItemInputSchema = z.object({
  productId: z.coerce.number().int().positive(),
  quantity: z.coerce.number().int().positive('Quantity must be at least 1').max(10_000),
});

export const OrderCreateSchema = z.object({
  customerId: z.coerce.number().int().positive(),
  items: z.array(OrderItemInputSchema).min(1, 'At least one item is required').max(50),
  discountAmount: z.coerce.number().nonnegative().max(1_000_000).default(0),
  paidAmount: z.coerce.number().nonnegative('Paid amount cannot be negative').max(10_000_000),
  paymentMethod: z.enum(['cash', 'bank_transfer', 'mobile_banking', 'card']).default('cash'),
  notes: z.string().trim().max(300).optional().default(''),
});

export const CustomerPaymentSchema = z.object({
  amount: z.coerce.number().positive('Payment amount must be greater than 0').max(10_000_000),
  paymentMethod: z.enum(['cash', 'bank_transfer', 'mobile_banking', 'card']).default('cash'),
  note: z.string().trim().max(240).optional().default(''),
});

export const AuthBootstrapSchema = z.object({
  name: z.string().trim().min(2, 'Name is required').max(80),
  email: z.string().trim().email('Valid email is required').max(120),
  password: z.string().min(8, 'Password must be at least 8 characters').max(128),
  workspaceName: z.string().trim().max(80).optional(),
});

export const AuthLoginSchema = z.object({
  email: z.string().trim().email('Valid email is required').max(120),
  password: z.string().min(1, 'Password is required').max(128),
});

export const AuthPasscodeLoginSchema = z.object({
  passcode: z.string().min(1, 'Passcode is required').max(128),
});

export const ChangePasswordSchema = z.object({
  currentPassword: z.string().min(1, 'Current password is required').max(128),
  newPassword: z.string().min(8, 'New password must be at least 8 characters').max(128),
});

export const AdminResetPasswordSchema = z.object({
  newPassword: z.string().min(8, 'Temporary password must be at least 8 characters').max(128),
});

export const UserRoleUpdateSchema = z.object({
  role: z.enum(['admin', 'staff']),
});

export const TeamMemberCreateSchema = z.object({
  name: z.string().trim().min(2, 'Name is required').max(80),
  email: z.string().trim().email('Valid email is required').max(120),
  password: z.string().min(8, 'Password must be at least 8 characters').max(128),
  role: z.enum(['admin', 'staff']).default('staff'),
});

export type ProductCreateInput = z.infer<typeof ProductCreateSchema>;
export type ProductUpdateInput = z.infer<typeof ProductUpdateSchema>;
export type StockAdjustmentInput = z.infer<typeof StockAdjustmentSchema>;
export type CustomerCreateInput = z.infer<typeof CustomerCreateSchema>;
export type OrderCreateInput = z.infer<typeof OrderCreateSchema>;
export type CustomerPaymentInput = z.infer<typeof CustomerPaymentSchema>;

export interface Product {
  id: number;
  sku: string;
  name: string;
  category: string;
  unitPrice: number;
  costPrice: number;
  stock: number;
  reorderLevel: number;
  updatedAt: string;
}

export interface Customer {
  id: number;
  name: string;
  phone: string;
  company: string;
  creditLimit: number;
  totalDue: number;
  totalSpent: number;
  createdAt: string;
}

export interface OrderItemDetail {
  id: number;
  productId: number;
  sku: string;
  productName: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
}

export interface OrderSummary {
  id: number;
  invoiceNumber: string;
  customerId: number;
  customerName: string;
  subtotal: number;
  discountAmount: number;
  totalAmount: number;
  paidAmount: number;
  dueAmount: number;
  paymentStatus: 'paid' | 'partial' | 'due';
  notes: string;
  createdBy: string;
  createdAt: string;
}

export interface OrderDetail extends OrderSummary {
  items: OrderItemDetail[];
}

export interface AuditLogEntry {
  id: number;
  actor: string;
  action: string;
  entityType: string;
  entityLabel: string;
  details: string;
  createdAt: string;
}

export interface RevenueDayPoint {
  day: string;
  revenue: number;
  collected: number;
}

export interface DashboardSummary {
  totalRevenue: number;
  totalCollected: number;
  totalOutstandingDue: number;
  lowStockCount: number;
  outOfStockCount: number;
  orderCount: number;
  customerCount: number;
  revenueSeries: RevenueDayPoint[];
  recentOrders: OrderSummary[];
  lowStockProducts: Product[];
}

export interface UserProfile {
  id: number;
  workspaceId: number;
  workspaceName?: string;
  name: string;
  email: string;
  role: 'admin' | 'staff';
}

export interface TeamMember extends UserProfile {
  createdAt: string;
}

export interface AuthStatus {
  needsBootstrap: boolean;
  envPasscodeConfigured: boolean;
}
