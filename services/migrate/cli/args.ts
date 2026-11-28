// Tiny argv parser for the migrate CLI: `--flag`, `--key value`, `--key=value`; everything else is positional.
export interface ParsedArgs {
  readonly command: string | undefined;
  readonly positional: readonly string[];
  readonly flags: ReadonlyMap<string, string | true>;
}

export const parseArgs = (argv: readonly string[]): ParsedArgs => {
  const flags = new Map<string, string | true>();
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    if (eq !== -1) {
      flags.set(arg.slice(2, eq), arg.slice(eq + 1));
      continue;
    }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      flags.set(arg.slice(2), next);
      i += 1;
    } else flags.set(arg.slice(2), true);
  }
  return { command: positional[0], positional: positional.slice(1), flags };
};

export const flagString = (args: ParsedArgs, name: string, fallback?: string): string | undefined => {
  const value = args.flags.get(name);
  return typeof value === 'string' ? value : fallback;
};

export const requireFlag = (args: ParsedArgs, name: string): string => {
  const value = flagString(args, name);
  if (!value) throw new Error(`--${name} is required`);
  return value;
};

export const flagBool = (args: ParsedArgs, name: string): boolean => {
  const value = args.flags.get(name);
  return value === true || value === 'true' || value === '1';
};
