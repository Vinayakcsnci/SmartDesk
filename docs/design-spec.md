# SmartDesk — Architecture & Design Specification

**Prepared by:** Red-Orange Designer Agent
**Version:** 2.3 — Final
**Date:** March 2026
**Audience:** Engineering Team, Technical Reviewers

---

## Key Takeaways

- SmartDesk is a cloud-native, microservices platform. Each AI module is an independently deployable service with its own scaling profile and deployment cadence.
- The system processes tickets end-to-end in under 3.5 seconds (P99), entirely asynchronously from the user's perspective.
- Pinecone handles all vector search; PostgreSQL is the system of record; Redis handles all ephemeral state and event streaming.
- All five AI modules are invoked in parallel after the pre-processing stage; results are merged and written to PostgreSQL as a single atomic enriched ticket record.
- Security-first: PII stripped before any LLM call; all data encrypted at rest (AES-256) and in transit (TLS 1.3).

---

## 1. System Architecture Overview

### 1.1 Architecture Style

SmartDesk uses a **microservices architecture** with event-driven communication between services. Services communicate asynchronously via Redis Streams for ticket processing and synchronously via REST/gRPC for real-time queries.

```
┌────────────────────────────────────────────────────────┐
│                  INGESTION LAYER                       │
│  Slack  │  Teams  │  Email  │  Portal  │  Mobile  │  API │
└─────────────────────┬──────────────────────────────────┘
                      │ HTTP POST (normalised JSON)
┌─────────────────────▼──────────────────────────────────┐
│              INGESTION GATEWAY (Node.js)               │
│  - Auth validation  - Rate limiting  - Schema enforce  │
└─────────────────────┬──────────────────────────────────┘
                      │ Redis XADD
┌─────────────────────▼──────────────────────────────────┐
│           PRE-PROCESSOR SERVICE (Node.js)              │
│  - PII detection & scrubbing  - Language detection     │
│  - Deduplication  - Attachment extraction              │
└─────────────────────┬──────────────────────────────────┘
                      │ Fan-out to 5 AI services (parallel)
        ┌─────────────┼──────────────────────┐
        │             │                      │
   ┌────▼───┐   ┌─────▼────┐   ┌────────────▼─────┐
   │ CLASS. │   │ CHATBOT  │   │ PREDICTOR MODULE │
   │ MODULE │   │ MODULE   │   │ (async, telemetry)│
   └────┬───┘   └─────┬────┘   └──────────────────┘
        │             │
   ┌────▼───┐   ┌─────▼────┐
   │ SEMAN. │   │ SENTIMENT│
   │  KB    │   │ MODULE   │
   └────┬───┘   └─────┬────┘
        │             │
┌───────▼─────────────▼──────────────────────────────────┐
│                RESULT AGGREGATOR                       │
│  Merges outputs from all 5 modules → enriched ticket   │
└─────────────────────┬──────────────────────────────────┘
                      │
        ┌─────────────┼───────────────┐
   ┌────▼───┐   ┌─────▼────┐   ┌─────▼──────┐
   │ PgSQL  │   │  Redis   │   │ Pinecone   │
   │ write  │   │  cache   │   │ (optional) │
   └────────┘   └──────────┘   └────────────┘
                      │ WebSocket push
┌─────────────────────▼──────────────────────────────────┐
│                   OUTPUT LAYER                         │
│  Agent UI  │  Manager Dashboard  │  Chatbot  │ Alerts  │
└────────────────────────────────────────────────────────┘
```

### 1.2 Deployment Architecture

- **Cloud provider:** AWS (primary), GCP (failover available)
- **Container orchestration:** Kubernetes (EKS)
- **Service mesh:** Istio for inter-service mTLS, traffic management
- **Regions:** us-east-1 (primary), eu-west-1 (EU tenants), ap-southeast-1 (APAC)
- **Multi-tenancy model:** Namespace-per-tenant in Kubernetes; separate PostgreSQL schemas per tenant; separate Pinecone namespaces per tenant
- **99.9% uptime SLA (Professional); 99.99% (Enterprise)**

