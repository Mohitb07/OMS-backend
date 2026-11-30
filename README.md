# OMS Backend 🛒

A full-featured **Order Management System** REST API built with Node.js, Express, and Prisma. It powers an e-commerce storefront (Wondrmart) with customer-facing shopping flows and a separate admin portal for product & user management.

## Features

### Customer-Facing

- **Authentication** — Register, login, JWT access + refresh token rotation, logout / logout-all-sessions
- **Email Verification** — OTP-based email verification for new accounts (6-digit code, 10-min expiry)
- **Products** — Browse, search with natural-language price filters, pagination & sorting, full-text search (MySQL)
- **Shopping Cart** — Add, update quantity, remove items; auto-create cart per customer
- **Orders** — Place orders (COD or online payment via PayU), view order history
- **Invoice PDF** — Download a professionally formatted PDF invoice for any order
- **Addresses** — CRUD operations, set default shipping address
- **User Profile** — View profile info, random avatar on sign-up

### Admin Portal

- **Admin Auth** — Separate registration/login, email verification (token-based), forgot/reset password flow
- **Role-Based Access** — `ADMIN` and `SUPERADMIN` roles
- **Product Management** — Full CRUD (create, read, update, delete) with validation
- **Customer Management** — List all customers with search & pagination, view customer details

### Infrastructure

- **Security** — Helmet, CORS, bcrypt password hashing, rate limiting on OTP & email endpoints, input validation & sanitisation (express-validator, sanitize-html, DOMPurify)
- **Transactional Email** — Nodemailer with configurable SMTP (verification OTPs, order confirmations, admin password resets)
- **Image Upload** — Cloudinary integration
- **Background Jobs** — Automatic cleanup of unverified accounts older than 24 hours
- **Logging** — Morgan HTTP request logging
- **Error Handling** — Global async error handler, custom error classes (BadRequest, Unauthorized, Forbidden, NotFound, Validation, Cloudinary)
- **Dockerised** — Multi-stage Dockerfile for minimal production images

## Tech Stack

| Layer        | Technology                            |
| ------------ | ------------------------------------- |
| Runtime      | Node.js                               |
| Framework    | Express.js                            |
| Database     | MySQL                                 |
| ORM          | Prisma                                |
| Auth         | JWT (access + refresh tokens), bcrypt |
| Payments     | PayU                                  |
| File Storage | Cloudinary                            |
| Email        | Nodemailer (SMTP)                     |
| PDF          | PDFKit                                |
| Container    | Docker                                |
| Hosting      | Render.com (or any Docker host)          |

## Project Structure

```
OMS-backend/
├── config/              # CORS configuration
├── controllers/         # Route handlers (auth, products, cart, orders, admin…)
├── errors/              # Custom error classes
├── lib/                 # Shared utility helpers
├── middleware/           # Auth guards, validation, global error handler
├── prisma/              # Prisma schema & migrations
├── routes/              # Express routers
├── services/            # Business logic (email, search, invoice PDF, Cloudinary…)
├── index.js             # App entry point
├── prismaClient.js      # Shared Prisma client instance
├── Dockerfile           # Multi-stage production build
├── package.json
└── yarn.lock
```

## Getting Started

### Prerequisites

- **Node.js** ≥ 18
- **Yarn** (or npm — delete `yarn.lock` first)
- **MySQL** database

### Installation

```bash
# Clone the repo
git clone https://github.com/Mohitb07/OMS-backend.git
cd OMS-backend

# Install dependencies
yarn install
```

### Environment Variables

Create a `.env` file in the project root (or configure these in your hosting environment). Replace every placeholder with your own values:

```env
# Server
PORT=<server_port>
NODE_ENV=<development_or_production>

# Database (MySQL)
MYSQLHOST=<db_host>
MYSQLUSER=<db_user>
MYSQLPASSWORD=<db_password>
MYSQLPORT=<db_port>
MYSQLDATABASE=<db_name>
MYSQL_URL=mysql://<db_user>:<db_password>@<db_host>:<db_port>/<db_name>

# Auth / JWT
JWT_SECRET=<your_jwt_secret>
REFRESH_TOKEN_SECRET=<your_refresh_token_secret>
ACCESS_TOKEN_EXPIRES_IN=<access_token_ttl>
REFRESH_TOKEN_EXPIRES_IN_DAYS=<refresh_token_ttl_days>

# Media Storage (Cloudinary)
CLOUDINARY_NAME=<cloud_name>
CLOUDINARY_API_KEY=<api_key>
CLOUDINARY_API_SECRET=<api_secret>

# Payment Gateway (PayU)
PAYU_BASE_URL=<payment_gateway_base_url>
MERCHANT_KEY=<merchant_key>
MERCHANT_SALT=<merchant_salt>
SURL=<payment_success_callback_url>
FURL=<payment_failure_callback_url>

# Email (SMTP)
SMTP_HOST=<smtp_host>
SMTP_PORT=<smtp_port>
SMTP_SECURE=<true_or_false>
EMAIL_USER=<smtp_username>
EMAIL_PASS=<smtp_password>
EMAIL_FROM="<sender_name>" <<sender_email>>

# Application URLs
CLIENT_URL=<frontend_url>
SERVER_URL=<backend_url>
```

> **Note:** Never commit `.env` files to version control. The `.gitignore` already excludes them. Keep a private `.env.example` internally if you prefer not to list variable names in public documentation.

### Database Setup

```bash
# Generate Prisma client
yarn generate

# Run migrations
yarn migrate:dev      # development (creates migration files)
yarn migrate:deploy   # production  (applies pending migrations)
```

