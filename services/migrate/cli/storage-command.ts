// `storage-copy`: walks storage-manifest.jsonl and copies every `copy` entry. Dry run (counts only) without
// --execute. --dest-dir copies into a local directory (rehearsal); --bucket writes to S3.
import { S3Client } from '@aws-sdk/client-s3';
import { flagBool, flagString, requireFlag, type ParsedArgs } from './args';
import { resolveSecret } from './secrets';
import { emulatorToken } from '../src/firestore/rest';
import { readAll } from '../src/snapshot';
import { copyObjects, type ManifestEntry } from '../src/storage';
import { directorySink, gcsSource, s3Sink } from '../src/storage-io';

export const runStorageCopy = async (args: ParsedArgs): Promise<number> => {
  const manifest = await readAll<ManifestEntry>(requireFlag(args, 'manifest'));
  const tokenRef = flagString(args, 'token');
  const token = tokenRef ? await resolveSecret(tokenRef) : undefined;
  const source = gcsSource({ host: flagString(args, 'source-host', 'http://127.0.0.1:9199') as string, token: token ? async () => token : emulatorToken });
  const destDir = flagString(args, 'dest-dir');
  const bucket = flagString(args, 'bucket');
  if (!destDir && !bucket) throw new Error('--bucket or --dest-dir is required');
  const sink = destDir ? directorySink(destDir) : s3Sink(new S3Client({ region: flagString(args, 'region'), endpoint: flagString(args, 's3-endpoint'), forcePathStyle: Boolean(flagString(args, 's3-endpoint')) }), bucket as string);
  const summary = await copyObjects(manifest, { source, sink }, { execute: flagBool(args, 'execute') });
  console.log(`${flagBool(args, 'execute') ? 'storage copy' : 'DRY RUN (pass --execute to copy)'}: ${JSON.stringify({ ...summary, failed: summary.failed.length })}`);
  for (const f of summary.failed.slice(0, 20)) console.log(`  failed ${f.source}: ${f.error}`);
  return summary.failed.length > 0 ? 3 : 0;
};