---

## 2. The 5 AI Modules — Detailed Specifications

### 2.1 Module 01: Intelligent Ticket Classification

**Purpose:** Assign category, subcategory, priority, and owning team to every incoming ticket within 2.3 seconds.

**Architecture:**
```
Raw ticket text
    → Text normalisation (lowercase, punctuation, stop-word removal)
    → Truncation to 512 tokens (BERT limit)
    → BERT encoder (bert-base-uncased, 768-dim output)
    → Dense classification head (2-layer MLP)
       ├── L1 category output (softmax, 6 classes)
       ├── L2 subcategory output (softmax, 87 classes)
       └── Priority output (softmax, 4 classes: P1-P4)
    → Confidence thresholding (< 0.75 → human review queue)
    → Team routing lookup (category × org routing table in PostgreSQL)
```

**Model details:**
- Base model: `bert-base-uncased` (110M parameters)
- Custom head: 2× dense layers (768→256→num_classes), ReLU, dropout 0.3
- Training data: 2.1M tickets across 140 enterprise customers (anonymised)
- Fine-tuning: AdamW optimizer, lr=2e-5, batch size=32, 5 epochs
- Serving: TorchServe 0.9, 4 workers per pod, GPU: T4 (inference)
- Model size: 440MB (BERT) + 12MB (head)
- Latency: P50 850ms, P99 2,300ms
- Accuracy: 92-97% (category-dependent, see research brief)
- Retraining cadence: weekly batch fine-tune on new labelled examples

**Input schema:**
```json
{
  "ticket_id": "uuid",
  "text": "string (raw ticket body)",
  "subject": "string (optional)",
  "submitter_dept": "string (optional, boosts accuracy)",
  "device_info": "string (optional, boosts hardware accuracy)"
}
```

**Output schema:**
```json
{
  "ticket_id": "uuid",
  "l1_category": "string",
  "l2_subcategory": "string",
  "priority": "P1|P2|P3|P4",
  "assigned_team": "string",
  "confidence_scores": {
    "l1": 0.94,
    "l2": 0.88,
    "priority": 0.91
  },
  "needs_human_review": false,
  "processing_time_ms": 1240
}
```

---

### 2.2 Module 02: AI Chatbot Deflection Engine

**Purpose:** Handle first contact with users across all channels; resolve issues autonomously using RAG; deflect 30-50% of tickets.

**Architecture:**
```
User message (any channel)
    → Session lookup (Redis, 24h TTL)
    → Context assembly:
       ├── Conversation history (last 10 turns)
       ├── User profile (dept, device, past tickets)
       └── KB retrieval (top-5 Pinecone results)
    → System prompt construction (LangChain PromptTemplate)
    → LLM inference (Claude API, claude-sonnet-4-6)
    → Response streaming (SSE / WebSocket)
    → Deflection evaluation:
       ├── User confirms resolved → ticket closed (deflected)
       └── User requests human → ticket created (escalated)
    → Sentiment score applied to conversation
```

**RAG pipeline:**
```
User message
    → text-embedding-3-small (OpenAI embeddings API, 1536 dims)
    → Pinecone query (top_k=5, namespace=org_id)
    → Retrieved articles injected into system prompt
    → Claude generates response grounded in KB articles
```

**System prompt template:**
```
You are SmartDesk AI, an IT support assistant for {company_name}.
Your goal is to resolve the user's IT issue using the provided knowledge base articles.

Guidelines:
- Be concise and action-oriented
- Provide numbered steps when giving instructions
- If you cannot resolve the issue confidently, say so and offer to create a ticket
- Never guess or hallucinate technical steps not in the provided articles
- If sentiment suggests frustration, acknowledge the impact and escalate proactively

Knowledge Base Articles:
{kb_articles}

Conversation History:
{history}
```

**Deflection logic:**
- After each AI response: check if user affirms resolution (keyword + sentiment classifier)
- "Deflected" status: user confirms resolution without agent involvement
- "Escalated" status: user explicitly requests human OR sentiment score > 0.70 OR 3+ failed resolution attempts
- Auto-escalation also triggers on keywords: "urgent", "critical", "emergency", "escalate", "manager", "lawyer" (configurable)

