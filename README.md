# LedgerOps Backend API — Multi-Tenant Inventory, Order & Credit Ledger

**LedgerOps Backend** হলো **Node.js 22 + Express + TypeScript** দিয়ে তৈরি একটি প্রোডাকশন-গ্রেড REST API সার্ভার। এটি আলাদাভাবে **Koyeb, Render বা Railway**-তে ডিপ্লয় করার জন্য প্রস্তুত এবং ফ্রি রিমোট **PostgreSQL (`DATABASE_URL`)** অথবা লোকাল **SQLite (`node:sqlite`)**—উভয় ডাটাবেজের সাথেই কাজ করে।

---

## ১. সমস্যা ও সমাধান (Problem Understanding)

### কোন সমস্যার সমাধান করছে এবং কাদের জন্য?
ছোট ও মাঝারি ব্যবসা, পাইকারি দোকান ও B2B ডিস্ট্রিবিউটরদের জন্য ইনভেন্টরি ও বাকির (Credit Ledger) ব্যাকএন্ডে সাধারণত ৩টি বড় প্রযুক্তিগত ঝুঁকি থাকে:
1. **Race Condition ও Overselling:** একই সময়ে একাধিক অর্ডার এলে স্টক কমে নেগেটিভ হয়ে যাওয়া।
2. **হিসাবের অসঙ্গতি ও ক্লায়েন্ট-সাইড ম্যানিপুলেশন:** ব্রাউজার থেকে প্রাইস পরিবর্তন করে পাঠানো বা আংশিক পেমেন্টে ইনভয়েস ও ক্রেতার মোট বকেয়া না মেলা।
3. **তথ্য ফাঁস (Cross-Account Leak):** একাধিক ব্যক্তি সিস্টেমে অ্যাকাউন্ট খুললে একজনের পণ্যের দাম, ক্রেতার তালিকা ও বিক্রির হিসাব অন্যজন দেখে ফেলা।

**LedgerOps Backend** অ্যাটমিক ডেটাবেস ট্রানজেকশন, সার্ভার-অথোরিটেটিভ ক্যালকুলেশন, FIFO পেমেন্ট সেটেলমেন্ট এবং স্ট্রিক্ট **Multi-Workspace Isolation (`workspace_id`)**-এর মাধ্যমে এই সবগুলো সমস্যার সমাধান করে।

---

## ২. প্রজেক্ট তৈরি করতে কী কী প্যাকেজ/মডিউল ইনস্টল করা হয়েছে এবং কোনটি কোন কাজের জন্য?

| প্যাকেজ / মডিউল | ভার্সন | কোন কাজের জন্য ইনস্টল/ব্যবহার করা হয়েছে |
| :--- | :--- | :--- |
| **`express`** | `^4.21.2` | REST API রাউটিং, স্লাইডিং-উইন্ডো রেট লিমিটার, CORS অ্যালো-লিস্ট, কুকি/CSRF মিডলওয়্যার এবং সেন্ট্রালাইজড এরর হ্যান্ডলারের জন্য। |
| **`pg`** | `^8.13.1` | প্রোডাকশনে রিমোট **PostgreSQL** (Neon / Koyeb Postgres / Render / Supabase) কানেকশন পুল, প্যারামিটারাইজড কোয়েরি এবং `FOR UPDATE` ট্রানজেকশনের জন্য। |
| **`zod`** | `^4.6.7` | প্রতিটি API রিকোয়েস্ট বডি রানটাইমে ভ্যালিডেশন ও নিরাপদ `400 VALIDATION_ERROR` রেসপন্স দেওয়ার জন্য। |
| **`dotenv`** | `^17.2.3` | `.env` থেকে `PORT`, `DATABASE_URL`, `CORS_ORIGIN`, `SESSION_SECRET`, `ADMIN_PASSCODE`, `SEED_DEMO_DATA` লোড করার জন্য। |
| **`node:sqlite` (Built-in)** | Node 22+ | কোনো এক্সটার্নাল সার্ভার ছাড়াই লোকাল ডেভেলপমেন্ট ও ইন-মেমোরি (`:memory:`) ইন্টিগ্রেশন টেস্ট চালানোর জন্য। |
| **`node:crypto` (Built-in)** | Node 22+ | ১৬-বাইট র‍্যান্ডম সল্ট + `scryptSync` পাসওয়ার্ড হ্যাশিং, `timingSafeEqual` এবং HMAC-SHA256 অ্যাক্সেস/রিফ্রেশ টোকেন সাইনিংয়ের জন্য। |
| **`vitest`, `tsx`, `typescript`, `@types/*`** | Dev | অটোমেটেড ইন্টিগ্রেশন/সিকিউরিটি টেস্ট (`npm test`), ডেভ সার্ভার (`tsx`) এবং স্ট্রিক্ট টাইপ-চেকিং (`tsc --noEmit`)। |

