/** Shared rules for the hosts of the service, see product.mjs. No I/O. */
import { NEXTING_HOSTS } from "./product.mjs";

export { NEXTING_HOSTS };
export const ORIGIN_BUDGET_MS = 8000;
export const REMEMBERED_LIMIT = 4;
export const REMEMBERED_TTL_MS = 14 * 24 * 60 * 60 * 1000;
export const COALESCE_MS = 10 * 60 * 1000;

/** SPKI SHA-256 (hex of the DER SubjectPublicKeyInfo) of every CA key that
 * Cloudflare may chain the service hosts to. The zone CA is Google Trust
 * Services, the backup universal certificate is Let's Encrypt, and SSL.com is
 * Cloudflare's third CA. Roots plus issuing / cross-signed intermediates, so a
 * chain that anchors at a cross-signer (GlobalSign ECC R4, AAA Certificate
 * Services, ISRG X1) still carries a pinned key. Never the leaf.
 * A service behind another CA needs its own list. Add the new key before the
 * CA changes, remove the old one after it. The iOS, Mac and Android apps carry
 * the same list. */
export const PINS = [
  // Google Trust Services (zone CA)
  { id: "GTS Root R1", spki: "871a9194f4eed5b312ff40c84c1d524aed2f778bbff25f138cf81f680a7adc67" },
  { id: "GTS Root R2", spki: "55f77de41c03792428f8d518c55104225be43a5598d926a528ad653e1ccec7bf" },
  { id: "GTS Root R3", spki: "4179edd981ef747477b49626408af43daa2ca7ab7f9e082c1060f84096774348" },
  { id: "GTS Root R4", spki: "9847e5653e5e9e847516e5cb818606aa7544a19be67fd7366d506988e8d84347" },
  { id: "GlobalSign ECC Root CA - R4", spki: "08b3a6335fce5ef48f8f0e543986c07fd18a3b1226129f61864bbd5bdd1f1cc9" },
  { id: "GTS WE1", spki: "908769e8d34477cc2cba0632c88605b22d7294c0840f78596d247c645b1afc0e" },
  { id: "GTS WE2", spki: "be1efc292835472e0d6aa183575d30fdc4dbf551f7050519a0258d6bddd6fc46" },
  { id: "GTS WE3", spki: "75a04802729d4485f76ea33ce48e967bbc01521d033f270d14132f6245c65f64" },
  { id: "GTS WE4", spki: "3b94d00c1ff06b84a446306b40bd80abd086df5ec7f4c0c38294d572ba490dae" },
  { id: "GTS WR1", spki: "c83bbda20db9e4d3791847fe0706bdad3aea150d04c9d674af514287d4dd016e" },
  { id: "GTS WR2", spki: "60fb4769fb4bc3aff4be773606734a185e78c62080dbc58571c723900e32a423" },
  { id: "GTS WR3", spki: "39d4a59900fd356261e046dc387071921ca03f0352c00f50f757a8ba77db7281" },
  { id: "GTS WR4", spki: "8597b539eaea2753e7aba1783748158e3a47aa6d37ecd75fe1a2cb5696597401" },
  { id: "GTS WR5", spki: "fd1a3078cc97f23f3f7c069a780230ce15978a0643ae1fc9d81049687ae35fdd" },
  // Let's Encrypt (backup universal certificate)
  { id: "ISRG Root X1", spki: "0b9fa5a59eed715c26c1020c711b4f6ec42d58b0015e14337a39dad301c5afc3" },
  { id: "ISRG Root X2", spki: "762195c225586ee6c0237456e2107dc54f1efc21f61a792ebd515913cce68332" },
  { id: "ISRG Root YE", spki: "b0292ae545978e0fbb98abbd94c861605e5b18bb32ed523f50d5b7b5c71d47bc" },
  { id: "ISRG Root YR", spki: "7e4e8838a8add6295de7ae3b047d3aba3488ab95db0a0aa56d897a00d8618bcf" },
  { id: "LE E5", spki: "3586d4ecf070578cbd27aedce20b964e48bc149faeb9dad72f46b857869172b8" },
  { id: "LE E6", spki: "d016e1fe311948aca64f2de44ce86c9a51ca041df6103bb52a88eb3f761f57d7" },
  { id: "LE E7", spki: "cbbc559b44d524d6a132bdac672744da3407f12aae5d5f722c5f6c7913871c75" },
  { id: "LE E8", spki: "885bf0572252c6741dc9a52f5044487fef2a93b811cdedfad7624cc283b7cdd5" },
  { id: "LE E9", spki: "f1440a9b76e1e41e53a4cb461329bf6337b419726be513e42e19f1c691c5d4b2" },
  { id: "LE R10", spki: "2bbad93ab5c79279ec121507f272cbe0c6647a3aae52e22f388afab426b4adba" },
  { id: "LE R11", spki: "6ddac18698f7f1f7e1c69b9bce420d974ac6f94ca8b2c761701623f99c767dc7" },
  { id: "LE R12", spki: "919c0df7a787b597ed056ace654b1de9c0387acf349f73734a4fd7b58cf612a4" },
  { id: "LE R13", spki: "025490860b498ab73c6a12f27a49ad5fe230fafe3ac8f6112c9b7d0aad46941d" },
  { id: "LE R14", spki: "f1647a5ee3efac54c892e930584fe47979b7acd1c76c1271bca1c5076d869888" },
  { id: "LE YE1", spki: "6ebcefb4210b088654a38b03fea3d7d1c711b4fb1ddc363a45f9b1a4e53da01e" },
  { id: "LE YE2", spki: "b3fb5d00e994cddf2cc9a4eea9f806bc5727e83cc0e4299bf956f2d524fe5376" },
  { id: "LE YE3", spki: "a698a20824be04e47a1a33c4fa488731be92011f23a31e900e2ca26c9c2acfce" },
  { id: "LE YR1", spki: "2e8307068b6db620e4a39d068b5dee5d6ef5788cbb2c0b6d23ead84fcc17178c" },
  { id: "LE YR2", spki: "9d637b3d27a9e570d07607b9ccadb80a70915c7af72afce12841b1b1da825fd1" },
  { id: "LE YR3", spki: "51aaa87d984b559ac69e929f888a022d832e089ff4dba0a412b5101bca4bc799" },
  // SSL.com (Cloudflare TLS Issuing CA <- Transit R2 <- 2022 root, or AAA cross)
  { id: "SSL.com TLS ECC Root CA 2022", spki: "1bf00d5c8f13c094dd17e00504cf0888850f12fd067fa1f92c0fdbf60b86e321" },
  { id: "SSL.com TLS RSA Root CA 2022", spki: "2bcf553a66f570900ddd32ba6dfe1ecc06c9182d662dc1b60e1f7b767c2bdd54" },
  { id: "SSL.com Root Certification Authority ECC", spki: "a320f4d534d7be97c1ae8dd0499735bc895c323add2d388bfccf662c23d7f99a" },
  { id: "SSL.com Root Certification Authority RSA", spki: "d1c45377ebdcd618cd1651dc2e02c21d751e5aa9fcd1b3431ff6ecf6a31348fa" },
  { id: "SSL.com TLS Transit ECC CA R2", spki: "397ca3f6781ba8ef5c8cb78effeb7d1a097610fe094e75561eae0b13084533dc" },
  { id: "SSL.com TLS Transit RSA CA R2", spki: "be7d1ed431296039ce59e3521f4224bafad2f2220013bc79681ec4a250d4c52d" },
];

