// `npm run api:dev`: the local API on :3010 against DynamoDB Local (DDB_ENDPOINT) or, without it, the in-process
// fake (data lives only as long as the process). Tokens: POST http://localhost:3010/__dev/token {"sub":"alice","groups":[]}.
import { liveTicketConfigFromEnv } from '../src/integrations';
import { createLogger } from '../src/logging';
import { DEFAULT_PORT, assertLocalEnvironment, createLocalRuntime, createRequestListener, listen } from './server';

const main = async (): Promise<void> => {
  assertLocalEnvironment(process.env);
  const port = Number(process.env.API_PORT ?? DEFAULT_PORT);
  const host = process.env.API_HOST ?? '127.0.0.1';
  const logger = createLogger({ serviceName: 'courtmastr-api-local' });
  const runtime = await createLocalRuntime({
    ddbEndpoint: process.env.DDB_ENDPOINT,
    tableName: process.env.TABLE_NAME ?? 'courtmastr-dev',
    issuerUrl: `http://localhost:${port}/__dev`,
    logger,
    // On by default, as on staging (spec 01); PUBLIC_WS_ENABLED=false turns it off.
    realtime: { publicDir: process.env.PUBLIC_DIR, publicWsEnabled: process.env.PUBLIC_WS_ENABLED === undefined || liveTicketConfigFromEnv(process.env).publicWsEnabled },
  });
  const realtime = runtime.realtime;
  const server = await listen(
    createRequestListener({ app: runtime.app, issuer: runtime.issuer, logger, deps: runtime.deps, identity: runtime.identity, objects: runtime.objects, publicDir: realtime?.publicDir }),
    port,
    host,
    realtime?.ws,
  );
  // API_PUBLIC_URL: the origin browsers reach the API through (the Vite dev server proxies /v1, /__dev and /ws),
  // so presigned upload URLs and asset URLs are same-origin for the SPA. Defaults to the listener.
  runtime.setBaseUrl((process.env.API_PUBLIC_URL ?? server.url).replace(/\/$/, ''));
  console.log(`CourtMastr API (local) on ${server.url}/v1  storage=${runtime.storage} table=${runtime.tableName}`);
  console.log(`Token issuer: POST ${server.url}/__dev/token {"sub":"<persona>","groups":["admin"]?}  JWKS: ${server.url}/__dev/jwks.json`);
  console.log(`Volunteer sessions: POST ${server.url}/v1/public/volunteer-sessions {"tournamentId","role","pin","mode"?} (PINs set by api:seed)`);
  if (runtime.storage === 'in-process-fake') console.log('No DDB_ENDPOINT: using the in-process DynamoDB stand-in (data is lost on exit).');
  if (realtime) {
    console.log(`Realtime: ws://${server.url.replace(/^https?:\/\//, '')}/ws?token=<jwt|volunteer|ticket>  public read models: ${server.url}/v1/public/... from ${realtime.publicDir}`);
    console.log(`Public live tickets (PUBLIC_WS_ENABLED): ${runtime.deps.config.publicWsEnabled ? 'on' : 'off'}`);
  } else {
    console.log('Realtime off: DynamoDB Local has no change feed here (stream pump, projector and broadcaster need the in-process fake).');
  }
  const shutdown = (): void => {
    realtime?.stop();
    void server.close().then(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
};

main().catch((err: unknown) => {
  console.error('api:dev failed:', err);
  process.exit(1);
});
