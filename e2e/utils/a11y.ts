// Accessibility checks from Chromium's own accessibility tree (issue 303). axe-core is not a dependency; this reads
// the names a screen reader gets (Accessibility.getFullAXTree) and the page's h1 count.
import type { Page } from '@playwright/test';

const NAMED_ROLES = new Set(['button', 'checkbox', 'combobox', 'listbox', 'radio', 'searchbox', 'slider', 'spinbutton', 'switch', 'textbox', 'tab']);

interface AXValue {
  value?: unknown;
}
interface AXNode {
  ignored?: boolean;
  role?: AXValue;
  name?: AXValue;
  properties?: { name: string; value: AXValue }[];
}

export interface A11yFindings {
  /** Roles of enabled controls with an empty accessible name, one entry per control. */
  readonly unnamed: string[];
  readonly h1Count: number;
}

export const a11yFindings = async (page: Page): Promise<A11yFindings> => {
  const cdp = await page.context().newCDPSession(page);
  try {
    const { nodes } = (await cdp.send('Accessibility.getFullAXTree')) as { nodes: AXNode[] };
    const unnamed = nodes
      .filter((n) => !n.ignored && NAMED_ROLES.has(String(n.role?.value ?? '')))
      .filter((n) => !n.properties?.some((p) => p.name === 'disabled' && p.value.value === true))
      .filter((n) => String(n.name?.value ?? '').trim() === '')
      .map((n) => String(n.role?.value));
    const h1Count = await page.locator('h1:visible').count();
    return { unnamed, h1Count };
  } finally {
    await cdp.detach().catch(() => undefined);
  }
};
