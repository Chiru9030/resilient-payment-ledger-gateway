# Resilient Payment & Ledger Gateway Simulator (v2.0)

[![CI](https://github.com/Chiru9030/resilient-payment-ledger-gateway/actions/workflows/ci.yml/badge.svg)](https://github.com/Chiru9030/resilient-payment-ledger-gateway/actions/workflows/ci.yml)
[![Version](https://img.shields.io/badge/version-2.0.0-green.svg)](package.json)
[![Node](https://img.shields.io/badge/node->=22.0.0-blue.svg)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/typescript-5.7.2-blue.svg)](https://www.typescriptlang.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

A production-grade, enterprise payment gateway and double-entry ledger platform built with **TypeScript**, **Node.js 22**, and **PostgreSQL / SQLite WAL**. Engineered around financial correctness, zero float drift, strict request idempotency, concurrency controls against race conditions, two-phase **Authorize & Capture**, **Refunds & Reversals**, **Multi-Currency FX conversions**, and an at-least-once transactional outbox webhook delivery pipeline.

---

## What's New in v2.0
- **Authorize & Capture (`PaymentHold`)**: Two-phase authorization hold flow placing customer funds in escrow (`escrow_<currency>`) with configurable timeout, supporting full capture, partial capture (releasing remainder back to customer), and voiding.
- **Refunds & Reversals Engine**: Partial and full refund execution generating compensatory double-entry ledger transactions (`CREDIT` customer, `DEBIT` merchant) linked to original transactions with strict over-refund prevention.
- **Multi-Currency FX Transfers**: Cross-border transfers across differing currencies (e.g. USD $\rightarrow$ EUR) using contra-asset FX treasury accounts (`sys_fx_<curr>`), maintaining zero-sum double-entry ledger balancing.
- **Stale Idempotency Lock Auto-Recovery**: Automatically claims expired `IN_PROGRESS` locks ($>30\text{s}$) after sudden node crashes and enforces 24-hour response TTLs.

---

## Table of Contents
- [System Architecture](#system-architecture)
- [Core Engineering Guarantees](#core-engineering-guarantees)
  - [1. Double-Entry Bookkeeping & Financial Correctness](#1-double-entry-bookkeeping--financial-correctness)
  - [2. Concurrency Controls & Race Condition Defense](#2-concurrency-controls--race-condition-defense)
  - [3. Two-Phase Authorize & Capture (Holds)](#3-two-phase-authorize--capture-holds)
  - [4. Refunds & Reversals Engine](#4-refunds--reversals-engine)
  - [5. Enterprise-Grade Idempotency Engine](#5-enterprise-grade-idempotency-engine)
  - [6. Transactional Outbox & Reliable Webhook Delivery](#6-transactional-outbox--reliable-webhook-delivery)
- [Database Schema & Invariants](#database-schema--invariants)
- [API Reference](#api-reference)
- [Getting Started & Local Development](#getting-started--local-development)
- [Verification & Test Suite](#verification--test-suite)

---

## System Architecture

```mermaid
sequenceDiagram
    autonumber
    actor Client
    participant Gateway as API Gateway
    participant Idemp as Idempotency Engine
    participant DB as PostgreSQL / SQLite
    participant Outbox as Transactional Outbox
    participant Worker as Webhook Worker
    actor WebhookReceiver as Merchant Server

    Client->>Gateway: POST /v1/transfers (Idempotency-Key: idemp_123)
    Gateway->>Idemp: Claim key & payload hash (SHA-256)
    alt Key already completed
        Idemp-->>Gateway: Return cached response
        Gateway-->>Client: 200/201 (X-Idempotency-Replayed: true)
    else Key in-flight
        Idemp-->>Gateway: InProgress Error
        Gateway-->>Client: 409 Conflict
    else Key newly claimed / recovered
        Gateway->>DB: BEGIN TRANSACTION (SERIALIZABLE / READ COMMITTED)
        Gateway->>DB: SELECT * FROM accounts WHERE id IN (src, dst) ORDER BY id ASC FOR UPDATE
        Gateway->>DB: Check balance >= amount & verify currency
        Gateway->>DB: UPDATE accounts SET balance = balance - amount, version = version + 1
        Gateway->>DB: UPDATE accounts SET balance = balance + amount, version = version + 1
        Gateway->>DB: INSERT INTO transactions & ledger_entries (DEBIT + CREDIT)
        Gateway->>Outbox: INSERT INTO webhook_outbox (status: PENDING)
        Gateway->>Idemp: UPDATE idempotency_records SET status = COMPLETED
        Gateway->>DB: COMMIT
        Gateway-->>Client: 201 Created (Transfer object)
    end

    loop Asynchronous Delivery Loop
        Worker->>Outbox: SELECT * FROM webhook_outbox WHERE status = 'PENDING' AND next_attempt_at <= NOW()
        Worker->>WebhookReceiver: POST payload (HMAC-SHA256 signature)
        alt 2xx Success
            Worker->>Outbox: UPDATE status = 'DELIVERED'
        else 5xx / Network Error (< maxAttempts)
            Worker->>Outbox: UPDATE next_attempt_at = NOW() + backoff_with_jitter()
        else Exhausted maxAttempts
            Worker->>Outbox: UPDATE status = 'DEAD' (Dead Letter Queue)
        end
    end
```

---

## Core Engineering Guarantees

### 1. Double-Entry Bookkeeping & Financial Correctness
- **Integer Minor Units**: All monetary values are strictly validated and stored as 64-bit integer minor units (e.g., USD cents `$100.00` = `10000`). Float types are banned from ledger code to eliminate IEEE 754 precision drift.
- **Double-Entry Invariant**: Every transaction posts an equal sum of debits and credits:
  $$\sum \text{Debits} = \sum \text{Credits}$$
  If this invariant is violated anywhere in business logic, transaction rollback occurs before commit.
- **System Contra-Asset Accounts**: Money creation and bank deposits flow through a contra-asset `SYSTEM_TREASURY` account, maintaining a global balanced ledger at all times.

### 2. Concurrency Controls & Race Condition Defense
- **Deterministic Sorted Row Locking**: Multi-account transfers lock participating accounts in strict lexicographical order (`ORDER BY id ASC FOR UPDATE`). This eliminates relational database deadlocks under high-throughput concurrent transfers between identical pairs of accounts (e.g., Alice $\leftrightarrow$ Bob).
- **Optimistic Concurrency Control (OCC)**: Every account record carries a monotonic `version` integer. Balance updates evaluate `WHERE id = ? AND version = ?`. If another worker updated the balance in parallel, the zero-row affected result triggers automatic exponential backoff retries.
- **Overdraft Immunity**: Account balances are validated inside the transaction lock. Even with 20 parallel threads attempting to drain a $100 balance with $15 transfers, exactly 6 succeed ($90) and 14 fail with `402 Insufficient Funds`, leaving the account at exactly $10.

### 3. Enterprise-Grade Idempotency Engine
- **Atomic State Machine**:
  - `IN_PROGRESS`: Atomically claimed via `INSERT ... ON CONFLICT DO NOTHING`.
  - `COMPLETED`: Stores exact status code and serialized response body.
  - `FAILED`: Evicted on uncaught runtime exceptions to allow clean retries.
- **Canonical SHA-256 Fingerprinting**: Request bodies are recursively sorted by key and hashed. If a client attempts to reuse an existing `Idempotency-Key` with differing parameters, the gateway rejects with `422 Unprocessable Entity` (`idempotency_key_reused`).
- **Concurrent In-Flight Protection**: Simultaneous requests with the same key receive `409 Conflict` (`idempotency_in_progress`).
- **Stale Lock Recovery & TTL Pruning**: If a node crashes mid-request, `IN_PROGRESS` locks older than `30,000ms` are automatically recovered. Completed records expire cleanly according to configurable TTLs.

### 4. Transactional Outbox & Reliable Webhook Delivery
- **Dual-Write Immunity**: Outbox events are inserted into `webhook_outbox` inside the *exact same database transaction* as ledger entries. Eliminates scenarios where payment succeeds but events fail to enqueue (or vice versa).
- **HMAC-SHA256 Payload Signing**: Webhooks are signed using Stripe-compatible headers:
  ```http
  X-Webhook-Signature: t=1700000000,v1=9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08
  ```
  Verified using constant-time equality checks (`crypto.timingSafeEqual`) to protect against timing attacks.
- **Bounded Exponential Backoff with Decorrelated Jitter**:
  $$t_{\text{retry}} = \min(t_{\text{max}}, t_{\text{base}} \times 2^{\text{attempt}-1}) + \text{jitter}$$
- **Dead-Letter Queue (DLQ) & Manual Replay**: Events exceeding `maxAttempts` (default: 5) transition to `DEAD` status and can be investigated and replayed via `POST /v1/webhooks/events/:id/replay`.

---

## Database Schema & Invariants

```mermaid
erDiagram
    ACCOUNTS ||--o{ LEDGER_ENTRIES : "contains"
    TRANSACTIONS ||--|{ LEDGER_ENTRIES : "groups"
    ACCOUNTS ||--o{ INVOICES : "customer_or_merchant"
    ACCOUNTS ||--o{ SUBSCRIPTIONS : "customer_or_merchant"
    WEBHOOK_ENDPOINTS ||--o{ WEBHOOK_OUTBOX : "receives"

    ACCOUNTS {
        string id PK
        string owner_id
        string type
        string currency
        bigint balance
        int version
        timestamptz created_at
        timestamptz updated_at
    }

    TRANSACTIONS {
        string id PK
        string reference_type
        string reference_id
        string description
        string status
        timestamptz created_at
    }

    LEDGER_ENTRIES {
        string id PK
        string transaction_id FK
        string account_id FK
        string direction
        bigint amount
        string currency
        bigint balance_after
        timestamptz created_at
    }

    IDEMPOTENCY_RECORDS {
        string key PK
        string endpoint PK
        string request_hash
        string status
        int response_status
        text response_body
        timestamptz created_at
        timestamptz updated_at
    }

    WEBHOOK_OUTBOX {
        string id PK
        string endpoint_id FK
        string event_type
        text payload
        string status
        int attempt_count
        int max_attempts
        timestamptz next_attempt_at
        text last_error
        int last_status_code
        timestamptz created_at
        timestamptz updated_at
    }
```

---

## API Reference

All mutating endpoints (`POST`) accept an optional or recommended `Idempotency-Key` header. Requests are capped at 1 MiB.

### Accounts & Ledger
| Method | Endpoint | Description |
|---|---|---|
| `POST` | `/v1/accounts` | Create a digital wallet or merchant account |
| `GET` | `/v1/accounts/:id` | Fetch account balance and optimistic version |
| `GET` | `/v1/accounts/:id/entries` | List paginated ledger entries with balance snapshots |
| `POST` | `/v1/accounts/:id/deposit` | Deposit funds from system treasury into wallet |
| `POST` | `/v1/transfers` | Execute an atomic, double-entry wallet-to-wallet transfer |
| `POST` | `/v1/fx-transfers` | **v2**: Cross-currency transfer (e.g. USD $\rightarrow$ EUR) with dynamic FX rate and contra accounts |

### Two-Phase Authorize & Capture (v2)
| Method | Endpoint | Description |
|---|---|---|
| `POST` | `/v1/authorizations` | Place an authorization hold on customer funds into escrow |
| `POST` | `/v1/authorizations/:id/capture` | Capture full or partial amount of hold to merchant (releases remainder) |
| `POST` | `/v1/authorizations/:id/void` | Void authorization hold and release 100% of held funds |

### Refunds & Reversals (v2)
| Method | Endpoint | Description |
|---|---|---|
| `POST` | `/v1/refunds` | Execute partial or full transaction refund with cumulative balance checks |

### Invoices & Subscriptions
| Method | Endpoint | Description |
|---|---|---|
| `POST` | `/v1/invoices` | Create an open invoice between customer and merchant |
| `GET` | `/v1/invoices/:id` | Retrieve invoice details |
| `POST` | `/v1/invoices/:id/pay` | Pay invoice atomically; posts ledger transfer |
| `POST` | `/v1/invoices/:id/void` | Cancel an unpaid invoice |
| `POST` | `/v1/subscriptions` | Scaffold recurring subscription (`DAILY`, `WEEKLY`, `MONTHLY`) |
| `POST` | `/v1/subscriptions/run-billing` | Trigger batch billing worker cycle |
| `POST` | `/v1/subscriptions/:id/cancel` | Cancel an active subscription |

### Webhooks
| Method | Endpoint | Description |
|---|---|---|
| `POST` | `/v1/webhooks/endpoints` | Register a webhook callback endpoint with secret |
| `GET` | `/v1/webhooks/events` | List transactional outbox events (`PENDING`, `DELIVERED`, `DEAD`) |
| `POST` | `/v1/webhooks/dispatch` | Force immediate dispatch of due outbox events |
| `POST` | `/v1/webhooks/events/:id/replay` | Reset a dead-letter event to `PENDING` for redelivery |

---

## Getting Started & Local Development

### Native SQLite Mode (Zero External Dependencies)
Runs locally using Node.js 22's built-in high-performance SQLite engine with write-ahead logging (WAL):

```bash
# Clone and enter directory
git clone https://github.com/Chiru9030/resilient-payment-ledger-gateway.git
cd resilient-payment-ledger-gateway

# Install dependencies and build
npm install
npm run build

# Run comprehensive test suite
npm test

# Start monolith (API + Billing Worker + Webhook Worker) on :3000
npm start
```

### Full Distributed Mode with Docker Compose
Spawns independent microservice containers with PostgreSQL 16:

```bash
docker compose up --build
```
Services spun up:
- `postgres`: ACID PostgreSQL database on port 5432.
- `api`: Gateway HTTP API on port 3000.
- `billing-worker`: Dedicated background subscription billing worker.
- `webhook-worker`: Dedicated background outbox polling & HMAC dispatch worker.

---

## Verification & Test Suite

The test suite runs with **Vitest** and covers:
- **Ledger Invariant Verification**: Verifies debits == credits on transfers, deposits, and invoice settlements.
- **High-Concurrency Race Condition Testing**: Fires 20 simultaneous transfers against a constrained wallet to prove zero overdraft and zero lost updates.
- **Idempotency Matrix**: Tests clean retries, conflicting payload rejection (422), concurrent duplicate locking (409), and stale lock recovery.
- **Webhook Delivery Engine**: HMAC verification, backoff delay calculations, DLQ eviction after 5 failed attempts, and manual dead-letter replay.

```bash
npm test
```
```
Test Files  4 passed (4)
     Tests  12 passed (12)
  Duration  ~1s
```
