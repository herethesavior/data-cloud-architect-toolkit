import { safeErrorMessage } from '@dcat/salesforce-cli';
import { formatBridgeLine, resolveBridgeColor } from '../../../apps/local-connector/src/bridge-logging.ts';
import { main } from './main.ts';

const controller = new AbortController();
let signalCount = 0;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    signalCount += 1;
    // First signal asks the bridge to stop gracefully; a second one force-exits
    // instead of leaving a wedged installer or login holding the terminal.
    if (signalCount > 1) process.exit(130);
    controller.abort();
  });
}

await main(process.argv.slice(2), controller.signal).catch((error: unknown) => {
  console.error(formatBridgeLine('error', 'bridge', safeErrorMessage(error), {}, new Date(), {
    color: resolveBridgeColor(process.argv.slice(2), process.env, process.stderr),
  }));
  process.exitCode = 1;
});