const SERVER_ENROLLMENT_CODES = new Set([
  "remote_enrollment_expired",
  "remote_host_enrollment_rejected",
  "remote_host_enrollment_unauthorized",
]);

const PATHS = new Set(["system", "remembered", "doh"]);
const RESULTS = new Set(["rejected", "verified", "exhausted"]);
const REJECTIONS = new Set(["self_signed", "name_mismatch", "untrusted_chain", "pin_mismatch", "timeout"]);

export function isNextingHost(host) {
  const name = String(host ?? "").trim().toLowerCase().replace(/\.+$/, "");
  return NEXTING_HOSTS.includes(name);
}

const PIN_SET = new Set(PINS.map((pin) => pin.spki));

export function pinMatches(spkiHexList) {
  return (spkiHexList ?? []).some((item) => PIN_SET.has(String(item).toLowerCase()));
}

/** True only when a completed server response said the enrollment is over.
 * Address errors, timeouts, and cert mismatches are not those codes. */
export function enrollmentMayFail(code) {
  return SERVER_ENROLLMENT_CODES.has(code);
}

export function rememberedAddresses(entries, now) {
  return (entries ?? [])
    .filter((entry) => entry && typeof entry.address === "string" && Number.isFinite(entry.verifiedAt))
    .filter((entry) => now - entry.verifiedAt <= REMEMBERED_TTL_MS)
    .sort((left, right) => right.verifiedAt - left.verifiedAt)
    .filter((entry, index, all) => all.findIndex((item) => item.address === entry.address) === index)
    .slice(0, REMEMBERED_LIMIT);
}

