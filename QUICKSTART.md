# Quick Start Guide

Get CourtMastr running locally in 5 minutes.

## ⚡ Prerequisites

- [Node.js 22+](https://nodejs.org/) installed
- [Git](https://git-scm.com/) installed

No cloud account and no env file are needed for local development.

## 🚀 5-Minute Setup

### Step 1: Clone and Install

```bash
git clone <repository-url>
cd courtmastr-app
npm install
```

### Step 2: Start Development

Open **two terminal windows**:

**Terminal 1 - Local API** (in-process DynamoDB fake, dev token issuer):
```bash
npm run api:dev
```

**Terminal 2 - Vite Dev Server:**
```bash
npm run dev
```

**Optional - Seed Data** (the local API must be running):
```bash
npm run api:seed
```

The seed creates a club, a tournament and one persona per role. It prints what it made.

### Step 3: Open in Browser

- **App**: http://localhost:3000

## 🧪 Verify Installation

```bash
# Unit tests
npm run test -- --run

# Type checking
npm run type-check

# Linting
npm run lint
```

## 🛠️ Common Issues

### Issue: The app cannot reach the API

**Solution**: Check that `npm run api:dev` is still running in its terminal.

### Issue: "Module not found" errors

**Solution**:
```bash
rm -rf node_modules
npm install
```

### Issue: Port 3000 already in use

**Solution**:
```bash
# Kill process on port 3000
lsof -ti:3000 | xargs kill -9

# Or use different port
npm run dev -- --port 3001
```

## 📝 Next Steps

### Learn the Codebase

1. Read [AGENTS.md](AGENTS.md) for the stack, commands and rules
2. Review the [DynamoDB design](docs/architecture/aws/DYNAMODB_DESIGN.md) and `api/openapi.yaml`
3. Check [Coding Patterns](docs/coding-patterns/CODING_PATTERNS.md)

### Make Your First Change

1. Create a branch: `git checkout -b feature/my-first-feature`
2. Find a "good first issue" in GitHub Issues
3. Make changes following [code standards](CONTRIBUTING.md#code-standards)
4. Run `npm run pre-pr`
5. Commit and push

### Understanding the Structure

```
src/
├── components/     # Vue components (.vue files)
├── composables/    # Reusable logic (use*.ts)
├── stores/         # Pinia stores
├── services/       # API client
└── types/          # TypeScript types

Key places to know:
- api/openapi.yaml               # The API contract
- services/api/src/handlers/     # API route handlers
- packages/domain/src/           # Brackets, pools, scheduling, scoring, standings
- src/stores/tournaments.ts      # Tournament state
```

## 🆘 Getting Help

- **Stuck?** Check [Debug KB](docs/debug-kb/README.md)
- **Questions?** Open a [GitHub Discussion](../../discussions)
- **Found a bug?** Create an [issue](../../issues)

Happy coding! 🏸
