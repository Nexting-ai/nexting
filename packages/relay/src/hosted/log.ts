// Hosted relay logs are counts and codes. Never a token, pairing code, key,
// wrapped key, snapshot, hello frame, attachment or full computer id: a
// `computer` field is cut to its first four characters before it is written.
import type { RelayLog } from "../server.js";

const SAFE = /^[a-z0-9_]{1,48}$/;
export function createHostedLog(write: (line: string) => void = line => console.log(line)): RelayLog {
  return (event, fields = {}) => {
    if (!SAFE.test(event)) return;
    const parts = [`nac_relay event=${event}`];
    for (const [name, value] of Object.entries(fields)) {
      if (!SAFE.test(name)) continue;
      if (typeof value === "number") { if (Number.isFinite(value)) parts.push(`${name}=${Math.trunc(value)}`); continue; }
      if (name === "computer") { parts.push(`computer=${value.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 4)}`); continue; }
      if (SAFE.test(value)) parts.push(`${name}=${value}`);
    }
    write(parts.join(" "));
  };
}
