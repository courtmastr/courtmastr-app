---
name: debug-kb
description: Debug KB protocol for CourtMastr. Use when an npm `:log` command fails and prints a Fingerprint, or when recording a fix in docs/debug-kb/.
---

# Debug KB Protocol

When a `:log` command fails, output shows:
```
Fingerprint: <8-char-id>
Log saved: docs/debug-kb/_artifacts/<file>.log
```

**On Failure:**
1. Capture the fingerprint
2. Search KB: `docs/debug-kb/<fingerprint>.md`, `docs/debug-kb/index.yml`
3. If entry exists: try Fix(final) first
4. If not: create from TEMPLATE.md
5. Record ONE attempt per change

**On Success:**
- Write Root cause (ONE sentence)
- Write Fix (final) with exact steps
- Write Verification with runnable commands
- Set status to ✅ fixed or 🟡 workaround