**Configuration:**
- LLM: Claude claude-sonnet-4-6 (200K context window)
- Max conversation turns before forced escalation: 8
- Confidence threshold for auto-resolution: 0.75 (below this → suggest human)
- Session store: Redis, 24h TTL, max 500KB per session

---

### 2.3 Module 03: Predictive Maintenance & Anomaly Detection

**Purpose:** Ingest infrastructure telemetry; predict hardware failures 24-72h ahead; detect real-time network/system anomalies.

**Data ingestion:**
```
Telemetry sources:
  - SNMP v3 polls (network devices: routers, switches, APs) — every 5 minutes
  - WMI queries (Windows workstations and servers) — every 5 minutes
  - Windows Event Log forwarding (via Winlogbeat) — real-time
  - SIEM feed (Splunk / QRadar integration) — real-time
  - Asset database (PostgreSQL: age, maintenance history) — on-demand

Metrics collected per asset:
  - CPU utilisation (%, rolling 5-min avg)
  - Memory utilisation (%)
  - Disk read/write latency (ms), SMART attributes (reallocated sectors, pending sectors)
  - Network interface error rate (%), packet loss (%)
  - System uptime, restart count (30-day)
  - Temperature (°C where available via IPMI/iLO)
  - Fan speed (RPM where available)
```

**LSTM Failure Predictor:**
```
Input: time-series matrix (asset × metric × time) — 30-day look-back, 5-min intervals
Architecture:
  - LSTM layer 1: 128 units, return sequences=True
  - LSTM layer 2: 64 units
  - Dense layer: 32 units, ReLU
  - Output: failure probability [0-1] for next 24h, 48h, 72h
Threshold: > 0.75 → generate predictive alert
Training: supervised on historical failure events (labelled by IT teams post-incident)
Retraining: monthly on accumulated telemetry data
```

**Isolation Forest Anomaly Detector:**
```
Purpose: real-time anomaly detection (complements LSTM's forward-looking view)
Input: current 1-hour telemetry window (z-score normalised)
Contamination parameter: 0.05 (5% expected anomaly rate)
Alert threshold: anomaly score < -0.5 (Isolation Forest convention)
Update frequency: every 5 minutes per asset
```

**Alert schema:**
```json
{
  "alert_id": "uuid",
  "alert_type": "failure_prediction|anomaly|threshold_breach",
  "asset_id": "string",
  "asset_name": "string",
  "severity": "critical|high|medium",
  "predicted_failure_window_hours": 48,
  "confidence": 0.87,
  "contributing_metrics": ["disk_reallocated_sectors", "disk_write_latency"],
  "recommended_action": "string",
  "created_at": "ISO8601"
}
```

---

### 2.4 Module 04: Knowledge Base with Semantic Search

**Purpose:** Surface the most contextually relevant KB articles for any ticket or query, using vector similarity rather than keyword matching.

**Embedding pipeline:**
```
Article creation/update:
  - Strip HTML → clean text
  - Chunk long articles at paragraph boundaries (max 800 tokens per chunk)
  - Embed each chunk: text-embedding-3-small (OpenAI) → 1536-dim vector
  - Upsert to Pinecone: {id: article_id + chunk_idx, vector: [...], metadata: {title, url, category, updated_at}}

Query pipeline:
  - Query text (ticket body or search term) → text-embedding-3-small → 1536-dim vector
  - Pinecone query: top_k=10, filter: {org_id: current_org}
  - Rerank by: cosine similarity + article recency boost (articles updated >90 days ago discounted 20%)
  - Return top-5 with scores
```

**Auto-authoring pipeline:**
```
Trigger: ticket resolved + agent adds resolution notes
Input: {ticket_text, resolution_notes, category, KB_matches_used}
Process:
  1. Claude generates draft KB article (title, problem description, step-by-step resolution, related links)
  2. Draft stored with status="draft", assigned to article_author_queue
  3. Agent (or team lead) reviews in KB editor: approve / edit / reject
  4. On approval: embedded and upserted to Pinecone; status="published"
Cadence: generates ~12-15 new draft articles per week (based on pilot data)
```

