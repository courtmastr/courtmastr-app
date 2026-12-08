#!/usr/bin/env node
// Prints the value for the GitHub secret DOCS_INTERNAL_AUTH_SHA256: the SHA-256 of the HTTP Basic Authorization
// header that opens the full API reference at /developers/internal on staging. The password is read from stdin
// (never a CLI argument, so it stays out of shell history). Usage:
//   npm run api:docs:password            (prompts; user name "courtmastr")
//   DOCS_USER=qa npm run api:docs:password
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';

const user = process.env.DOCS_USER || 'courtmastr';
const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: process.stdin.isTTY });
if (process.stdin.isTTY) {
  process.stderr.write(`Password for user "${user}" (at least 16 characters): `);
  rl._writeToOutput = () => {};
}
rl.once('line', (password) => {
  rl.close();
  if (process.stdin.isTTY) process.stderr.write('\n');
  if (password.length < 16) {
    console.error('Use at least 16 characters.');
    process.exit(1);
  }
  const header = `Basic ${Buffer.from(`${user}:${password}`, 'utf8').toString('base64')}`;
  console.log(createHash('sha256').update(header).digest('hex'));
});
