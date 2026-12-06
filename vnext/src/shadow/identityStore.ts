/**
 * vNext-local store of the user's explicitly confirmed addresses (Phase 3A attention boundary).
 * A confirmed address is one the user has said is theirs, beyond the connected mailbox's own address. The party
 * graph is rebuilt on every run and replay, so a confirmation has to live outside it to survive: it lives here, in
 * one git-ignored JSON file under vnext/.local/, and is seeded into the graph BEFORE any event is read.
 * Local only on purpose: no production table, no schema change, no other mailbox is connected by this. What a
 * confirmation does and does not do is unchanged: the address resolves to the user's own party, but a message is
 * the user's own words only when a connected mailbox's Sent mail vouches for it (src/trust.ts verifiedFromSelf).
 * Only an explicit confirmation writes here (the `shadow identity confirm` command): nothing is inferred and no
 * model output is accepted. Addresses are stored; nothing else about the user is.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface ConfirmedIdentity { address: string; confirmedBy: "user"; confirmedAt: string | null }
interface StoreFile { version: 1; accounts: Record<string, ConfirmedIdentity[]> }

/** A plain mailbox address only: no display form, wildcard or separator. Anything else could never match a sender. */
const ADDRESS_RE = /^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/;
const ACCOUNT_RE = /^[A-Za-z0-9-]{1,64}$/;
const norm = (a: string) => a.trim().toLowerCase();
export const DEFAULT_IDENTITY_FILE = fileURLToPath(new URL("../../.local/self-identities.json", import.meta.url));

export class IdentityStore {
  readonly file: string;
  constructor(file: string = DEFAULT_IDENTITY_FILE) { this.file = file; }

  /**
   * Reads the file. A missing file is an empty store; an unreadable one is an error, never "no identities": silently
   * dropping a confirmed address would change who the user is on the next replay.
   * The earlier format ({ "<account>": ["address", ...] }) is still read; its entries carry no confirmation time.
   */
  private read(): StoreFile {
    if (!existsSync(this.file)) return { version: 1, accounts: Object.create(null) as Record<string, ConfirmedIdentity[]> };
    const raw = JSON.parse(readFileSync(this.file, "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`identity store ${this.file} is not an object`);
    const version = (raw as { version?: unknown }).version;
    if (version !== undefined && version !== 1) throw new Error(`identity store ${this.file}: unknown version`);
    const accounts = (version === undefined ? raw : (raw as StoreFile).accounts) as unknown;
    if (!accounts || typeof accounts !== "object" || Array.isArray(accounts)) throw new Error(`identity store ${this.file}: no accounts object`);
    const out: StoreFile = { version: 1, accounts: Object.create(null) as Record<string, ConfirmedIdentity[]> };
    for (const [accountId, list] of Object.entries(accounts as Record<string, unknown>)) {
      if (!ACCOUNT_RE.test(accountId) || !Array.isArray(list)) throw new Error(`identity store ${this.file}: invalid entry for an account`);
      const seen = new Set<string>();
      out.accounts[accountId] = list.map((x): ConfirmedIdentity => {
        if (typeof x !== "string" && (!x || typeof x !== "object")) throw new Error(`identity store ${this.file}: invalid identity for ${accountId}`);
        const address = norm(typeof x === "string" ? x : String((x as ConfirmedIdentity).address ?? ""));
        if (!ADDRESS_RE.test(address)) throw new Error(`identity store ${this.file}: invalid address for ${accountId}`);
        // Only a user confirmation is ever stored. An entry claiming another origin is refused, not downgraded.
        if (typeof x !== "string" && (x as ConfirmedIdentity).confirmedBy !== "user") throw new Error(`identity store ${this.file}: entry not confirmed by the user`);
        return { address, confirmedBy: "user", confirmedAt: typeof x === "string" ? null : ((x as ConfirmedIdentity).confirmedAt ?? null) };
      }).filter((i) => !seen.has(i.address) && Boolean(seen.add(i.address)));
    }
    return out;
  }
  /** Whole-file replace through a temporary file, so an interrupted write never leaves half a store. */
  private write(data: StoreFile): void {
    mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(data, null, 1)}\n`, { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  list(accountId: string): ConfirmedIdentity[] { return ACCOUNT_RE.test(accountId) ? (this.read().accounts[accountId] ?? []) : []; }
  /** The addresses to seed into the party graph for this account, before any event is read. */
  addresses(accountId: string): string[] { return this.list(accountId).map((i) => i.address); }

  /** Record that the user confirmed this address as theirs. Idempotent. `accountEmail` is already the user: not stored. */
  confirm(accountId: string, address: string, opts: { accountEmail?: string; now?: string } = {}): "added" | "exists" | "refused" {
    const a = norm(address);
    if (!ACCOUNT_RE.test(accountId) || !ADDRESS_RE.test(a)) return "refused";
    if (opts.accountEmail && norm(opts.accountEmail) === a) return "exists";
    const data = this.read();
    const list = data.accounts[accountId] ?? [];
    if (list.some((i) => i.address === a)) return "exists";
    data.accounts[accountId] = [...list, { address: a, confirmedBy: "user", confirmedAt: opts.now ?? new Date().toISOString() }];
    this.write(data);
    return "added";
  }
  /** The user takes a confirmation back. Takes effect on the next run: the graph is rebuilt from this store. */
  revoke(accountId: string, address: string): "removed" | "absent" {
    const a = norm(address);
    if (!ACCOUNT_RE.test(accountId)) return "absent";
    const data = this.read();
    const list = data.accounts[accountId] ?? [];
    if (!list.some((i) => i.address === a)) return "absent";
    data.accounts[accountId] = list.filter((i) => i.address !== a);
    this.write(data);
    return "removed";
  }
}
