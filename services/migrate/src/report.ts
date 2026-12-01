// Dry-run report (DDB 10.2 step 4): counts per source collection and per item type, rejects with reasons, warnings,
// the O6 role report, the O21 PIN report and the validator result. The markdown masks every email; the full role
// report (emails included, for the owner's O6 approval) is a separate file that stays out of git.
import { collectionPattern } from './extract';
import type { SourceDoc } from './snapshot';
import { maskEmail, type Outcome } from './transform/common';
import type { TransformResult } from './transform';
import type { ValidationResult } from './validate';

export interface DryRunReport {
  readonly generatedAt: string;
  readonly ok: boolean;
  readonly sourceDocs: number;
  readonly items: number;
  readonly sourceByPattern: Record<string, Partial<Record<Outcome, number>>>;
  readonly itemsByType: Record<string, number>;
  readonly rejectsByReason: Record<string, number>;
  readonly rejects: TransformResult['rejects'];
  readonly warningsByCode: Record<string, number>;
  readonly warnings: TransformResult['warnings'];
  readonly validation: ValidationResult;
  readonly roles: {
    readonly admins: { userId: string; email?: string; approved: boolean }[];
    readonly organizers: number;
    readonly scorekeepers: number;
    readonly otherRoles: Record<string, number>;
    readonly nonCreatorOrganizers: number;
    readonly approvedAdminsWithoutUser: readonly string[];
  };
  readonly storage: { readonly copy: number; readonly skipRegenerated: number; readonly unmapped: number; readonly bytes: number };
  readonly urlRewrites: number;
  readonly sections: Readonly<Record<string, unknown>>;
}

const bump = (map: Record<string, number>, key: string): void => {
  map[key] = (map[key] ?? 0) + 1;
};

export const buildReport = (result: TransformResult, docs: readonly SourceDoc[], validation: ValidationResult, generatedAt: string): DryRunReport => {
  const sourceByPattern: Record<string, Partial<Record<Outcome, number>>> = {};
  for (const doc of docs) {
    const pattern = collectionPattern(doc.path);
    const outcome = result.outcomes.get(doc.path) ?? 'ignored';
    const row = (sourceByPattern[pattern] ??= {});
    row[outcome] = (row[outcome] ?? 0) + 1;
  }
  const itemsByType: Record<string, number> = {};
  for (const item of result.items) bump(itemsByType, String(item.type));
  const rejectsByReason: Record<string, number> = {};
  for (const r of result.rejects) bump(rejectsByReason, r.reason);
  const warningsByCode: Record<string, number> = {};
  for (const w of result.warnings) bump(warningsByCode, w.code);
  const manifest = result.storageManifest;
  // Internal lookups (Maps, or emails) stay out of the report.
  const { emailClaims: _claims, roles: _roles, urlRewrites: _rewrites, playerAliases: _aliases, rosterAliases: _rosters, rosterPeople: _people, trustedGlobalLinks: _trusted, authAccounts: _accounts, ...sections } = result.sections;
  void _trusted;
  void _accounts;
  void _claims;
  void _roles;
  void _rewrites;
  void _aliases;
  void _rosters;
  return {
    generatedAt,
    ok: validation.ok,
    sourceDocs: docs.length,
    items: result.items.length,
    sourceByPattern: Object.fromEntries(Object.entries(sourceByPattern).sort(([a], [b]) => a.localeCompare(b))),
    itemsByType: Object.fromEntries(Object.entries(itemsByType).sort(([a], [b]) => a.localeCompare(b))),
    rejectsByReason,
    rejects: result.rejects,
    warningsByCode,
    warnings: result.warnings,
    validation,
    roles: {
      admins: result.roles.admins.map((a) => ({ userId: a.userId, ...(a.email ? { email: maskEmail(a.email) } : {}), approved: a.approved })),
      organizers: result.roles.organizers.length,
      scorekeepers: result.roles.scorekeepers,
      otherRoles: result.roles.otherRoles,
      nonCreatorOrganizers: result.roles.nonCreatorOrganizers.length,
      approvedAdminsWithoutUser: result.roles.approvedAdminsWithoutUser,
    },
    storage: {
      copy: manifest.filter((m) => m.action === 'copy').length,
      skipRegenerated: manifest.filter((m) => m.action === 'skip_regenerated').length,
      unmapped: manifest.filter((m) => m.action === 'unmapped').length,
      bytes: manifest.filter((m) => m.action === 'copy').reduce((n, m) => n + m.bytes, 0),
    },
    urlRewrites: result.urlRewrites.length,
    sections,
  };
};

const table = (rows: readonly (readonly (string | number)[])[], header: readonly string[]): string =>
  [`| ${header.join(' | ')} |`, `| ${header.map(() => '---').join(' | ')} |`, ...rows.map((r) => `| ${r.join(' | ')} |`)].join('\n');

