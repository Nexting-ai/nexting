import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

/** macOS delivers routing changes without a timer or an Internet probe. This
 * observer owns only its scutil child, never the bridge or an Agent process.
 * Unsupported platforms/errors keep the transport's bounded retry fallback. */
export function watchNetworkRecovery(wake: () => void, options: {
  platform?: string;
  launch?: () => ChildProcessWithoutNullStreams;
} = {}): () => void {
  if ((options.platform ?? process.platform) !== 'darwin' || (!options.launch && (process.env.NODE_ENV === 'test' || process.env.NODE_TEST_CONTEXT))) return () => {};
  let child: ChildProcessWithoutNullStreams;
  try {
    child = options.launch ? options.launch() : spawn('/usr/sbin/scutil', [], { stdio: ['pipe', 'pipe', 'pipe'] });
  } catch { return () => {}; }
  let stopped = false;
  let partial = '';
  let lastWake = -Infinity;
  let pendingWake: ReturnType<typeof setTimeout> | undefined;
  const deliverWake = () => {
    pendingWake = undefined;
    if (stopped) return;
    lastWake = performance.now();
    wake();
  };
  child.on('error', () => {});
  child.stdin.on('error', () => {});
  child.stderr.resume();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    if (stopped) return;
    partial = (partial + chunk).slice(-4096);
    const lines = partial.split('\n');
    partial = lines.pop() ?? '';
    if (!lines.some(line => /State:\/Network\/Global\/(IPv4|IPv6|DNS)/.test(line))) return;
    const remaining = 1_000 - (performance.now() - lastWake);
    if (remaining <= 0) {
      if (pendingWake) clearTimeout(pendingWake);
      deliverWake();
    } else if (!pendingWake) {
      // Retain the final change in a burst: dropping it could leave a restored
      // route waiting for the much slower transport retry fallback.
      pendingWake = setTimeout(deliverWake, remaining);
      pendingWake.unref();
    }
  });
  child.stdin.write('n.add State:/Network/Global/IPv4\nn.add State:/Network/Global/IPv6\nn.add State:/Network/Global/DNS\nn.watch\n');
  return () => {
    if (stopped) return;
    stopped = true;
    if (pendingWake) clearTimeout(pendingWake);
    pendingWake = undefined;
    child.stdin.end();
    child.kill('SIGTERM');
  };
}