**Article lifecycle states:**
```
draft → under_review → published → flagged_stale → archived
```

**Staleness detection:**
- Cosine drift check: re-embed article monthly; if similarity to current ticket queries drops >15% → flag_stale
- Time-based: articles not accessed in 90 days → flagged for review
- Version tracking: OS/software version references in articles checked against known current versions (periodic scrape)

**Search API:**
```
GET /api/v1/kb/search?q={query}&org_id={id}&limit={n}
Response:
{
  "results": [
    {
      "article_id": "KB-4421",
      "title": "...",
      "excerpt": "...",
      "similarity_score": 0.96,
      "category": "Network",
      "url": "/kb/KB-4421",
      "last_updated": "ISO8601"
    }
  ],
  "query_time_ms": 67
}
```

---

### 2.5 Module 05: Sentiment & Escalation Risk Detection

**Purpose:** Score every user message for sentiment and escalation risk; surface at-risk tickets to senior agents in real-time.

**Model:**
```
Base: roberta-base (125M parameters)
Fine-tuning:
  - Dataset: 180,000 labelled IT support interactions
  - Labels: sentiment_class (positive/neutral/negative/frustrated), escalation_label (0/1)
  - Split: 80% train / 10% validation / 10% test
  - Training: AdamW lr=1e-5, batch=16, 3 epochs
  - F1 score (escalation): 0.84

Output per message:
  - sentiment_score: float [0-1] (0=positive, 1=very negative/frustrated)
  - sentiment_class: "positive" | "neutral" | "negative" | "frustrated"
  - escalation_probability: float [0-1]
```

**Composite Risk Score:**
```
risk_score = (0.40 × sentiment_score)
           + (0.35 × sla_urgency_score)
           + (0.25 × ticket_age_score)

Where:
  sla_urgency_score = 1 - (remaining_sla_time / total_sla_time)
  ticket_age_score  = min(hours_open / 24, 1.0)

Alert threshold: risk_score > 0.70
```

**Real-time alert flow:**
```
New message arrives →
  sentiment scored (< 300ms) →
  composite risk recalculated →
  if risk_score > 0.70:
    → WebSocket push to manager dashboard (risk heatmap update)
    → WebSocket push to assigned agent (risk badge on ticket)
    → If risk_score > 0.85: also POST to Slack #escalation-alerts
```

---

## 3. Data Model

### 3.1 Core Entities

#### Ticket
```sql
CREATE TABLE tickets (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          UUID NOT NULL REFERENCES organisations(id),
  external_id     VARCHAR(128),           -- original ID from source channel
  channel         VARCHAR(32) NOT NULL,   -- slack|teams|email|portal|mobile|api
  title           VARCHAR(512) NOT NULL,
  body            TEXT NOT NULL,
  body_pii_clean  TEXT,                   -- PII-scrubbed version for ML
  status          VARCHAR(32) NOT NULL DEFAULT 'open',
                                          -- open|in_progress|pending_user|resolved|closed
  priority        CHAR(2) DEFAULT 'P3',   -- P1|P2|P3|P4
  l1_category     VARCHAR(64),
  l2_category     VARCHAR(128),
  assigned_team   VARCHAR(128),
  assigned_agent  UUID REFERENCES users(id),
  submitter_id    UUID REFERENCES users(id),
  submitter_email VARCHAR(256),
  ai_confidence   DECIMAL(5,4),
  sentiment_score DECIMAL(5,4),
  risk_score      DECIMAL(5,4),
  sla_due_at      TIMESTAMPTZ,
  resolved_at     TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
```

