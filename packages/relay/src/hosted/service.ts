// `serve --hosted`: one relay for many computers. The data plane is the same
// application relay as self-hosting (grants, key directory, wrapped session
// keys, admission receipts, ciphertext media); every lookup is scoped to the
// computer that owns the credential.
import { createRelayCore, type RelayLog } from "../server.js";
import { HOSTED_DEFAULT_LIMITS, type AdmissionLimits } from "../admission.js";
import { HostedDirectory, DEFAULT_MEDIA_LIMITS, type HostedBackend, type HostedMediaLimits } from "./store.js";
import { hostedComputerRoutes } from "./computers.js";
import { createHostedLog } from "./log.js";

export type HostedServiceOptions = {
  publicUrl: string;
  backend: HostedBackend;
  webOrigins?: string[];
  staticDirectory?: string;
  clientIpHeader?: string;
  trustedProxies?: string[];
  limits?: Readonly<AdmissionLimits>;
  media?: Partial<HostedMediaLimits>;
  log?: RelayLog;
  idleTenantMs?: number;
};
export type RunningHostedService = Awaited<ReturnType<typeof createHostedRelayService>>;

export async function createHostedRelayService(options: HostedServiceOptions) {
  await options.backend.init();
  const limits = options.limits ?? HOSTED_DEFAULT_LIMITS;
  const directory = new HostedDirectory(options.backend, { ...DEFAULT_MEDIA_LIMITS, totalBytes: limits.mediaTotalBytesAllTenants, ...options.media });
  const log = options.log ?? createHostedLog();
  const core = await createRelayCore({
    publicUrl: options.publicUrl, webOrigins: options.webOrigins, staticDirectory: options.staticDirectory,
    clientIpHeader: options.clientIpHeader, trustedProxies: options.trustedProxies,
    directory, limits, log, extension: hostedComputerRoutes(options.backend), idleTenantMs: options.idleTenantMs,
  });
  // Periodic counters only.
  const counters = setInterval(() => { log("relay_counts", core.stats()); }, 5 * 60_000);
  counters.unref();
  return {
    listen: core.listen,
    stats: core.stats,
    tenant: core.tenant,
    async close() { clearInterval(counters); await core.close(); },
  };
}