---

## ৩. কোন ল্যাঙ্গুয়েজ, ফ্রেমওয়ার্ক ও ডাটাবেস ব্যবহার করা হয়েছে এবং কেন? (সুবিধা ও অসুবিধা)

### ৩.১ প্রোগ্রামিং ল্যাঙ্গুয়েজ: **TypeScript (Node.js v22)**
* **কেন ব্যবহার করা হয়েছে:** শেয়ার্ড `src/shared/schemas.ts` মডেলের মাধ্যমে API ইনপুট, আউটপুট এবং ডেটাবেস সার্ভিসের মধ্যে টাইপ-সেফটি নিশ্চিত করার জন্য; বিশেষ করে প্রতিটি সার্ভিস ফাংশনে `workspaceId` বাধ্যতামূলক প্যারামিটার হওয়ায় কম্পাইল-টাইমেই আইসোলেশন মিস হওয়া ধরা পড়ে।
* **সুবিধা (Pros):** Node.js 22 নেটিভভাবে `.ts` চালাতে পারে, টাইপ-সেফটি বাগ কমায় এবং কোড মেইনটেন করা সহজ।
* **অসুবিধা (Cons):** এক্সটার্নাল JSON ইনপুট নিরাপদ রাখতে কম্পাইল-টাইম টাইপের পাশাপাশি `Zod` রানটাইম ভ্যালিডেশন লিখতে হয়।

### ৩.২ ব্যাকএন্ড ফ্রেমওয়ার্ক: **Express.js**
* **কেন ব্যবহার করা হয়েছে:** লাইটওয়েট, দ্রুত এবং সম্পূর্ণ স্বচ্ছ হওয়ায় আমরা নিজস্ব লেয়ার্ড আর্কিটেকচার (`app.ts` + `auth.ts` + `ledgerService.ts` + `db.ts`) ও সিকিউরিটি মিডলওয়্যারগুলো কোনো অপ্রয়োজনীয় অ্যাবস্ট্রাকশন ছাড়াই নিয়ন্ত্রণ করতে পেরেছি।
* **সুবিধা (Pros):** কম মেমোরি খরচ (ফ্রি-টিয়ার ক্লাউডে আদর্শ), ফ্লেক্সিবল মিডলওয়্যার এবং দ্রুত রেসপন্স টাইম।
* **অসুবিধা (Cons):** বিল্ট-ইন স্কিমা ভ্যালিডেশন বা DI কন্টেইনার নেই; তাই `Zod` ও সেন্ট্রালাইজড এরর বাউন্ডারি যুক্ত করা হয়েছে।

### ৩.৩ ডাটাবেস: **Dual PostgreSQL (`pg`) + SQLite (`node:sqlite`)**
* **কেন ব্যবহার করা হয়েছে:** ইনভেন্টরি ও ক্রেডিট লেজারে **ACID Transaction**, **Row Locking**, এবং **Foreign Key / CHECK Constraints** অপরিহার্য। ফ্রি ক্লাউড (Koyeb/Render) রিস্টার্ট বা স্লিপ হলেও ডেটা ধরে রাখতে প্রোডাকশনে **PostgreSQL (`DATABASE_URL`)** এবং লোকাল ডেভ ও টেস্টে জিরো-কনফিগ **SQLite** ব্যবহার করা হয়েছে।
* **সুবিধা (Pros):**
  1. `DATABASE_URL` দিলে সার্ভার রিস্টার্ট বা রিডিপ্লয়ে কোনো ডেটা হারায় না।
  2. PostgreSQL-এ `FOR UPDATE` এবং SQLite-এ `BEGIN IMMEDIATE` মিউটেক্স দিয়ে কনকারেন্ট ওভারসেলিং শতভাগ প্রতিরোধ হয়।
  3. আলাদা ডাটাবেস ছাড়াই `npm test` ইন-মেমোরিতে কয়েক সেকেন্ডে রান করা যায়।
* **অসুবিধা (Cons):** কাঁচা SQL অ্যাডাপ্টার হওয়ায় SQLite ও PostgreSQL—দুই ডায়ালেক্টের সিনট্যাক্স (`?` বনাম `$1`, `RETURNING id`) সামঞ্জস্য রেখে কোড লিখতে হয়।

---

## ৪. ডাটাবেজ স্কিমা ও REST API এন্ডপয়েন্ট