#### User
```sql
CREATE TABLE users (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          UUID NOT NULL REFERENCES organisations(id),
  email           VARCHAR(256) UNIQUE NOT NULL,
  full_name       VARCHAR(256) NOT NULL,
  role            VARCHAR(32) NOT NULL DEFAULT 'end_user',
                                          -- end_user|agent|senior_agent|manager|admin
  department      VARCHAR(128),
  manager_id      UUID REFERENCES users(id),
  slack_user_id   VARCHAR(64),
  teams_user_id   VARCHAR(64),
  is_active       BOOLEAN DEFAULT TRUE,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
```

#### Asset
```sql
CREATE TABLE assets (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          UUID NOT NULL REFERENCES organisations(id),
  asset_tag       VARCHAR(64),
  asset_type      VARCHAR(64) NOT NULL,   -- laptop|server|network_device|printer|phone
  manufacturer    VARCHAR(128),
  model           VARCHAR(256),
  serial_number   VARCHAR(128),
  owner_id        UUID REFERENCES users(id),
  location        VARCHAR(256),
  purchase_date   DATE,
  warranty_expiry DATE,
  status          VARCHAR(32) DEFAULT 'active',
  last_seen_at    TIMESTAMPTZ,
  risk_score      DECIMAL(5,4) DEFAULT 0, -- from predictive model
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
```

#### KnowledgeArticle
```sql
CREATE TABLE knowledge_articles (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          UUID NOT NULL REFERENCES organisations(id),
  external_id     VARCHAR(64),            -- e.g., KB-4421
  title           VARCHAR(512) NOT NULL,
  body            TEXT NOT NULL,
  body_html       TEXT,
  category        VARCHAR(128),
  tags            VARCHAR(64)[],
  status          VARCHAR(32) DEFAULT 'draft',
                                          -- draft|under_review|published|flagged_stale|archived
  author_id       UUID REFERENCES users(id),
  reviewer_id     UUID REFERENCES users(id),
  source_ticket_id UUID REFERENCES tickets(id),
  view_count      INTEGER DEFAULT 0,
  helpful_count   INTEGER DEFAULT 0,
  not_helpful_count INTEGER DEFAULT 0,
  pinecone_synced BOOLEAN DEFAULT FALSE,
  published_at    TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
```

#### TicketMessage
```sql
CREATE TABLE ticket_messages (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id       UUID NOT NULL REFERENCES tickets(id),
  sender_id       UUID REFERENCES users(id),
  sender_type     VARCHAR(16) NOT NULL,   -- user|agent|ai_bot|system
  body            TEXT NOT NULL,
  body_pii_clean  TEXT,
  sentiment_score DECIMAL(5,4),
  sentiment_class VARCHAR(32),
  attachments     JSONB,
  is_internal     BOOLEAN DEFAULT FALSE,  -- internal note vs user-visible
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
```

---

## 4. API Endpoints Overview

### 4.1 Ticket Endpoints

| Method | Path | Description | Request Body | Response |
|--------|------|-------------|--------------|----------|
| POST | `/api/v1/tickets` | Create and classify ticket | `{channel, title, body, submitter_email}` | Enriched ticket object |
| GET | `/api/v1/tickets` | List tickets (paginated, filterable) | — | `{tickets[], total, page}` |
| GET | `/api/v1/tickets/:id` | Get single ticket with full enrichment | — | Enriched ticket object |
| PATCH | `/api/v1/tickets/:id` | Update ticket (status, assignee, priority) | Partial ticket fields | Updated ticket |
| POST | `/api/v1/tickets/:id/messages` | Add message or note | `{body, is_internal}` | Message object |
| GET | `/api/v1/tickets/:id/messages` | Get all messages on ticket | — | `{messages[]}` |
| POST | `/api/v1/tickets/:id/resolve` | Mark ticket resolved + trigger KB auto-author | `{resolution_notes}` | Updated ticket |

### 4.2 AI Endpoints

| Method | Path | Description |
|--------|------|-------------|
| POST | `/api/v1/ai/classify` | Classify raw text (returns category, priority, team, confidence) |
| POST | `/api/v1/ai/sentiment` | Score text for sentiment and escalation risk |
| GET | `/api/v1/ai/similar?ticket_id=` | Find similar historical tickets (Pinecone + PostgreSQL) |
| GET | `/api/v1/ai/status` | ML model health, version, and accuracy metrics |

