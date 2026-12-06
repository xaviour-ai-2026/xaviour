/**
 * OAuth transaction store — server-side half of the state/PKCE protection.
 * One record per authorization attempt: the PKCE verifier plus the session/
 * user it belongs to. Records are short-lived and STRICTLY single-use:
 * consume() removes atomically, so a replayed state finds nothing.
 * In-memory is correct for the single-process localhost phase; the interface
 * is the seam for a shared store later.
 */
import { randomBytes } from "node:crypto";

export interface OAuthTransaction {
  txnId: string;
  sessionId: string;
  userId: string;
  tenantId: string;
  codeVerifier: string;
  createdAt: number;
}

export const TXN_TTL_MS = 10 * 60 * 1000; // Google consent must finish within 10 min

export interface OAuthTransactionStore {
  create(t: Omit<OAuthTransaction, "txnId" | "createdAt">): OAuthTransaction;
  /** Atomically fetch-and-delete; null when unknown, already used, or expired. */
  consume(txnId: string): OAuthTransaction | null;
}

export class MemoryTxnStore implements OAuthTransactionStore {
  private txns = new Map<string, OAuthTransaction>();

  create(t: Omit<OAuthTransaction, "txnId" | "createdAt">): OAuthTransaction {
    // Opportunistic sweep keeps abandoned attempts from accumulating.
    const now = Date.now();
    for (const [id, txn] of this.txns) {
      if (now - txn.createdAt > TXN_TTL_MS) this.txns.delete(id);
    }
    const txn: OAuthTransaction = { ...t, txnId: randomBytes(16).toString("hex"), createdAt: now };
    this.txns.set(txn.txnId, txn);
    return txn;
  }

  consume(txnId: string): OAuthTransaction | null {
    const txn = this.txns.get(txnId);
    if (!txn) return null;
    this.txns.delete(txn.txnId); // single-use, even when expired
    if (Date.now() - txn.createdAt > TXN_TTL_MS) return null;
    return txn;
  }
}