### ৪.১ রিলেশনাল ডাটাবেজ স্কিমা (Multi-Workspace Scoped)
* `workspaces` (`id`, `name`, `created_at`)
* `users` (`id`, `workspace_id`, `name`, `email UNIQUE`, `password_hash`, `role` [`admin` | `staff`])
* `products` (`id`, `workspace_id`, `sku`, `name`, `category`, `unit_price`, `cost_price`, `stock >= 0`, `reorder_level`, `UNIQUE(workspace_id, sku)`)
* `customers` (`id`, `workspace_id`, `name`, `phone`, `company`, `credit_limit`, `total_due >= 0`, `total_spent`)
* `orders` (`id`, `workspace_id`, `invoice_number`, `customer_id`, `subtotal`, `discount_amount`, `total_amount`, `paid_amount`, `due_amount`, `payment_status`, `UNIQUE(workspace_id, invoice_number)`)
* `order_items` (`id`, `order_id`, `product_id`, `sku`, `product_name`, `quantity`, `unit_price`, `line_total`)
* `payments` (`id`, `workspace_id`, `customer_id`, `order_id`, `amount`, `payment_method`, `note`, `recorded_by`)
* `audit_logs` (`id`, `workspace_id`, `actor`, `action`, `entity_type`, `entity_label`, `details`, `created_at`)

### ৪.২ REST API এন্ডপয়েন্ট ও RBAC নীতিমালা

| মেথড ও রুট | অ্যাক্সেস নীতি | কাজ |
| :--- | :--- | :--- |
| `GET /` & `GET /api/health` | Public | সার্ভার স্ট্যাটাস ও সক্রিয় ডাটাবেজ ডায়ালেক্ট (`postgres` / `sqlite`)। |
| `GET /api/auth/status` | Public | প্রথম অ্যাডমিন বুটস্ট্র্যাপ প্রয়োজন কি না যাচাই। |
| `POST /api/auth/bootstrap` | Public (One-time) | প্রথম ওয়ার্কস্পেস ও অ্যাডমিন তৈরি; এরপর `409` দিয়ে লক হয়। |
| `POST /api/auth/register` | Public | রেজিস্টারকারী ইউজারের জন্য সম্পূর্ণ আলাদা ও প্রাইভেট ওয়ার্কস্পেস তৈরি (`role: admin`)। |
| `POST /api/auth/login` | Public | ইমেইল + পাসওয়ার্ড (`scrypt`) যাচাই করে স্বল্পমেয়াদি Bearer টোকেন ও `HttpOnly` রিফ্রেশ কুকি ইস্যু। |
| `POST /api/auth/refresh` & `/logout` | Cookie + CSRF Header | রিফ্রেশ কুকি থেকে নতুন টোকেন ইস্যু বা ক্লিয়ার (`X-Requested-With` ও `Origin` যাচাইসহ)। |
| `POST /api/auth/change-password` | Bearer Auth | নিজস্ব বর্তমান পাসওয়ার্ড যাচাই করে নতুন পাসওয়ার্ড সেট। |
| `GET/POST /api/users`, `/api/users/:id/*` | **Admin Only (Own Workspace)** | নিজ ওয়ার্কস্পেসে স্টাফ/অ্যাডমিন যোগ, পাসওয়ার্ড রিসেট ও রোল পরিবর্তন। |
| `GET /api/dashboard` | Bearer Auth (Scoped) | নিজ ওয়ার্কস্পেসের আয়, আদায়, বকেয়া, ১৪ দিনের চার্ট ও লো-স্টক সামারি। |
| `GET/POST/PATCH /api/products` & `adjust-stock` | Bearer Auth (Scoped) | নিজ ওয়ার্কস্পেসের প্রোডাক্ট CRUD ও অডিট কারণসহ স্টক আপডেট। |
| `DELETE /api/products/:id` | **Admin Only (`403` for Staff)** | নিজ ওয়ার্কস্পেস থেকে অব্যবহৃত SKU মুছে ফেলা (`409` ইনভয়েস সুরক্ষাসহ)। |
| `GET/POST /api/customers` & `payments` | Bearer Auth (Scoped) | নিজ ওয়ার্কস্পেসের ক্রেতা তালিকা এবং FIFO বকেয়া আদায়। |
| `GET/POST /api/orders` & `/api/orders/:id` | Bearer Auth (Scoped) | অ্যাটমিক মাল্টি-আইটেম অর্ডার চেকআউট ও ইনভয়েস ডিটেইলস। |
| `GET /api/audit-logs` & `/api/export/orders.csv` | Bearer Auth (Scoped) | নিজ ওয়ার্কস্পেসের অডিট লগ ও ফর্মুলা-সেফ CSV এক্সপোর্ট। |