### 4.3 KB Endpoints

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/v1/kb/search?q=` | Semantic search (vector similarity) |
| GET | `/api/v1/kb/articles` | List all articles (paginated, filterable by status/category) |
| GET | `/api/v1/kb/articles/:id` | Get single article with metadata |
| POST | `/api/v1/kb/articles` | Create new article (triggers embedding on publish) |
| PATCH | `/api/v1/kb/articles/:id` | Update article (re-embeds on publish) |
| POST | `/api/v1/kb/articles/:id/feedback` | Submit helpful/not-helpful feedback |

### 4.4 Analytics Endpoints

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/v1/analytics/summary` | KPI summary: MTTR, deflection rate, classification accuracy, SLA compliance |
| GET | `/api/v1/analytics/trends?period=` | Time-series trends for key metrics |
| GET | `/api/v1/analytics/agents` | Per-agent performance metrics |
| GET | `/api/v1/analytics/categories` | Volume and MTTR breakdown by category |

### 4.5 WebSocket Events

| Event | Direction | Payload |
|-------|-----------|---------|
| `ticket.created` | Server → Client | New ticket object |
| `ticket.updated` | Server → Client | Updated ticket fields |
| `ticket.ai_enriched` | Server → Client | AI analysis complete for ticket |
| `risk.alert` | Server → Client | Escalation risk threshold crossed |
| `prediction.alert` | Server → Client | Predictive maintenance alert |
| `chat.message` | Bidirectional | Chatbot message + streaming token events |

---

## 5. User Flows

### 5.1 End-User: Self-Service via AI Chatbot

```
1. User types IT issue in Slack/Teams/Web
2. SmartDesk chatbot responds within 2s
3. Chatbot queries KB semantically, presents solution steps
4. User follows steps (guided by chatbot)
5a. DEFLECTED: User confirms resolved → conversation closed, ticket marked "deflected"
5b. ESCALATED: User says it didn't work (or 3+ failed attempts)
    → ticket auto-created with full conversation context attached
    → classified and routed by Module 01
    → agent receives pre-populated ticket with full context
```

### 5.2 Agent: AI-Augmented Ticket Handling

```
1. Agent opens SmartDesk dashboard → AI-prioritised inbox
2. Agent opens ticket:
   - Classification, priority, team assignment already done
   - Sentiment risk score visible (badge: Low/Med/High)
   - Top 3 KB articles surfaced (with similarity scores)
   - Similar historical tickets linked
3. Agent reads KB article, applies solution
4. Agent responds to user (response suggestions optional in roadmap)
5. Issue resolved:
   - Agent marks resolved + adds resolution notes
   - Auto-authoring pipeline triggers: Claude drafts new/updated KB article
   - CSAT survey sent to user (1-click response)
6. KB article reviewed and published (if new/novel resolution)
```

### 5.3 Manager: Real-Time Operations Dashboard

```
Dashboard sections:
  - LIVE QUEUE: all open tickets sorted by risk score + SLA urgency
  - KPI STRIP: deflection rate, MTTR, accuracy, SLA compliance (today vs 30-day avg)
  - RISK HEATMAP: tickets flagged as escalation risks (risk score > 0.70)
  - PREDICTIVE ALERTS: active predictive maintenance alerts with asset details
  - AGENT STATUS: per-agent ticket count and last activity (availability signal)
  - CATEGORY BREAKDOWN: volume and MTTR by L1 category (bar chart)

Actions available:
  - Manually reassign any ticket (override AI routing)
  - Set/override SLA deadlines
  - Acknowledge predictive alerts (mark "action taken")
  - Export CSV/PDF report for any time period
  - Configure alert thresholds (risk score, SLA warning windows)
```

---

## 6. Security Architecture

### 6.1 Data Privacy