export function rememberAddress(entries, address, now) {
  return rememberedAddresses(
    [{ address, verifiedAt: now }, ...(entries ?? []).filter((entry) => entry?.address !== address)],
    now,
  );
}

function clipOrg(value) {
  if (typeof value !== "string") return undefined;
  const text = value.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 64);
  return text || undefined;
}

function spkiPrefix(value) {
  const hex = String(value ?? "").toLowerCase();
  return /^[0-9a-f]{8,64}$/.test(hex) ? hex.slice(0, 8) : undefined;
}

/** Allow-listed telemetry. Tokens, mail, and unknown fields are dropped. */
export function originEvent(input) {
  const hostname = isNextingHost(input?.hostname) ? String(input.hostname).trim().toLowerCase().replace(/\.+$/, "") : "";
  const path = PATHS.has(input?.path) ? input.path : "";
  const result = RESULTS.has(input?.result) ? input.result : "";
  const deviceId = typeof input?.deviceId === "string" ? input.deviceId.trim().slice(0, 128) : "";
  const elapsedMs = Number(input?.elapsedMs);
  const occurredAt = Number(input?.occurredAt);
  if (!hostname || !path || !result || !deviceId || !Number.isInteger(elapsedMs) || elapsedMs < 0 || !Number.isFinite(occurredAt)) {
    return undefined;
  }
  const event = {
    hostname,
    path,
    result,
    elapsedMs,
    deviceId,
    occurredAt,
  };
  if (REJECTIONS.has(input?.rejection)) event.rejection = input.rejection;
  const leafOrg = clipOrg(input?.leafOrg);
  if (leafOrg) event.leafOrg = leafOrg;
  const prefix = spkiPrefix(input?.spkiPrefix ?? input?.spki);
  if (prefix) event.spkiPrefix = prefix;
  if (result === "verified" && PATHS.has(input?.winningPath ?? input?.path)) {
    event.winningPath = input.winningPath ?? input.path;
  }
  return event;
}

/** Same hostname and result inside ten minutes collapse. A result change is kept. */
export function coalesceEvents(pending, event, now) {
  if (!event) return pending ?? [];
  const list = [...(pending ?? [])];
  const index = list.findIndex((item) => (
    item.hostname === event.hostname
    && item.result === event.result
    && now - item.occurredAt < COALESCE_MS
    && now - item.occurredAt >= 0
  ));
  if (index >= 0) list[index] = event;
  else list.push(event);
  return list;
}
