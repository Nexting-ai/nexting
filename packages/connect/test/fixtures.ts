// Test doubles: the real schema on node:sqlite, and an in-memory Cloudflare.
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { URL } from "node:url";
import type { CloudflareApi, DnsRecord, Ingress, Tunnel } from "../src/cloudflare.ts";
import { CloudflareError } from "../src/cloudflare.ts";
import type { Db } from "../src/service.ts";

export function memoryDb(): Db {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../migrations/0001_initial.sql", import.meta.url), "utf8"));
  return {
    first: async (sql, ...params) => (db.prepare(sql).get(...(params as never[])) as never) ?? null,
    run: async (sql, ...params) => ({ changes: Number(db.prepare(sql).run(...(params as never[])).changes) }),
  };
}

export class FakeCloudflare implements CloudflareApi {
  tunnels = new Map<string, Tunnel & { ingress: Ingress[] | null; connections: number }>();
  dns = new Map<string, DnsRecord>();
  calls: string[] = [];
  failNext?: string;
  private seq = 0;
  private gate(op: string) { this.calls.push(op); if (this.failNext === op) { this.failNext = undefined; throw new CloudflareError(500, op, []); } }
  async findTunnel(name: string) { this.gate("findTunnel"); return [...this.tunnels.values()].find(t => t.name === name && !t.deleted) ?? null; }
  async getTunnel(id: string) { this.gate("getTunnel"); return this.tunnels.get(id) ?? null; }
  async createTunnel(name: string) { this.gate("createTunnel"); const t = { id: `t${++this.seq}`, name, deleted: false, ingress: null, connections: 0 }; this.tunnels.set(t.id, t); return t; }
  async getIngress(id: string) { this.gate("getIngress"); return this.tunnels.get(id)?.ingress ?? null; }
  async putIngress(id: string, ingress: Ingress[]) { this.gate("putIngress"); this.tunnels.get(id)!.ingress = ingress; }
  async tunnelToken(id: string) { this.gate("tunnelToken"); return `token-for-${id}-${"x".repeat(32)}`; }
  async deleteTunnel(id: string) { this.gate("deleteTunnel"); const t = this.tunnels.get(id); if (t) t.deleted = true; }
  async findDns(name: string) { this.gate("findDns"); return [...this.dns.values()].filter(r => r.name === name); }
  async createCname(name: string, content: string) { this.gate("createCname"); const r = { id: `d${++this.seq}`, name, type: "CNAME", content, proxied: true }; this.dns.set(r.id, r); return r; }
  async updateCname(id: string, name: string, content: string) { this.gate("updateCname"); const r = { id, name, type: "CNAME", content, proxied: true }; this.dns.set(id, r); return r; }
  async deleteDns(id: string) { this.gate("deleteDns"); this.dns.delete(id); }
}

