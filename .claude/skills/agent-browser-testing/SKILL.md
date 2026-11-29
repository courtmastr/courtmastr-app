---
name: agent-browser-testing
description: Agent-browser CLI for CourtMastr. Use for interactive browser debugging, quick smoke tests, or accessibility-tree snapshots of the running app; Playwright stays the tool for CI.
---

# Testing with Agent-Browser

**Overview**
Agent-browser is a headless browser automation CLI optimized for AI agents. It provides accessibility tree snapshots with deterministic refs (@e1, @e2) that reduce token usage by 93% compared to standard DOM dumps.

**Quick Start**
```bash
# Setup (one-time)
./scripts/agent-browser.sh setup

# Open app and get snapshot
./scripts/agent-browser.sh open http://localhost:3000
./scripts/agent-browser.sh snapshot

# Login as admin
./scripts/agent-browser.sh login

# Interactive debug mode
./scripts/agent-browser.sh debug
```

**Agent-Browser Commands**
```bash
agent-browser open <url>              # Navigate to URL
agent-browser snapshot -i -c          # Get interactive snapshot (compact)
agent-browser click @e5               # Click element by ref
agent-browser fill @e3 "text"         # Fill input by ref
agent-browser screenshot [path]       # Take screenshot
agent-browser close                   # Close browser
```

**Using in Code**
```typescript
import { AgentBrowser } from './e2e/utils/agent-browser';

const browser = new AgentBrowser();
await browser.open('http://localhost:3000');
const snapshot = await browser.snapshot();
// snapshot.data.refs contains @e1, @e2, etc.
await browser.click('@e5');
await browser.fill('@e3', 'admin@courtmastr.local');
```

**Integration with Playwright**
```typescript
import { test, expect } from './e2e/fixtures/agent-browser-fixtures';

test('example', async ({ page, agentBrowser }) => {
  // Use Playwright for structured testing
  await page.goto('/tournaments');
  
  // Use agent-browser for debugging
  await debugWithAgentBrowser(page, agentBrowser, 'Check tournament list');
});
```

**When to Use What**
| Task | Tool | Reason |
|------|------|--------|
| CI/CD automated testing | Playwright | Structured, reports, parallelization |
| Interactive debugging | Agent-browser | Real-time, snapshots, AI-optimized |
| Mobile testing | Agent-browser | iOS Simulator support |
| Quick smoke tests | Agent-browser | Fast CLI commands |
| Complex user flows | Both | Playwright structure + agent-browser debugging |
