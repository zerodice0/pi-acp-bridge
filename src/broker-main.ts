import { Broker } from './broker.ts';
import type { BrokerOptions } from './broker.ts';
import { checkNativeSupport } from './processes.ts';

async function main() {
  checkNativeSupport();
  const options = JSON.parse(Buffer.from(process.argv[2] ?? '', 'base64url').toString('utf8')) as BrokerOptions;
  const broker = new Broker(options);
  if (!await broker.start()) return;
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    process.once(signal, () => { void broker.stop(true).catch(() => { process.exitCode = 1; }); });
  }
}
void main().catch(error => {
  console.error(error instanceof Error ? error.message : 'Broker startup failed');
  process.exitCode = 1;
});