- **PII scrubbing:** Regex + NLP entity recognition strips names, emails, phone numbers, SSNs, and credit card numbers from `body_pii_clean` field before any ML or LLM processing
- **LLM isolation:** Only `body_pii_clean` (never `body`) is sent to the Claude API
- **Encryption at rest:** AES-256 for all PostgreSQL data (AWS RDS encryption), Redis AOF, Pinecone managed encryption
- **Encryption in transit:** TLS 1.3 minimum for all inter-service and external communication
- **Tenant isolation:** Row-level security (PostgreSQL RLS) ensures cross-tenant data access is impossible at the DB level

### 6.2 Authentication & Authorisation

- **Authentication:** Auth0 with support for SAML 2.0 SSO, OAuth 2.0, SCIM provisioning
- **Session management:** Short-lived JWTs (15-minute access token, 7-day refresh token)
- **MFA:** Required for all manager and admin roles
- **RBAC:** Five roles: `end_user`, `agent`, `senior_agent`, `manager`, `admin`
- **API authentication:** All API calls require Bearer JWT; webhook endpoints use HMAC signature verification

### 6.3 Audit Logging

- All ticket creates, updates, resolves, and message events logged to Elasticsearch with full actor + timestamp
- All AI enrichment events logged (model version, confidence scores, processing time)
- Admin actions (config changes, user management) logged to immutable audit trail
- Logs retained for 7 years (configurable per compliance requirement)

---

## 7. Non-Functional Requirements

| Requirement | Target | Notes |
|-------------|--------|-------|
| Availability | 99.9% (Professional) / 99.99% (Enterprise) | Multi-AZ deployment, automated failover |
| End-to-end ticket processing | P99 < 3.5s | From ingestion to agent inbox |
| API response time | P99 < 200ms | Excluding ML inference endpoints |
| ML inference latency | P99 < 2.3s | Classification; parallel execution with other modules |
| KB search latency | P99 < 80ms | Pinecone query + reranking |
| Max ticket throughput | 50,000 tickets/day | Per tenant; horizontal scaling beyond this |
| Concurrent WebSocket connections | 10,000 per region | Per cluster; auto-scaled |
| Data retention | 7 years | Tickets and audit logs; configurable |
| Backup RTO | < 4 hours | Point-in-time recovery from RDS snapshots |
| Backup RPO | < 1 hour | Continuous WAL archiving to S3 |

---

## 8. Development and Deployment

### 8.1 Repository Structure
```
smartdesk/
├── apps/
│   ├── web/              # React frontend (agent UI, manager dash, chatbot widget)
│   ├── api-gateway/      # Node.js API gateway + WebSocket server
│   ├── ingestion/        # Multi-channel ingestion service
│   ├── pre-processor/    # PII scrubbing, dedup, schema validation
│   ├── classifier/       # Python/FastAPI ML classification service
│   ├── chatbot/          # Python/FastAPI chatbot + RAG service
│   ├── predictor/        # Python/FastAPI predictive maintenance service
│   ├── kb-search/        # Node.js KB semantic search + auto-author
│   ├── sentiment/        # Python/FastAPI sentiment + risk scoring
│   └── aggregator/       # Result merge + PostgreSQL write
├── infra/
│   ├── k8s/              # Kubernetes manifests
│   ├── terraform/        # AWS infrastructure as code
│   └── helm/             # Helm charts
├── shared/
│   ├── types/            # Shared TypeScript types
│   └── utils/            # Shared utilities
└── docs/                 # This file + ADRs + runbooks
```

### 8.2 CI/CD Pipeline
```
Push to feature branch →
  → Unit tests (Jest, pytest)
  → Integration tests (Docker Compose test environment)
  → ML model validation (accuracy regression check)
  → Security scan (Snyk, Trivy)
  → Build Docker images
  → Push to ECR

Merge to main →
  → All above +
  → Deploy to staging (Kubernetes, automatic)
  → Smoke tests (Playwright E2E)
  → Manual approval gate

Tag release →
  → Deploy to production (rolling update, Kubernetes)
  → Post-deploy health checks
  → Rollback on health check failure (automatic)
```

---

*Design specification produced by SmartDesk Engineering Team. Subject to change during development. All architectural decisions recorded in ADR files under `/docs/adr/`. Last updated March 2026.*
