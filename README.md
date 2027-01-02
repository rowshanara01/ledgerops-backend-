#### LedgerOps Backend API — Multi-Tenant Inventory, Order & Credit Ledger ####

**** LedgerOps Backend**** is a production-grade REST API server built with **** Node.js 22 + Express + TypeScript****. It is ready to be deployed separately on **** Koyeb, Render or Railway ****,        and works with both a free remote **PostgreSQL (`DATABASE_URL`)**** database and a local **** SQLite (`node:sqlite`)**** database.

####  Live Demo ####

| | Link |
| :--- | :--- |
|  **** Live APIs (Backend)**** | [https://your-api.onrender.com](https://your-api.onrender.com) |****
|  **** Health Check **** | [https://your-api.onrender.com/api/health](https://your-api.onrender.com/api/health) | ****
|  **** Live App (Frontend) **** | [https://your-app.vercel.app](https://your-app.vercel.app) | ****
|  **** Source Code****| [https://github.com/your-username/ledgerops-backend](https://github.com/your-username/ledgerops-backend) | ****

> Replace the links above with your real URLs after deployment. On a free plan (Render / Koyeb) the server may sleep when idle, so the first request can take a few seconds. Your data is safe because it is stored in PostgreSQL through `DATABASE_URL`.

[![API Status](https://img.shields.io/badge/API-Live-brightgreen)](https://your-api.onrender.com/api/health)
![Node.js](https://img.shields.io/badge/Node.js-22-339933?logo=nodedotjs&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)
![Express](https://img.shields.io/badge/Express-4-000000?logo=express&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-supported-4169E1?logo=postgresql&logoColor=white)

---

#### 1. Problem Understanding ####

#### What problem does it solve, and for whom? ####

For small and medium businesses, wholesale shops and B2B distributors, inventory and credit ledger backends usually carry three major technical risks:

1. **** Race conditions and overselling:**** When several orders arrive at the same time, stock can drop below zero. ****
2. **** Inconsistent accounts and client-side manipulation:**** Prices changed in the browser before skending, or invoices and a customer's total due not matching after partial payments.
3. **** Data leaks across accounts:**** When many people open accounts in the same system, one person could see another's product prices, customer list and sales figures. ****

**** LedgerOps ব্যাকএন্ড **** solves all of these with atomic database transactions, server-authoritative calculations, FIFO payments settlement, and strict **** multi-workspace isolation (`workspace_id`) ****

---

#### 2. Packages and Modules Installed, and What Each One Is For ####

| Package / Module | Version | Purpose |
| :--- | :--- | :--- |
| ****`express` **** | `^4.21.2` | REST API routing, sliding-window rate limiter, CORS allow-list, cookie/CSRF middleware and a centralized error handler. | ****
| ****`pg`**** | `^8.13.1` | Remote **** PostgreSQL**** connection pool in production (Neon / Koyeb Postgres / Render / Supabase), parameterized queries and `FOR UPDATE` transactions.| 
| ****` zod` **** | `^4.6.7` | Runtime validation of every API request body and safe `400 VALIDATION_ERROR` responses. | ****
| ****`dotenv`*
 **** | `^17.2.3` | Loads `PORT`, `DATABASE_URL`, `CORS_ORIGIN`, `SESSION_SECRET`, `ADMIN_PASSCODE` and `SEED_DEMO_DATA` from `.env`. | ****
| **** `node:sqlite` (built-in) ****| Node 22+ | Local development and in-memory (`:memory:`) integration tests with no external server. | ****
| **** `node:crypto` (built-in) **** | Node 22+ | 16-byte random salt + `scryptSync` password hashing, `timingSafeEqual`, and HMAC-SHA256 access/refresh token signing. | ****
| **** `vitest`, `tsx`, `typescript`, `@types/ **** | Dev | Automated integration/security tests (`npm test`), the dev server (`tsx`) and strict type checking (`tsc --noEmit`). | ****

---

####. Languages, Frameworks and Databases Used, and Why (Pros and Cons) ####

#### 3.1 Programming Language: **** TypeScript (Node.js v22) ####

- **** Why it is used: **** The shared `src/shared/schemas.ts` model keeps API input, output and the database service type-safe. In particular, `workspaceId` is a required parameter in           service function, so a missed isolation check is caught at compile time. ****
- **** Pros:**** Node.js 22 can run `.ts` natively, type safety reduces bugs, and the code is easier to maintain. ****
- **** Cons:** To keep external JSON input safe, `Zod` runtime validation must be written in addition to compile-time types. ****

#### 3.2 Backend Framework:Express.js ####

- **** Why it is used: **** It is lightweight, fast and fully transparent, so the custom layered architecture (`app.ts` + `auth.ts` + `ledgerService.ts` + `db.ts`) and the security               middleware could be controlled without unnecessary abstraction. ****
- **** Pros: **** Low memory usage (ideal for free-tier cloud), flexible middleware and fast response times. ****
- **** Cons:**** No built-in schema validation or DI container, so `Zod` and a centralized error boundary were added. ****

#### .3 Database: **** Dual PostgreSQL (`pg`) + SQLite (`node:sqlite`) ****

- **** hy it is used:**** An inventory and credit ledger needs **** ACID transactions**, **row locking** and **foreign key / CHECK constraints**. To keep data even when free cloud             services  restart or sleep, production uses ***** PostgreSQL (`DATABASE_URL`)**, while local development and tests use zero-config **** +SQLite ****.
- **** Pros:****
  1. **** With `DATABASE_URL` set, no data is lost on server restart or redeploy. ****
  2. `**** FOR UPDATE` in PostgreSQL and a `BEGIN IMMEDIATE` mutex in SQLite fully prevent concurrent overselling. ****
  3. ` **** npm test` runs in memory in a few seconds with no separate database. ****
- **** Cons: **** Because it uses a raw SQL adapter, code must stay compatible with both dialects (`?` vs `$1`, `RETURNING id`).  ****

---

#### 4. Database Schema and REST API Endpoints ####

#### 4.1 Relational Database Schema (Multi-Workspace Scoped) ####

-**** `workspaces` (`id`, `name`, `created_at`) ****
- **** `users` (`id`, `workspace_id`, `name`, `email UNIQUE`, `password_hash`, `role` [`admin` | `staff`]) ****
- **** `products` (`id`, `workspace_id`, `sku`, `name`, `category`, `unit_price`, `cost_price`, `stock >= 0`, `reorder_level`, `UNIQUE(workspace_id, sku)`) ****
- **** `customers` (`id`, `workspace_id`, `name`, `phone`, `company`, `credit_limit`, `total_due >= 0`, `total_spent`)
- **** `orders` (`id`, `workspace_id`, `invoice_number`, `customer_id`, `subtotal`, `discount_amount`, `total_amount`, `paid_amount`, `due_amount`, `payment_status`,              `                UNIQUE(workspace_id,         invoice_number)`)
- **** `order_items` (`id`, `order_id`, `product_id`, `sku`, `product_name`, `quantity`, `unit_price`, `line_total`) ****
- **** `payments` (`id`, `workspace_id`, `customer_id`, `order_id`, `amount`, `payment_method`, `note`, `recorded_by`)
- **** `audit_logs` (`id`, `workspace_id`, `actor`, `action`, `entity_type`, `entity_label`, `details`, `created_at`)

#### 4.2 REST API Endpoints and RBAC Policy ####

| Method and Route | Access Policy | Purpose |
| :--- | :--- | :--- |
| ****  `GET /` & `GET /api/health` | Public | Server status and the active database dialect (`postgres` / `sqlite`).**** |
| **** `GET /api/auth/status` | Public | Checks whether the first admin bootstrap is still needed. | ****
| **** `POST /api/auth/bootstrap` | Public (one-time) | Creates the first workspace and admin; locked afterwards with `409`. | ****
| **** `POST /api/auth/register` | Public | Creates a completely separate private workspace for the registering user (`role: admin`). | ****
| **** `POST /api/auth/login` | Public | Verifies email + password (`scrypt`) and issues a short-lived Bearer token and an `HttpOnly` refresh cookie. |
| `POST /api/auth/refresh` & `/logout` | Cookie + CSRF header | Issues a new token from the refresh cookie, or clears it (with `X-Requested-With` and `Origin` checks). |
| **** `POST /api/auth/change-password` | Bearer auth | Verifies the current password and sets a new one. |
| **** `GET/POST /api/users`, `/api/users/:id/*` | **Admin only (own workspace)** | Add staff/admins, reset passwords and change roles inside your own workspace. |
| **** `GET /api/dashboard` | Bearer auth (scoped) | Revenue, collections, dues, 14-day chart and low-stock summary for your own workspace. |
| **** `GET/POST/PATCH /api/products` & `adjust-stock` | Bearer auth (scoped) | Product CRUD and stock updates with audit reasons in your own workspace. |
| **** `DELETE /api/products/:id` | **Admin only (`403` for staff)** | Removes an unused SKU from your own workspace (`409` protects invoiced products). |
| **** `GET/POST /api/customers` & `payments` | Bearer auth (scoped) | Customer list and FIFO due collection in your own workspace. |
| **** `GET/POST /api/orders` & `/api/orders/:id` | Bearer auth (scoped) | Atomic multi-item order checkout and invoice details. |
| `GET /api/audit-logs` & `/api/export/orders.csv` | Bearer auth (scoped) | Audit log and formula-safe CSV export for your own workspace. |

---

#### 5. End-to-End Security and Operational Flow ####

1. **** Workspace isolation:**** Every token carries a signed `workspaceId` (`ws`), and every server query includes `WHERE workspace_id = ?`. Viewing another user's data, or changing it by guessing IDs (IDOR), is therefore impossible. ****
2. **** Refresh-safe auth + CSRF guard:** The access token lives in memory, and the refresh cookie is `HttpOnly` (`SameSite=None; Secure; Partitioned` over HTTPS). Cookie routes require an `X-Requested-With: XMLHttpRequest` header and an `Origin` check. ****
3. **** Clean production start (`SEED_DEMO_DATA`):** With `NODE_ENV=production`, no demo products or customers are seeded unless `SEED_DEMO_DATA=true`. On `SIGTERM`/`SIGINT` the             database connection is closed safely. ****

---

####  6. Local Run and Free Cloud Deployment (Koyeb / Render + Neon Postgres) ####

#### Run and Test Locally ####

```bash
npm install
cp .env.example .env
npm test        #### Vitest integration, isolation and security tests
npm run lint    #### tsc --noEmit
npm run dev     # http://localhost:8000
```

#### Free Persistent Cloud Deployment (data survives server restarts) ####

1.  **** Create a remote PostgreSQL database:** Open a free database on [Neon.tech](https://neon.tech) or Koyeb Postgres and copy the `DATABASE_URL`. ****
2.  **** Deploy the backend (Render or Koyeb): ****
   - **** Push this `backend` folder to a separate GitHub repository. ****
   - **** Render: **** Use `render.yaml`, or a Node Web Service (`Build: npm install --omit=dev`, `Start: npm start`). ****
   - **** Koyeb:** Deploy using the `Dockerfile` (port `8000`). ****
3.   **** Set the environment variables: ****
   - **** `NODE_ENV` = `production` ****
   - **** `DATABASE_URL` = your Neon / Koyeb PostgreSQL connection URL ****
   - **** `SESSION_SECRET` = a random secret string of at least 16 characters ****
   - **** `CORS_ORIGIN` = your Vercel frontend URL (for example `https://ledgerops.vercel.app`) ****
   - **** `SEED_DEMO_DATA` = `false` ****
4.  **** erify the deployment:** Open `https://your-api.onrender.com/api/health` and confirm it reports the `postgres` dialect. ****
5.  **** Add your live link:** Paste the deployed API URL into the **Live Demo** section at the top of this README. ****

---

#### 7. Current Limitations and Roadmap ####

#### Limitations ####

1. The in-memory sliding-window rate limiter runs on a single instance. For multi-node clustering, a Redis-based rate limiter is needed.
2. Free cloud services may go to sleep when idle (the first request can take 2-5 seconds), but no data is lost because `DATABASE_URL` is connected.

#### future Roadmap ####

- Redis distributed rate limiting and a token revocation list
- Email invite links and automatic password reset emails
- Multi-warehouse stock tracking and PDF invoice export

---

####  License ####

This project is licensed under the MIT License.
