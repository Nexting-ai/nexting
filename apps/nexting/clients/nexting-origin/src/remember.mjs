/** Last verified addresses. Shared JSON, mode 0600, no tokens. */
import fs from "node:fs/promises";
import path from "node:path";
import { isNextingHost, rememberAddress, rememberedAddresses } from "./policy.mjs";

export function defaultAddressFile(env = process.env) {
  const home = env.HOME || env.USERPROFILE || "";
  return path.join(home, ".nexting", "origin-addresses.json");
}

function empty() {
  return { version: 1, hosts: {} };
}

export async function readAddressBook(file, io = fs) {
  try {
    const parsed = JSON.parse(await io.readFile(file, "utf8"));
    if (!parsed || parsed.version !== 1 || !parsed.hosts || typeof parsed.hosts !== "object") return empty();
    return { version: 1, hosts: parsed.hosts };
  } catch {
    return empty();
  }
}

function storedHost(host) {
  if (!isNextingHost(host)) return "";
  return String(host).trim().toLowerCase().replace(/\.+$/, "");
}

export async function rememberedFor(file, host, now, io = fs) {
  const name = storedHost(host);
  if (!name) return [];
  const book = await readAddressBook(file, io);
  return rememberedAddresses(book.hosts[name] ?? [], now).map((entry) => ({
    address: entry.address,
    verifiedAt: entry.verifiedAt,
  }));
}

export async function rememberVerified(file, host, address, now, io = fs) {
  const name = storedHost(host);
  if (!name || typeof address !== "string" || !address) return [];
  const book = await readAddressBook(file, io);
  const next = rememberAddress(book.hosts[name] ?? [], address, now).map((entry) => ({
    address: entry.address,
    verifiedAt: entry.verifiedAt,
  }));
  book.hosts[name] = next;
  await io.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await io.writeFile(tmp, `${JSON.stringify({ version: 1, hosts: book.hosts })}\n`, { mode: 0o600 });
  await io.chmod(tmp, 0o600);
  await io.rename(tmp, file);
  await io.chmod(file, 0o600);
  return next;
}
