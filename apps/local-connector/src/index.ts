import { buildApp } from './app.ts';
import { createBridgeLogger, resolveBridgeLogLevel } from './bridge-logging.ts';
import { loadConfig } from './config.ts';

async function main(): Promise<void> {
  try {
    const config = loadConfig();
    const logger = createBridgeLogger((line) => console.log(line), resolveBridgeLogLevel([], process.env), 'connector');
    const app = await buildApp({ config, logger });

    await app.listen({ host: config.host, port: config.port });
    console.log(`DCAT connector listening on http://${config.host}:${config.port} (${config.mode} mode)`);
    console.log('Salesforce CLI is invoked only through fixed, read-only allowlisted commands.');

    // Shutdown must be bounded: app.close() waits for in-flight handlers
    // (e.g. a long org login), so race it against a timeout, exit on a
    // second signal, and never let a close rejection go unhandled.
    let closing = false;
    const shutdown = () => {
      if (closing) {
        process.exit(1);
      }
      closing = true;
      const timedOut = new Promise<never>((_resolve, reject) => {
        setTimeout(() => reject(new Error('shutdown timed out')), 10_000);
      });
      Promise.race([app.close(), timedOut]).then(
        () => process.exit(0),
        () => process.exit(1),
      );
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  } catch (error) {
    console.error('Could not start the DCAT connector.', error);
    process.exitCode = 1;
  }
}

await main();