### Running

```bash
# Development (auto-reload with nodemon)
yarn dev

# Production
yarn start
```

The server starts on the port configured in your `.env` (defaults to `3000` if `PORT` is unset).

## API Overview

### Authentication (Customer)

| Method | Endpoint           | Description             |
| ------ | ------------------ | ----------------------- |
| POST   | `/auth/register`   | Register a new customer |
| POST   | `/auth/login`      | Login                   |
| POST   | `/auth/verify-otp` | Verify email with OTP   |
| POST   | `/auth/resend-otp` | Resend verification OTP |
| POST   | `/auth/refresh`    | Refresh access token    |
| POST   | `/auth/logout`     | Logout current session  |
| POST   | `/auth/logout_all` | Logout all sessions 🔒  |

### Authentication (Admin)

| Method | Endpoint                          | Description               |
| ------ | --------------------------------- | ------------------------- |
| POST   | `/admin/auth/register`            | Register admin account    |
| POST   | `/admin/auth/login`               | Admin login               |
| POST   | `/admin/auth/verify-email`        | Verify admin email        |
| POST   | `/admin/auth/resend-verification` | Resend admin verification |
| POST   | `/admin/auth/forgot-password`     | Request password reset    |
| POST   | `/admin/auth/reset-password`      | Reset password with token |
| GET    | `/admin/auth/me`                  | Get admin profile 🔒      |

### Products

| Method | Endpoint                     | Description                        |
| ------ | ---------------------------- | ---------------------------------- |
| POST   | `/products`                  | List products (search/filter/sort) |
| POST   | `/products-count`            | Get total product count            |
| GET    | `/products/:productId`       | Get single product                 |
| POST   | `/admin/products`            | Create product 🔒 Admin            |
| GET    | `/admin/products`            | List all products 🔒 Admin         |
| GET    | `/admin/products/:productId` | Get product details 🔒 Admin       |
| PUT    | `/admin/products/:productId` | Update product 🔒 Admin            |
| DELETE | `/admin/products/:productId` | Delete product 🔒 Admin            |

### Cart

| Method | Endpoint            | Description              |
| ------ | ------------------- | ------------------------ |
| GET    | `/cart`             | Get user's cart 🔒       |
| GET    | `/cart_items_count` | Get cart item count 🔒   |
| POST   | `/carts`            | Add item to cart 🔒      |
| PATCH  | `/carts`            | Update item quantity 🔒  |
| DELETE | `/carts`            | Remove item from cart 🔒 |

### Orders

| Method | Endpoint                  | Description                 |
| ------ | ------------------------- | --------------------------- |
| GET    | `/orders/:userId`         | List user's orders 🔒       |
| GET    | `/order/:orderId`         | Get order details 🔒        |
| GET    | `/order/:orderId/invoice` | Download invoice PDF 🔒     |
| GET    | `/verify_order/:orderId`  | Validate order ownership 🔒 |
| GET    | `/order_count`            | Get order count 🔒          |
| POST   | `/initiate_payment`       | Initiate PayU payment 🔒    |
| POST   | `/cash_transaction`       | Place COD order 🔒          |
| POST   | `/payu/success`           | PayU success callback       |
| POST   | `/payu/failure`           | PayU failure callback       |

### Addresses

| Method | Endpoint                          | Description              |
| ------ | --------------------------------- | ------------------------ |
| POST   | `/create_address`                 | Create address 🔒        |
| GET    | `/addresses`                      | List user's addresses 🔒 |
| GET    | `/address/:addressId`             | Get address by ID 🔒     |
| PATCH  | `/update_address/:addressId`      | Update address 🔒        |
| DELETE | `/delete_address/:addressId`      | Delete address 🔒        |
| PATCH  | `/set_default_address/:addressId` | Set default address 🔒   |

### Users

| Method | Endpoint                  | Description                   |
| ------ | ------------------------- | ----------------------------- |
| GET    | `/me`                     | Get current user profile 🔒   |
| GET    | `/get_user_by_id/:userId` | Get user by ID 🔒             |
| GET    | `/admin/users`            | List all customers 🔒 Admin   |
| GET    | `/admin/users/:userId`    | Get customer details 🔒 Admin |

### Health Check

| Method | Endpoint           | Description          |
| ------ | ------------------ | -------------------- |
| GET    | `/api/healthcheck` | Server health status |

> 🔒 = Requires authentication (Bearer token)

## Docker

```bash
# Build the image
docker build -t oms-backend .

# Run (pass env vars or mount a .env file)
docker run -p 3000:3000 --env-file .env oms-backend
```

The Dockerfile uses a multi-stage build that:

1. Installs all dependencies (including dev)
2. Generates the Prisma client
3. Creates a production image with only production dependencies
4. Runs pending migrations on startup, then starts the server

## Available Scripts

| Script                | Command                 | Description                      |
| --------------------- | ----------------------- | -------------------------------- |
| `yarn dev`            | `nodemon index.js`      | Start dev server with hot-reload |
| `yarn start`          | `node index.js`         | Start production server          |
| `yarn build`          | `yarn migrate:deploy`   | Run pending Prisma migrations    |
| `yarn generate`       | `prisma generate`       | Regenerate Prisma client         |
| `yarn migrate:dev`    | `prisma migrate dev`    | Create & apply dev migration     |
| `yarn migrate:deploy` | `prisma migrate deploy` | Apply pending migrations         |
| `yarn migrate:status` | `prisma migrate status` | Check migration status           |

## Contributing

Contributions are welcome! Please open an issue or submit a pull request.

## License

ISC
