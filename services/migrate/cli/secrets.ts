// Secret references (AGENTS.md "Secrets Management"): never a raw value on the command line. `env:NAME` reads an
// environment variable, `file:path` reads a file (trailing newline trimmed). Anything else is refused.
import { readFile } from 'node:fs/promises';

export const resolveSecret = async (ref: string | undefined, env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> => {
  if (ref === undefined) return undefined;
  if (ref.startsWith('env:')) {
    const value = env[ref.slice(4)];
    if (!value) throw new Error(`secret ${ref}: the environment variable is not set`);
    return value;
  }
  if (ref.startsWith('file:')) return (await readFile(ref.slice(5), 'utf8')).replace(/\r?\n$/, '');
  throw new Error('secrets are passed as env:NAME or file:path references, never as raw values');
};