---

## ৫. এন্ড-টু-এন্ড সিকিউরিটি ও অপারেশনাল ফ্লো

1. **Workspace Isolation:** প্রতিটি টোকেনের ভেতরে `workspaceId` (`ws`) স্বাক্ষরিত থাকে; সার্ভারের প্রতিটি কুয়েরিতে `WHERE workspace_id = ?` থাকায় ক্রস-ইউজার ডেটা দেখা বা ID দিয়ে অনুমান করে পরিবর্তন (IDOR) সম্পূর্ণ অসম্ভব।
2. **Refresh-Safe Auth + CSRF Guard:** অ্যাক্সেস টোকেন মেমোরিতে এবং রিফ্রেশ কুকি `HttpOnly` (`SameSite=None; Secure; Partitioned` over HTTPS) হিসেবে থাকে। কুকি রাউটে `X-Requested-With: XMLHttpRequest` ও `Origin` যাচাই বাধ্যতামূলক।
3. **Production Clean Start (`SEED_DEMO_DATA`):** `NODE_ENV=production`-এ `SEED_DEMO_DATA=true` না দিলে কোনো ডেমো পণ্য/ক্রেতা সিড হয় না এবং `SIGTERM`/`SIGINT` পেলে ডাটাবেস কানেকশন নিরাপদে বন্ধ হয়।

---

## ৬. লোকাল রান ও ফ্রি ক্লাউড ডিপ্লয়মেন্ট (Koyeb / Render + Neon Postgres)

### লোকাল রান ও টেস্ট
```bash
npm install
cp .env.example .env
npm test        # Vitest ইন্টিগ্রেশন, আইসোলেশন ও সিকিউরিটি টেস্ট
npm run lint    # tsc --noEmit
npm run dev     # http://localhost:8000
```

### ফ্রি পার্সিস্ট্যান্ট ক্লাউড ডিপ্লয়মেন্ট (সার্ভার রিস্টার্টেও ডেটা থাকবে)
1. **রিমোট PostgreSQL তৈরি:** [Neon.tech](https://neon.tech) বা Koyeb Postgres-এ একটি ফ্রি ডাটাবেজ খুলে `DATABASE_URL` কপি করুন।
2. **ব্যাকএন্ড ডিপ্লয় (Render বা Koyeb):**
   * এই `backend` ফোল্ডারটি একটি আলাদা GitHub রিপোজিটরিতে পুশ করুন।
   * **Render:** `render.yaml` অথবা Node Web Service (`Build: npm install --omit=dev`, `Start: npm start`) ব্যবহার করুন।
   * **Koyeb:** `Dockerfile` ব্যবহার করে ডিপ্লয় করুন (পোর্ট `8000`)।
3. **Environment Variables সেট করুন:**
   * `NODE_ENV` = `production`
   * `DATABASE_URL` = আপনার Neon / Koyeb PostgreSQL কানেকশন URL
   * `SESSION_SECRET` = কমপক্ষে ১৬ অক্ষরের র‍্যান্ডম গোপন স্ট্রিং
   * `CORS_ORIGIN` = আপনার Vercel ফ্রন্টএন্ড URL (যেমন `https://ledgerops.vercel.app`)
   * `SEED_DEMO_DATA` = `false`

---

## ৭. বর্তমান সীমাবদ্ধতা ও ভবিষ্যৎ পরিকল্পনা (Limitations & Roadmap)

### সীমাবদ্ধতা
1. ইন-মেমোরি স্লাইডিং-উইন্ডো রেট লিমিটার সিঙ্গেল ইনস্ট্যান্সে চলে; মাল্টি-নোড ক্লাস্টারিংয়ের জন্য Redis-ভিত্তিক রেট লিমিটার প্রয়োজন।
2. ফ্রি ক্লাউড সার্ভিস নিষ্ক্রিয় থাকলে স্লিপ মোডে যেতে পারে (প্রথম রিকোয়েস্টে ২–৫ সেকেন্ড সময় লাগতে পারে), তবে `DATABASE_URL` যুক্ত থাকায় কোনো ডেটা হারাবে না।

### ভবিষ্যৎ রোডম্যাপ
* Redis ডিস্ট্রিবিউটেড রেট লিমিটিং ও টোকেন রিভোকেশন লিস্ট
* ইমেইল ইনভাইট লিংক ও স্বয়ংক্রিয় পাসওয়ার্ড রিসেট ইমেইল
* মাল্টি-ওয়্যারহাউস স্টক ট্র্যাকিং ও PDF ইনভয়েস এক্সপোর্ট