const OUTCOMES: readonly Outcome[] = ['mapped', 'merged', 'archived', 'rebuilt', 'ignored', 'rejected'];

export const renderMarkdown = (report: DryRunReport): string => {
  const parts: string[] = [];
  parts.push(`# Migration dry run\n\nGenerated ${report.generatedAt}. Result: **${report.ok ? 'PASS' : 'BLOCKED'}**. ${report.sourceDocs} source documents, ${report.items} items.`);
  parts.push(
    `## Source documents by collection\n\n${table(
      Object.entries(report.sourceByPattern).map(([p, o]) => [`\`${p}\``, ...OUTCOMES.map((k) => o[k] ?? 0)]),
      ['collection', ...OUTCOMES],
    )}`,
  );
  parts.push(`## Items by type\n\n${table(Object.entries(report.itemsByType), ['type', 'items'])}`);
  parts.push(
    `## Validation\n\n${
      report.validation.findings.length === 0
        ? 'No findings.'
        : table(
            report.validation.findings.map((f) => [f.check, f.blocking ? 'blocking' : 'warning', f.count, f.examples.slice(0, 3).map((e) => `\`${e}\``).join(', ')]),
            ['check', 'severity', 'count', 'examples'],
          )
    }`,
  );
  const dropped = (report.sections.droppedMatchResults ?? {}) as Record<string, number>;
  if (Object.keys(dropped).length > 0) {
    parts.push(
      `## Warning: dropped match results\n\nOrphan \`match_scores\` that carry a result (winner, completed or walkover status, or a completed game) whose bracket match no longer exists. They are not imported; the owner confirms each scope.\n\n${table(Object.entries(dropped), ['bracket scope', 'results dropped'])}`,
    );
  }
  const merged = (report.sections.mergedPlayers ?? []) as { survivorId: string; loserId: string; email?: string; differs: string[]; repointed: Record<string, number> }[];
  if (merged.length > 0) {
    parts.push(
      `## Merged players\n\nDuplicate global players with the same email and name, merged into the survivor (the loser imports as a merged identity).\n\n${table(
        merged.map((m) => [m.survivorId, m.loserId, m.email ?? '', Object.entries(m.repointed).map(([k, v]) => `${k} ${v}`).join(', '), m.differs.join(', ') || 'none']),
        ['survivor', 'merged', 'email (masked)', 'references repointed', 'differs (survivor kept)'],
      )}`,
    );
  }
  const droppedLinks = (report.sections.untrustedPlayerLinks ?? []) as { playerId: string; userId: string; reason: string; tournamentId?: string }[];
  if (droppedLinks.length > 0) {
    const byReason: Record<string, number> = {};
    for (const l of droppedLinks) byReason[`${l.tournamentId ? 'roster row' : 'global player'}: ${l.reason}`] = (byReason[`${l.tournamentId ? 'roster row' : 'global player'}: ${l.reason}`] ?? 0) + 1;
    parts.push(
      `## Review: dropped player links (${droppedLinks.length})\n\nLegacy player-to-user links with no proof of ownership are not imported (SEC-10, #318-#321). The player keeps its email claim; the owner relinks by verified email after signing in on AWS. Ids are in \`sections.untrustedPlayerLinks\`.\n\n${table(Object.entries(byReason), ['kind: reason', 'links'])}`,
    );
  }
  parts.push(`## Rejects\n\n${Object.keys(report.rejectsByReason).length === 0 ? 'None.' : table(Object.entries(report.rejectsByReason), ['reason', 'documents'])}`);
  parts.push(`## Warnings\n\n${Object.keys(report.warningsByCode).length === 0 ? 'None.' : table(Object.entries(report.warningsByCode), ['code', 'count'])}`);
  const r = report.roles;
  parts.push(
    `## Roles (O6)\n\nLegacy \`users.role\` is dropped; only the Cognito \`admin\` group grants platform authority. Organizers become tournament and org memberships.\n\n${table(
      r.admins.map((a) => [a.userId, a.email ?? '', a.approved ? 'yes' : 'NO']),
      ['legacy admin uid', 'email (masked)', 'approved'],
    )}\n\nOrganizers: ${r.organizers}. Scorekeepers: ${r.scorekeepers}. Other roles: ${JSON.stringify(r.otherRoles)}. Non-creator tournament organizers (SEC-02 review): ${r.nonCreatorOrganizers}. Approved admins without a users doc: ${r.approvedAdminsWithoutUser.length}.`,
  );
  parts.push(`## Storage\n\nCopy ${report.storage.copy} objects (${report.storage.bytes} bytes); ${report.storage.skipRegenerated} public snapshots regenerated; ${report.storage.unmapped} unmapped. URL rewrites: ${report.urlRewrites}.`);
  parts.push(`## Sections\n\n\`\`\`json\n${JSON.stringify(report.sections, null, 2)}\n\`\`\``);
  return `${parts.join('\n\n')}\n`;
};
