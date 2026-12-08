# CourtMastr v2 - Tournament Management System

[![Vue 3](https://img.shields.io/badge/Vue-3.0-4FC08D?logo=vue.js)](https://vuejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.0-3178C6?logo=typescript)](https://www.typescriptlang.org/)
[![AWS](https://img.shields.io/badge/AWS-Serverless-FF9900)](https://aws.amazon.com/)
[![Vuetify](https://img.shields.io/badge/Vuetify-3.0-1867C0?logo=vuetify)](https://vuetifyjs.com/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

A modern, real-time tournament management system designed specifically for badminton tournaments. Built with Vue 3, TypeScript, and AWS serverless for lightning-fast setup and professional tournament experiences.

## 🎯 Why CourtMastr?

**For Tournament Organizers:**
- ⚡ **Generate brackets in 30 seconds** (not 2-4 hours)
- 📱 **Mobile-optimized scoring** works on any device
- 🔄 **Real-time updates** visible instantly to all participants
- 📊 **Professional presentation** impresses players and sponsors

**For Scorekeepers:**
- 👆 **Large touch-friendly buttons** work with gloves
- 📶 **Offline support** for venues with poor connectivity
- ⚙️ **Automatic badminton rules** (21-point games, win by 2, max 30)
- 🎯 **Queue visibility** for upcoming matches

**For Players & Spectators:**
- 🔗 **Public brackets** via shareable URLs
- 📈 **Live scores** updating in real-time
- 📅 **Self-service registration** without paperwork
- 🏆 **Immediate results** when matches complete

## 📚 Documentation

### Quick Start
- **[Getting Started](#getting-started)** - Installation and local development
- **[Deployment Guide](#deployment-production)** - Production deployment steps

### Project Documentation
- **[Product Requirements (PRD)](docs/PRD.md)** - Features, user flows, and requirements
- **[Technical Design (TDD)](docs/TDD.md)** - Architecture, data models, implementation details
- **[Documentation Index](docs/README.md)** - Complete documentation directory

### Development Guides
- **[Coding Patterns](docs/coding-patterns/CODING_PATTERNS.md)** - Code patterns and anti-patterns
- **[Data Model Rules](docs/migration/DATA_MODEL_MIGRATION_RULES.md)** - Critical data model guidelines
- **[Debug Knowledge Base](docs/debug-kb/README.md)** - Troubleshooting and error resolution

### Project Intelligence (for AI Agents)
- **[Technical Domain](.opencode/context/project-intelligence/technical-domain.md)** - Tech stack, architecture, patterns
- **[Business Domain](.opencode/context/project-intelligence/business-domain.md)** - User needs, value proposition, roadmap
- **[Business-Tech Bridge](.opencode/context/project-intelligence/business-tech-bridge.md)** - Feature mappings and trade-offs
- **[Decisions Log](.opencode/context/project-intelligence/decisions-log.md)** - Architectural decisions with context

## ✨ Features

### Core Tournament Lifecycle
- **🏆 Tournament Management** - Create tournaments with flexible settings, dates, and locations
- **📋 Categories** - Support for singles, doubles, mixed doubles across age groups (U10 to 55+)
- **📝 Player Registration** - Self-service registration with admin approval workflow
- **🏅 Bracket Generation** - Single/double elimination and round robin with smart seeding
- **📱 Real-time Scoring** - Mobile-optimized interface with automatic badminton rules
- **📊 Public Brackets** - Shareable, real-time updating brackets for spectators

### Advanced Features
- **⚡ Smart Scheduling** - Automated court assignment with rest time constraints
- **🏟️ Court Management** - Track court status, handle maintenance, optimize utilization
- **🔄 Real-time Sync** - Live score updates across all devices
- **📴 Offline Support** - PWA works without connectivity, syncs when restored
- **🔒 Role-based Access** - Admin, organizer, scorekeeper, player permissions
- **📈 Audit Logging** - Complete history of all changes for dispute resolution

## 🛠️ Tech Stack

### Frontend
- **[Vue 3](https://vuejs.org/)** - Composition API for complex state management
- **[TypeScript](https://www.typescriptlang.org/)** - Strict mode for type safety
- **[Vite](https://vitejs.dev/)** - Fast HMR and optimized builds
- **[Vuetify 3](https://vuetifyjs.com/)** - Material Design components
- **[Pinia](https://pinia.vuejs.org/)** - Official Vue 3 state management

### Backend & Infrastructure
- **AWS serverless** - Pay per use, no always-on compute
  - **API Gateway + Lambda** - The API in `services/api`, described by `api/openapi.yaml`
  - **DynamoDB** - One table per environment; only Lambda handlers read or write it
  - **Cognito** - Sign-in and role-based access
  - **S3 + CloudFront** - Hosting and precomputed public pages
- **Terraform** - Infrastructure as code in `infra/terraform/aws`
- **[brackets-manager](https://www.npmjs.com/package/brackets-manager)** - Professional tournament bracket algorithms

### Development & Testing
- **[Vitest](https://vitest.dev/)** - Fast unit testing
- **[Playwright](https://playwright.dev/)** - E2E browser automation
- **[Vite PWA Plugin](https://vite-pwa-org.netlify.app/)** - Progressive Web App capabilities

### Architecture Highlights
- 🏗️ **Serverless Cloud-Native** - Scales with use and costs nothing when idle
- 📱 **PWA with Offline Support** - Works at venues with poor connectivity
- 🔄 **API-first** - Types and clients are generated from the OpenAPI contract
- 🎯 **TypeScript Strict Mode** - No `any`, explicit types throughout

## 🚀 Getting Started

### Prerequisites

- **Node.js 22+** ([Download](https://nodejs.org/))
- **Git** ([Download](https://git-scm.com/))

### Quick Start (5 minutes)

```bash
# 1. Clone repository
git clone <repository-url>
cd courtmastr-app

# 2. Install dependencies
npm install

# 3. Start development (run in separate terminals)
npm run api:dev    # Terminal 1: local API (in-process DynamoDB fake, dev token issuer)
npm run dev        # Terminal 2: Vite dev server

# 4. (Optional) Seed test data
npm run api:seed
```

**Access Points:**
- 🌐 **Application**: http://localhost:3000

Local development needs no env file and no cloud account. See `.env.template`.

### Development Workflow

**Recommended Terminal Setup:**

| Terminal | Command | Purpose |
|----------|---------|---------|
| 1 | `npm run api:dev` | Local API |
| 2 | `npm run dev` | Vite dev server with HMR |
| 3 | `npm run test` | Vitest in watch mode (optional) |

**Useful Commands:**

```bash
# Development
npm run dev              # Start Vite dev server
npm run dev:log          # Dev server with logging
npm run api:dev          # Start the local API
npm run api:seed         # Seed the local API
npm run mobile:dev       # Start the mobile app dev server

# Testing
npm run test             # Run Vitest in watch mode
npm run test -- --run    # Run tests once (CI mode)
npm run test:integration # API and integration suites
npx playwright test      # Run E2E tests

# Build
npm run build            # Production build
npm run preview          # Preview production build

# Code Quality
npm run lint             # ESLint with auto-fix
npm run type-check       # TypeScript checking
npm run api:lint         # Lint api/openapi.yaml
npm run api:gen          # Regenerate the API packages
```

---

## 🏗️ Architecture Overview

### System Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                 Clients (browser, mobile app)                │
│  ┌──────────────┐  ┌──────────────┐  ┌──────────────────┐  │
│  │   Vue 3 App   │  │  PWA Service │  │  Cognito sign-in │  │
│  │  (Pinia)      │  │   Worker     │  │   (Roles)        │  │
│  └──────┬───────┘  └──────────────┘  └──────────────────┘  │
└─────────┼───────────────────────────────────────────────────┘
          │ HTTPS / WebSocket
          ▼
┌─────────────────────────────────────────────────────────────┐
│                             AWS                              │
│  ┌──────────────┐  ┌──────────────┐  ┌──────────────────┐  │
│  │  CloudFront   │  │ API Gateway  │  │    DynamoDB      │  │
│  │    + S3       │  │  + Lambda    │  │  (single table)  │  │
│  └───────────────┘  └──────────────┘  └──────────────────┘  │
└─────────────────────────────────────────────────────────────┘
```

### Project Structure

```
courtmastr-app/
├── src/                          # Web application
│   ├── components/               # Shared Vue components
│   ├── composables/              # Vue composables (use*.ts)
│   ├── features/                 # Feature-based views
│   ├── services/                 # API client and external services
│   ├── stores/                   # Pinia stores (Setup Store pattern)
│   └── types/                    # Central TypeScript definitions
├── api/openapi.yaml              # The API contract
├── packages/                     # Generated API packages and shared domain logic
├── services/                     # api, realtime, projector, cognito-triggers, migrate
├── apps/mobile/                  # Mobile app for players and scorers
├── infra/terraform/aws/          # Infrastructure (staging and prod)
├── docs/                         # Documentation
├── tests/                        # Test files
└── e2e/                          # Playwright tests
```

### Key Architectural Decisions

| Decision | Rationale |
|----------|-----------|
| **AWS serverless** | Pay per use; idle cost stays at $0 |
| **API-first (OpenAPI)** | One contract for web, mobile and partners |
| **DynamoDB single table** | On-demand capacity; clients never touch the table |
| **Vue 3 + TypeScript** | Clean state management; excellent TypeScript support |
| **PWA plus one mobile app** | Shared domain logic across all clients |

See **[ADR-001](docs/architecture/aws/ADR-001-aws-serverless-migration.md)** and **[DynamoDB design](docs/architecture/aws/DYNAMODB_DESIGN.md)** for full context.

---

## 📖 Project Intelligence (AI-First Documentation)

This project includes comprehensive **Project Intelligence** in `.opencode/context/project-intelligence/` designed for AI agents and new team members:

| Document | Purpose |
|----------|---------|
| **[Technical Domain](.opencode/context/project-intelligence/technical-domain.md)** | Tech stack, code patterns, naming conventions, standards |
| **[Business Domain](.opencode/context/project-intelligence/business-domain.md)** | User needs, value proposition, roadmap, success metrics |
| **[Business-Tech Bridge](.opencode/context/project-intelligence/business-tech-bridge.md)** | How features map to technical solutions |
| **[Decisions Log](.opencode/context/project-intelligence/decisions-log.md)** | Architectural decisions with alternatives and rationale |
| **[Living Notes](.opencode/context/project-intelligence/living-notes.md)** | Active issues, technical debt, lessons learned |

### Quick Intelligence Reference

**Tech Stack**: Vue 3 + TypeScript + Vuetify 3 + Pinia + AWS serverless

**Code Patterns**:
- Vue 3 Composition API with `<script setup lang="ts">`
- Pinia Setup Stores (ref() state, computed() getters, async actions)
- Composables for reusable logic (`useParticipantResolver`, `useMatchScheduler`)
- Typed API client calls from stores; no direct database access

**Critical Data Rules**:
- Change `api/openapi.yaml` first, then run `npm run api:gen`
- Every route carries an `x-courtmastr-authz` rule
- `participant.name` = registration ID (not `participant.id`)

---

## 🚢 Deployment (Production)

Deploys run in GitHub Actions only. Nobody deploys from a local machine.

- **Staging** deploys after CI passes on `master`.
- **Production** deploys through the manual "AWS production" workflow.

See **[CI/CD](docs/process/CI_CD.md)** and **[AWS production deploy](docs/process/AWS_PROD_DEPLOY.md)**.

### Before Opening a PR

```bash
npm run pre-pr   # lint, tests and build, as CI runs them
```

---

## 🧪 Testing

### Test Strategy

| Type | Tool | Command | Coverage Target |
|------|------|---------|----------------|
| **Unit** | Vitest | `npm run test` | 80% |
| **E2E** | Playwright | `npx playwright test` | Critical paths |
| **Manual** | Browser | `npm run dev` | UX validation |

### Running Tests

```bash
# Unit tests (watch mode)
npm run test

# Unit tests (CI mode)
npm run test -- --run

# E2E tests
npx playwright test

# E2E with UI
npx playwright test --ui

# E2E headed (see browser)
npx playwright test --headed
```

---

## 🏗️ Development Guide

### Code Standards

1. **TypeScript Strict Mode** - No `any`, explicit return types
2. **Vue 3 Composition API** - Use `<script setup lang="ts">`
3. **Import Order** - Vue → Router → Pinia → composables → services → types
4. **Vuetify Components** - Use Material Design components exclusively
5. **Error Handling** - Try/catch with emoji-prefixed logs (🎯, ❌, ✅)
6. **API-first** - Edit `api/openapi.yaml` before the handler or the client

### Naming Conventions

| Type | Convention | Example |
|------|-----------|---------|
| Files | kebab-case | `use-match-scheduler.ts` |
| Components | PascalCase | `StatusBadge.vue` |
| Composables | camelCase with `use` | `useTournamentStore` |
| Types | PascalCase | `Tournament`, `MatchStatus` |
| Constants | UPPER_SNAKE | `USE_CLOUD_FUNCTION` |

See **[Coding Patterns](docs/coding-patterns/CODING_PATTERNS.md)** for complete guidelines.

---

## 🤝 Contributing

We welcome contributions! Please follow these steps:

1. **Fork** the repository
2. **Create a feature branch**: `git checkout -b feature/amazing-feature`
3. **Make your changes** following our [coding patterns](docs/coding-patterns/CODING_PATTERNS.md)
4. **Run tests**: `npm run test -- --run`
5. **Run linting**: `npm run lint`
6. **Run type check**: `npm run type-check`
7. **Commit** with descriptive messages
8. **Push** and create a Pull Request

### Commit Message Format

```
type(scope): subject

body (optional)

footer (optional)
```

Types: `feat`, `fix`, `docs`, `style`, `refactor`, `test`, `chore`

Example:
```
feat(scoring): add score correction with audit trail

- Allow admins to correct scores post-match
- Log all corrections to audit collection
- Show correction history in match details
```

---

## 📊 Project Status

### Implemented ✅
- Tournament and category management
- Player registration with approval workflow
- Single/double elimination bracket generation
- Mobile-optimized real-time scoring
- Public live brackets
- Court management and assignment
- PWA with offline support

### In Progress 🚧
- Player check-in system (Q1 2026)
- Score correction with audit trail (Q1 2026)

### Planned 📋
- Reporting and analytics (Q2 2026)
- User management dashboard (Q2 2026)
- Payment integration (under evaluation)
- Multi-sport support (research phase)

See **[Living Notes](.opencode/context/project-intelligence/living-notes.md)** for detailed status.

---

## 📄 License

MIT License - see [LICENSE](LICENSE) file for details.

---

## 🆘 Support & Resources

- **Documentation**: [docs/README.md](docs/README.md)
- **Debug KB**: [docs/debug-kb/README.md](docs/debug-kb/README.md)
- **Data Model Rules**: [docs/migration/DATA_MODEL_MIGRATION_RULES.md](docs/migration/DATA_MODEL_MIGRATION_RULES.md)
- **Issues**: [GitHub Issues](../../issues)

---

<p align="center">
  Built with ❤️ for the badminton community
</p>
