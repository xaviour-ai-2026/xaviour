/**
 * Postgres access to vNext durable state (proposed schema apps/web/db/migrations/0017_vnext_state.sql). One instance
 * per user, over a connection the caller has already put inside that user's tenant transaction (apps/web
 * withTenantTransaction sets app.tenant_id and app.user_id). Row security on BOTH ids is the boundary; every statement
 * also names tenant and user, so a missing context returns nothing rather than someone else's rows.
 * No DELETE anywhere: rows leave only through the schema's retention and purge functions. No body, prompt or model
 * output is ever written: readings carry closed items, evidence carries closed claims.
 */
import { EventLog } from "../eventLog.ts";
import type { Queryable } from "../shadow/store.ts";
import type { IncomingEvent, Session } from "../types.ts";
import type { SentLookupRow } from "../sentLookup.ts";
import type { DurableAction, DurableEvidence, DurableEvent, DurableLive, DurableReading, DurableSend, DurableSource, UserState } from "./durable.ts";

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
/** The schema's limits, applied the same way every time so a large mailing-list message is stored, never refused. */
const cut = (v: string, n: number) => (v.length > n ? v.slice(0, n) : v);
const UNFINISHED = "('authorized', 'draft_created', 'sending', 'unknown')";

export class PgStateStore {
  private readonly c: Queryable;
  private readonly t: string;
  private readonly u: string;
  private readonly session: Session;
  constructor(client: Queryable, session: Session) { this.c = client; this.session = session; this.t = session.tenantId; this.u = session.userId; }

  /** Everything stored for this user, in the order the rebuild needs. */
  async loadUserState(): Promise<UserState> {
    const p = [this.t, this.u];
    const accounts = (await this.c.query(
      `SELECT e.google_account_id AS id, g.email FROM vnext_enrollment e JOIN google_accounts g ON g.tenant_id = e.tenant_id AND g.id = e.google_account_id
        WHERE e.tenant_id = $1 AND e.user_id = $2 AND e.unenrolled_at IS NULL AND g.user_id = $2 AND g.revoked_at IS NULL ORDER BY e.enrolled_at, e.google_account_id`, p)).rows
      .map((r) => ({ accountId: String(r.id), email: String(r.email).toLowerCase() }));
    const selfIdentities = (await this.c.query("SELECT address FROM vnext_self_identities WHERE tenant_id = $1 AND user_id = $2 AND source = 'user_confirmed' AND revoked_at IS NULL ORDER BY address", p)).rows.map((r) => String(r.address));
    const sources = await this.loadSources();
    // Only the user's enrolled, connected accounts: an unenrolled or revoked account's events are not the user's canvas.
    const events: DurableEvent[] = (await this.c.query("SELECT * FROM vnext_event_log WHERE tenant_id = $1 AND user_id = $2 AND google_account_id = ANY($3::uuid[]) ORDER BY seq", [...p, accounts.map((a) => a.accountId)])).rows.map((r) => ({
      id: String(r.id), seq: Number(r.seq), accountId: String(r.google_account_id), category: r.category, deletedAt: iso(r.deleted_at),
      event: {
        tenantId: this.t, userId: this.u, source: r.source, type: r.type,
        providerRef: { connector: r.source, accountId: String(r.google_account_id), objectId: r.object_id, containerId: r.container_id, revision: r.revision },
        occurredAt: r.occurred_at.toISOString(),
        meta: { author: r.author, participants: r.participants, title: r.title, ...(r.reply_to ? { replyTo: r.reply_to } : {}), tokens: r.tokens, links: [], attachmentNames: r.attachment_names, ...(r.starts_at ? { startsAt: r.starts_at.toISOString() } : {}) },
      },
    }));
    const readings: DurableReading[] = (await this.c.query("SELECT event_id, revision, outcome, verdict, reader, items FROM vnext_readings WHERE tenant_id = $1 AND user_id = $2", p)).rows
      .map((r) => ({ eventId: String(r.event_id), revision: r.revision, outcome: r.outcome, verdict: r.verdict ?? null, reader: r.reader, items: r.items }));
    const evidence: DurableEvidence[] = (await this.c.query("SELECT event_id, data FROM vnext_evidence WHERE tenant_id = $1 AND user_id = $2", p)).rows
      .map((r) => ({ ...r.data, eventId: String(r.event_id) }));
    // Brief readings for the island (migration 0024): newest per event. Looked up first, never caught, inside the transaction.
    const briefTable = (await this.c.query("SELECT to_regclass('public.vnext_brief_readings') IS NOT NULL AS present")).rows[0]?.present;
    const briefReadings = briefTable ? (await this.c.query("SELECT DISTINCT ON (event_id) event_id, tier, kind_of_thing, stakes, timely_kind, timely_moment, action, deadline, consequence, settles_earlier, confidence FROM vnext_brief_readings WHERE tenant_id = $1 AND user_id = $2 ORDER BY event_id, read_at DESC", p)).rows
      .map((r: { event_id: string; tier: string; kind_of_thing: string; stakes: string; timely_kind: string; timely_moment: string | null; action: string; deadline: Date | string | null; consequence: string; settles_earlier: string; confidence?: string | null }) => ({ eventId: String(r.event_id), ...(r.confidence ? { confidence: String(r.confidence) } : {}), tier: r.tier, kindOfThing: r.kind_of_thing, stakes: r.stakes, timelyKind: r.timely_kind, timelyMoment: r.timely_moment, action: r.action, deadline: r.deadline ? (r.deadline instanceof Date ? r.deadline.toISOString().slice(0, 10) : String(r.deadline).slice(0, 10)) : null, consequence: r.consequence, settles: r.settles_earlier })) : [];
    const memoryRules = briefTable ? await this.loadMemoryRules() : [];
    const vip = briefTable ? await this.loadVip() : [];
    const actions: DurableAction[] = (await this.c.query("SELECT * FROM vnext_user_actions WHERE tenant_id = $1 AND user_id = $2 ORDER BY based_on_seq, seq", p)).rows.map((r) => ({
      id: String(r.id), seq: Number(r.seq), situationKey: String(r.situation_key), basedOnSeq: Number(r.based_on_seq), kind: r.kind, action: r.action, params: r.params, cardVersion: Number(r.card_version),
      ...(r.created_at instanceof Date ? { at: r.created_at.toISOString() } : {}),
    }));
    const live: DurableLive[] = (await this.c.query("SELECT situation_key, kind, expires_key, resolved_at FROM vnext_live_resolutions WHERE tenant_id = $1 AND user_id = $2", p)).rows
      .map((r) => ({ situationKey: String(r.situation_key), kind: r.kind, expiresAt: r.expires_key === "-" ? null : r.expires_key, resolvedAt: r.resolved_at.toISOString() }));
    const sends = await this.loadSends();
    const sentLookups = await this.loadSentLookups();
    return { session: this.session, accounts, selfIdentities, events, readings, evidence, actions, live, sources, sends, ...(sentLookups ? { sentLookups } : {}), ...(briefReadings.length ? { briefReadings } : {}), ...(memoryRules.length ? { memoryRules } : {}), ...(vip.length ? { vip } : {}) };
  }

  /**
   * Whether migration 0022 (vnext_sent_lookups) is applied. Asked once per store, without touching the table, so a
   * database without it keeps working exactly as before (no lookup, no "unknown"). A failed statement would abort the
   * caller's transaction; to_regclass never fails.
   */
  private sentTable: boolean | undefined;
  private async hasSentLookups(): Promise<boolean> {
    this.sentTable ??= Boolean((await this.c.query("SELECT to_regclass('public.vnext_sent_lookups') IS NOT NULL AS ok")).rows[0]?.ok);
    return this.sentTable;
  }
  /** The cached Sent lookups (src/sentLookup.ts), or undefined when the table is not there. */
  async loadSentLookups(): Promise<SentLookupRow[] | undefined> {
    if (!(await this.hasSentLookups())) return undefined;
    return (await this.c.query("SELECT address, wrote, checked_at FROM vnext_sent_lookups WHERE tenant_id = $1 AND user_id = $2", [this.t, this.u])).rows
      .map((r) => ({ address: String(r.address), wrote: r.wrote === true, checkedAt: r.checked_at.toISOString() }));
  }
  /** One answer per address, replaced by a newer check. Addresses outside the schema's shape are skipped, never stored. */
  async saveSentLookups(rows: SentLookupRow[]): Promise<void> {
    if (!(await this.hasSentLookups())) return;
    for (const r of rows) {
      const address = r.address.trim().toLowerCase();
      if (!/^[^\s@]{1,64}@[^\s@]{1,255}$/.test(address)) continue;
      await this.c.query(
        `INSERT INTO vnext_sent_lookups (tenant_id, user_id, address, wrote, checked_at) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (tenant_id, user_id, address) DO UPDATE SET wrote = EXCLUDED.wrote, checked_at = EXCLUDED.checked_at`,
        [this.t, this.u, address, r.wrote, new Date(r.checkedAt)]);
    }
  }

  /** The user's send records only (what reconciliation reads), not the whole state. */
  async loadSends(): Promise<DurableSend[]> {
    return (await this.c.query("SELECT * FROM vnext_send_decisions WHERE tenant_id = $1 AND user_id = $2", [this.t, this.u])).rows.map((r) => ({
      id: String(r.id), accountId: String(r.google_account_id), situationKey: String(r.situation_key), anchorEventId: String(r.anchor_event_id), contentHash: r.content_hash,
      status: r.status, draftProposalId: r.draft_proposal_id, sendProposalId: r.send_proposal_id, sentMessageId: r.sent_message_id, claimUntil: iso(r.claim_until),
    }));
  }

  /**
   * Settle a stuck send from the engine's records: executed, or failed as RECONCILED_NOT_SENT. Only a record that is
   * still unresolved and that no process holds: a send someone is driving is never overwritten. True when written.
   */
  async reconcileSend(id: string, change: { status: "executed"; sentMessageId?: string } | { status: "failed"; reason: "RECONCILED_NOT_SENT" }): Promise<boolean> {
    const r = await this.c.query(
      `UPDATE vnext_send_decisions SET status = $4, sent_message_id = coalesce(sent_message_id, $5), reason = coalesce($6, reason), updated_at = now()
        WHERE tenant_id = $1 AND user_id = $2 AND id = $3 AND status IN ('sending', 'unknown') AND (claim_until IS NULL OR claim_until < now())`,
      [this.t, this.u, id, change.status, "sentMessageId" in change ? change.sentMessageId ?? null : null, "reason" in change ? change.reason : null]);
    return r.rowCount === 1;
  }

  /** The user's source cursors (freshness, failure, reconnect), as loadUserState reads them. */
  async loadSources(): Promise<DurableSource[]> {
    return (await this.c.query("SELECT * FROM vnext_sources WHERE tenant_id = $1 AND user_id = $2", [this.t, this.u])).rows.map((r) => ({
      accountId: String(r.google_account_id), source: r.source,
      cursor: { historyId: r.history_id, backfillPageToken: r.page_token, backfillComplete: r.backfill_complete, verifiedAt: iso(r.verified_at), verifiedUntil: iso(r.verified_until), lastError: r.last_error, reauthRequired: r.reauth_required },
    }));
  }

  /**
   * Changes whenever anything the rebuild reads changes (another task's pull or decision included). td78: a source counts
   * by its cursor, failure and reconnect state, NOT by freshness timestamps or lease bookkeeping, so the 15-minute
   * background check (claim, renew, release) does not throw away a warm Dock; the cached system re-reads freshness on
   * every load instead (apps/web server/vnext/data.ts).
   */
  async fingerprint(): Promise<string> {
    const r = await this.c.query(
      `SELECT (SELECT count(*) || ':' || coalesce(max(seq), 0) || ':' || coalesce(sum(seq), 0) FROM vnext_event_log WHERE tenant_id = $1 AND user_id = $2) AS events,
              (SELECT count(*) FILTER (WHERE deleted_at IS NOT NULL) FROM vnext_event_log WHERE tenant_id = $1 AND user_id = $2) AS deleted,
              (SELECT coalesce(max(seq), 0) FROM vnext_user_actions WHERE tenant_id = $1 AND user_id = $2) AS actions,
              (SELECT count(*) || ':' || coalesce(sum(hashtext(items::text || coalesce(verdict, '') || outcome || revision)), 0) FROM vnext_readings WHERE tenant_id = $1 AND user_id = $2) AS readings,
              (SELECT count(*) || ':' || coalesce(sum(hashtext(data::text)), 0) FROM vnext_evidence WHERE tenant_id = $1 AND user_id = $2) AS evidence,
              (SELECT string_agg(google_account_id::text || ':' || coalesce(history_id, '') || ':' || coalesce(page_token, '') || ':' || backfill_complete || ':' || coalesce(last_error, '') || ':' || reauth_required, ',' ORDER BY google_account_id) FROM vnext_sources WHERE tenant_id = $1 AND user_id = $2) AS sources,
              (SELECT max(updated_at) FROM vnext_send_decisions WHERE tenant_id = $1 AND user_id = $2) AS sends,
              (SELECT count(*) FROM vnext_live_resolutions WHERE tenant_id = $1 AND user_id = $2) AS live,
              (SELECT count(*) || ':' || coalesce(sum(hashtext(address)), 0) FROM vnext_self_identities WHERE tenant_id = $1 AND user_id = $2 AND revoked_at IS NULL) AS identities,
              (SELECT string_agg(e.google_account_id::text || ':' || (e.unenrolled_at IS NULL) || ':' || (g.revoked_at IS NULL), ',' ORDER BY e.google_account_id)
                 FROM vnext_enrollment e JOIN google_accounts g ON g.tenant_id = e.tenant_id AND g.id = e.google_account_id WHERE e.tenant_id = $1 AND e.user_id = $2) AS accounts,
              (SELECT string_agg(id::text || ':' || status, ',' ORDER BY id) FROM vnext_send_decisions WHERE tenant_id = $1 AND user_id = $2) AS send_states`, [this.t, this.u]);
    // A new Sent lookup answer changes how a card reads (first contact or established): other tasks rebuild.
    const lookups = (await this.hasSentLookups())
      ? (await this.c.query("SELECT count(*) || ':' || coalesce(sum(hashtext(address || wrote::text || checked_at::text)), 0) AS v FROM vnext_sent_lookups WHERE tenant_id = $1 AND user_id = $2", [this.t, this.u])).rows[0]?.v
      : null;
    return JSON.stringify(lookups === null ? r.rows[0] : { ...r.rows[0], sent_lookups: lookups });
  }

  /** New events (a pull). Idempotent per account and dedupe key; returns the stored id and sequence of each. */
  async appendEvent(e: Omit<DurableEvent, "id" | "seq" | "deletedAt"> & { id?: string }): Promise<{ id: string; seq: number } | null> {
    const ev: IncomingEvent = e.event, m = ev.meta, r = ev.providerRef;
    const res = await this.c.query(
      `INSERT INTO vnext_event_log (id, tenant_id, user_id, google_account_id, source, type, dedupe_key, object_id, container_id, revision, occurred_at, observed_at,
         author, participants, title, reply_to, tokens, attachment_names, starts_at, category)
       VALUES (coalesce($1::uuid, gen_random_uuid()), $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, now(), $12, $13, $14, $15, $16, $17, $18, $19)
       ON CONFLICT (tenant_id, google_account_id, dedupe_key) DO NOTHING RETURNING id, seq`,
      [e.id ?? null, this.t, this.u, e.accountId, ev.source, ev.type, EventLog.dedupeKey({ ...ev, providerRef: { ...r, accountId: e.accountId } }), cut(r.objectId, 200), cut(r.containerId, 200), cut(r.revision, 100),
        new Date(ev.occurredAt), cut(m.author, 320), m.participants.slice(0, 100).map((x) => cut(x, 320)), cut(m.title, 1000), m.replyTo ? cut(m.replyTo, 320) : null,
        m.tokens.slice(0, 50), m.attachmentNames.slice(0, 50).map((x) => cut(x, 255)), m.startsAt ? new Date(m.startsAt) : null, e.category]);
    const row = res.rows[0];
    return row ? { id: String(row.id), seq: Number(row.seq) } : null;
  }

  /** A reading replaces the event's previous one whole (a reading is one unit, refused or stored whole). */
  async saveReading(x: DurableReading): Promise<void> {
    await this.c.query(
      `INSERT INTO vnext_readings (tenant_id, user_id, event_id, revision, outcome, verdict, reader, items) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (tenant_id, event_id) DO UPDATE SET revision = EXCLUDED.revision, outcome = EXCLUDED.outcome, verdict = EXCLUDED.verdict, reader = EXCLUDED.reader, items = EXCLUDED.items, read_at = now()`,
      [this.t, this.u, x.eventId, x.revision, x.outcome, x.verdict, x.reader, JSON.stringify(x.items)]);
  }

  /** A claim replaces the same event's claim on the same predicate (a newer read of the body). */
  async saveEvidence(c: DurableEvidence): Promise<void> {
    await this.c.query(
      `INSERT INTO vnext_evidence (tenant_id, user_id, event_id, predicate, value, claim_status, data) VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (tenant_id, event_id, predicate) DO UPDATE SET value = EXCLUDED.value, claim_status = EXCLUDED.claim_status, data = EXCLUDED.data`,
      [this.t, this.u, c.eventId, c.predicate, c.value, c.claimStatus, JSON.stringify(c)]);
  }

  async saveSource(s: DurableSource): Promise<void> {
    const k = s.cursor;
    await this.c.query(
      `INSERT INTO vnext_sources (tenant_id, user_id, google_account_id, source, history_id, page_token, backfill_complete, verified_at, verified_until, last_error, reauth_required, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, now())
       ON CONFLICT (tenant_id, google_account_id, source) DO UPDATE SET history_id = EXCLUDED.history_id, page_token = EXCLUDED.page_token, backfill_complete = EXCLUDED.backfill_complete,
         verified_at = EXCLUDED.verified_at, verified_until = EXCLUDED.verified_until, last_error = EXCLUDED.last_error, reauth_required = EXCLUDED.reauth_required, updated_at = now()`,
      [this.t, this.u, s.accountId, s.source, k.historyId, k.backfillPageToken, k.backfillComplete, k.verifiedAt ? new Date(k.verifiedAt) : null, k.verifiedUntil ? new Date(k.verifiedUntil) : null, k.lastError, k.reauthRequired]);
  }

  /** "That address is mine too": a confirmed self identity. */
  async confirmIdentity(address: string): Promise<void> {
    await this.c.query("INSERT INTO vnext_self_identities (tenant_id, user_id, address, source) VALUES ($1, $2, $3, 'user_confirmed') ON CONFLICT (tenant_id, user_id, address) DO UPDATE SET revoked_at = NULL",
      [this.t, this.u, address.trim().toLowerCase()]);
  }

  /** A decision or correction the API applied. Append-only; returns its id and sequence. */
  async appendAction(a: Omit<DurableAction, "id" | "seq">): Promise<{ id: string; seq: number }> {
    const r = await this.c.query(
      "INSERT INTO vnext_user_actions (tenant_id, user_id, situation_key, based_on_seq, kind, action, params, card_version) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id, seq",
      [this.t, this.u, a.situationKey, a.basedOnSeq, a.kind, a.action, JSON.stringify(a.params), a.cardVersion]);
    return { id: String(r.rows[0].id), seq: Number(r.rows[0].seq) };
  }

  /** "Understood" on a Live Now item: the first resolution is kept. */
  async recordLiveResolution(l: DurableLive): Promise<void> {
    await this.c.query("INSERT INTO vnext_live_resolutions (tenant_id, user_id, situation_key, kind, expires_key, resolved_at) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING",
      [this.t, this.u, l.situationKey, l.kind, l.expiresAt ?? "-", new Date(l.resolvedAt)]);
  }

  /**
   * The write-ahead send record, before the action engine is called. A second approval of the same text to the same
   * message resumes the UNFINISHED record; a finished one (executed or failed) never stands in for a new send.
   */
  async beginSend(s: Omit<DurableSend, "id" | "status" | "draftProposalId" | "sendProposalId" | "sentMessageId"> & { contextVersion: number }): Promise<DurableSend> {
    // Twice at most: another process may finish the unfinished record between the insert and the read.
    for (let attempt = 0; attempt < 2; attempt++) {
      const row = await this.beginSendOnce(s);
      if (row) return row;
    }
    throw new Error("vnext beginSend: the send record changed under us twice");
  }

  private async beginSendOnce(s: Omit<DurableSend, "id" | "status" | "draftProposalId" | "sendProposalId" | "sentMessageId"> & { contextVersion: number }): Promise<DurableSend | null> {
    await this.c.query(
      `INSERT INTO vnext_send_decisions (tenant_id, user_id, google_account_id, situation_key, anchor_event_id, content_hash, context_version, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'authorized')
       ON CONFLICT (tenant_id, user_id, anchor_event_id, content_hash) WHERE status IN ${UNFINISHED} DO NOTHING`,
      [this.t, this.u, s.accountId, s.situationKey, s.anchorEventId, s.contentHash, s.contextVersion]);
    const r = (await this.c.query(`SELECT * FROM vnext_send_decisions WHERE tenant_id = $1 AND user_id = $2 AND anchor_event_id = $3 AND content_hash = $4 AND status IN ${UNFINISHED}`,
      [this.t, this.u, s.anchorEventId, s.contentHash])).rows[0];
    if (!r) return null;
    return { id: String(r.id), accountId: String(r.google_account_id), situationKey: String(r.situation_key), anchorEventId: String(r.anchor_event_id), contentHash: r.content_hash, status: r.status, draftProposalId: r.draft_proposal_id, sendProposalId: r.send_proposal_id, sentMessageId: r.sent_message_id };
  }

  /** Only one process drives a send at a time (rolling deploys, web and phone at once). True when this one holds it. */
  async claimSend(id: string, owner: string, seconds = 120): Promise<boolean> {
    const r = await this.c.query(
      `UPDATE vnext_send_decisions SET claim_owner = $4, claim_until = clock_timestamp() + make_interval(secs => $5), updated_at = now()
        WHERE tenant_id = $1 AND user_id = $2 AND id = $3 AND status IN ${UNFINISHED} AND (claim_until IS NULL OR claim_until < now() OR claim_owner = $4) RETURNING id`,
      [this.t, this.u, id, owner, seconds]);
    return r.rows.length === 1;
  }

  /**
   * Progress of a send. Proposal ids are written once and never replaced; status only moves forward
   * (authorized -> draft_created -> sending -> executed | unknown | failed). Unknown changes only on reconciliation
   * from the engine's own records or the user's own answer: to executed, or to failed with reason RECONCILED_NOT_SENT /
   * USER_CHECKED_NOT_SENT. With `owner`, nothing is
   * written unless that process still holds the claim. Returns whether the row was written.
   */
  async updateSend(id: string, change: Partial<Pick<DurableSend, "status" | "draftProposalId" | "sendProposalId" | "sentMessageId">> & { reason?: string }, owner?: string): Promise<boolean> {
    const r = await this.c.query(
      `UPDATE vnext_send_decisions SET
         status = CASE
           WHEN $4::text IS NULL THEN status
           WHEN status IN ('executed', 'failed') THEN status
           WHEN status = 'unknown' THEN CASE WHEN $4 = 'executed' OR ($4 = 'failed' AND $8 IN ('RECONCILED_NOT_SENT', 'USER_CHECKED_NOT_SENT')) THEN $4 ELSE status END
           WHEN array_position(ARRAY['authorized', 'draft_created', 'sending', 'terminal'], CASE WHEN $4 IN ('executed', 'unknown', 'failed') THEN 'terminal' ELSE $4 END)
              > array_position(ARRAY['authorized', 'draft_created', 'sending', 'terminal'], status) THEN $4
           ELSE status END,
         draft_proposal_id = coalesce(draft_proposal_id, $5::uuid), send_proposal_id = coalesce(send_proposal_id, $6::uuid),
         sent_message_id = coalesce(sent_message_id, $7), reason = coalesce($8, reason), updated_at = now()
       WHERE tenant_id = $1 AND user_id = $2 AND id = $3 AND ($9::text IS NULL OR claim_owner = $9)`,
      [this.t, this.u, id, change.status ?? null, change.draftProposalId ?? null, change.sendProposalId ?? null, change.sentMessageId ?? null, change.reason ?? null, owner ?? null]);
    return r.rowCount === 1;
  }


  /**
   * The user's answer after checking their Sent folder (I_CHECKED_SENT_WAS_SENT / _WAS_NOT_SENT). One atomic UPDATE
   * decides: only a send still unresolved (sending or unknown) that no process is driving (claim lapsed or none) can be
   * answered, and exactly one answer wins; a second one, or one for a settled record, writes nothing. The answer is
   * recorded as the reason so the record says how it was settled. Returns the settled row, or null when refused.
   */
  async resolveSendByUser(id: string, answer: "WAS_SENT" | "WAS_NOT_SENT" | "GMAIL_VERIFIED_SENT", owner: string): Promise<DurableSend | null> {
    const r = await this.c.query(
      `UPDATE vnext_send_decisions SET status = $4, reason = $5, claim_owner = $6, claim_until = now(), updated_at = now()
        WHERE tenant_id = $1 AND user_id = $2 AND id = $3 AND status IN ('sending', 'unknown') AND (claim_until IS NULL OR claim_until < now()) RETURNING *`,
      [this.t, this.u, id, answer === "WAS_NOT_SENT" ? "failed" : "executed", { WAS_SENT: "USER_CHECKED_SENT", WAS_NOT_SENT: "USER_CHECKED_NOT_SENT", GMAIL_VERIFIED_SENT: "GMAIL_VERIFIED_SENT" }[answer], owner]);
    const x = r.rows[0];
    return x ? { id: String(x.id), accountId: String(x.google_account_id), situationKey: String(x.situation_key), anchorEventId: String(x.anchor_event_id), contentHash: x.content_hash, status: x.status, draftProposalId: x.draft_proposal_id, sendProposalId: x.send_proposal_id, sentMessageId: x.sent_message_id, claimUntil: iso(x.claim_until) } : null;
  }

  // ── ingest: enrollment, leases, deletions, spend, retention ────────────────────────────────────────────────────

  /** The user's enrolled accounts with their retention windows (the operator's allow-list; read-only here). */
  async loadEnrollment(): Promise<{ accountId: string; email: string; retentionDays: number; openHoldDays: number }[]> {
    return (await this.c.query(
      `SELECT e.google_account_id AS id, g.email, e.retention_days, e.open_hold_days FROM vnext_enrollment e JOIN google_accounts g ON g.tenant_id = e.tenant_id AND g.id = e.google_account_id
        WHERE e.tenant_id = $1 AND e.user_id = $2 AND e.unenrolled_at IS NULL AND g.user_id = $2 AND g.revoked_at IS NULL ORDER BY e.enrolled_at, e.google_account_id`, [this.t, this.u])).rows
      .map((r) => ({ accountId: String(r.id), email: String(r.email).toLowerCase(), retentionDays: Number(r.retention_days), openHoldDays: Number(r.open_hold_days) }));
  }

  /**
   * The ingest lease: one run per account at a time, across every task (same fenced shape as tidy_jobs). The row is
   * created on first contact. True when this process now holds it; false when another run is live, or a failed run's
   * backoff has not passed yet.
   */
  async claimIngest(accountId: string, owner: string, seconds: number): Promise<boolean> {
    await this.c.query(
      `INSERT INTO vnext_sources (tenant_id, user_id, google_account_id, source, last_error) VALUES ($1, $2, $3, 'gmail', 'never_checked')
       ON CONFLICT (tenant_id, google_account_id, source) DO NOTHING`, [this.t, this.u, accountId]);
    const r = await this.c.query(
      `UPDATE vnext_sources SET lease_owner = $4, lease_until = clock_timestamp() + make_interval(secs => $5), updated_at = now()
        WHERE tenant_id = $1 AND user_id = $2 AND google_account_id = $3 AND source = 'gmail' AND (lease_until IS NULL OR lease_until < now() OR lease_owner = $4) RETURNING google_account_id`,
      [this.t, this.u, accountId, owner, seconds]);
    return r.rows.length === 1;
  }

  /** Release the ingest lease, or keep it as a bounded backoff after a failure (no other run before `backoffSeconds`). */
  async releaseIngest(accountId: string, owner: string, backoffSeconds = 0): Promise<void> {
    await this.c.query(
      `UPDATE vnext_sources SET lease_until = CASE WHEN $5 > 0 THEN clock_timestamp() + make_interval(secs => $5) ELSE NULL END, lease_owner = CASE WHEN $5 > 0 THEN lease_owner ELSE NULL END, updated_at = now()
        WHERE tenant_id = $1 AND user_id = $2 AND google_account_id = $3 AND source = 'gmail' AND lease_owner = $4`, [this.t, this.u, accountId, owner, backoffSeconds]);
  }

  /** A run that failed before it could persist anything: freshness ends now, the cursor stays (fail closed). */
  async recordSourceFailure(accountId: string, code: string, reauthRequired = false): Promise<void> {
    await this.c.query(
      `UPDATE vnext_sources SET verified_until = least(coalesce(verified_until, now()), now()), last_error = $4, reauth_required = $5, updated_at = now()
        WHERE tenant_id = $1 AND user_id = $2 AND google_account_id = $3 AND source = 'gmail'`, [this.t, this.u, accountId, code.replace(/[^a-z_]/g, "_").slice(0, 40), reauthRequired]);
  }

  /** The source row as the refresh decision reads it: null before first contact. */
  async sourceState(accountId: string): Promise<{ verifiedAt: string | null; verifiedUntil: string | null; lastError: string | null; reauthRequired: boolean; leaseUntil: string | null; backfillComplete: boolean; historyId: string | null } | null> {
    const r = (await this.c.query("SELECT verified_at, verified_until, last_error, reauth_required, lease_until, backfill_complete, history_id FROM vnext_sources WHERE tenant_id = $1 AND user_id = $2 AND google_account_id = $3 AND source = 'gmail'", [this.t, this.u, accountId])).rows[0];
    return r ? { verifiedAt: iso(r.verified_at), verifiedUntil: iso(r.verified_until), lastError: r.last_error, reauthRequired: r.reauth_required, leaseUntil: iso(r.lease_until), backfillComplete: r.backfill_complete === true, historyId: r.history_id ?? null } : null;
  }

  /**
   * Background check found nothing changed in Gmail: renew freshness, in ONE guarded UPDATE, only while the stored cursor
   * is still at `historyId`, the backfill is complete and no reconnect is pending (a run that moved the cursor meanwhile
   * wins). Clears a previous failure, because Gmail answered. True when renewed.
   */
  async renewIfUnchanged(accountId: string, historyId: string, verifiedAt: string, verifiedUntil: string): Promise<boolean> {
    const r = await this.c.query(
      `UPDATE vnext_sources SET verified_at = $5, verified_until = $6, last_error = NULL, updated_at = now()
        WHERE tenant_id = $1 AND user_id = $2 AND google_account_id = $3 AND source = 'gmail' AND history_id = $4 AND backfill_complete AND NOT reauth_required`,
      [this.t, this.u, accountId, historyId, new Date(verifiedAt), new Date(verifiedUntil)]);
    return r.rowCount === 1;
  }

  /** Provider deletions: the event rows stay as tombstones (derived rows go on replay). Returns the ids tombstoned now. */
  async markDeleted(accountId: string, objectIds: string[]): Promise<string[]> {
    if (!objectIds.length) return [];
    const r = await this.c.query("UPDATE vnext_event_log SET deleted_at = now() WHERE tenant_id = $1 AND user_id = $2 AND google_account_id = $3 AND object_id = ANY($4) AND deleted_at IS NULL RETURNING id", [this.t, this.u, accountId, objectIds]);
    return r.rows.map((x) => String(x.id));
  }

  async markProcessed(eventIds: string[]): Promise<void> {
    if (eventIds.length) await this.c.query("UPDATE vnext_event_log SET processed_at = now() WHERE tenant_id = $1 AND user_id = $2 AND id = ANY($3::uuid[]) AND processed_at IS NULL", [this.t, this.u, eventIds]);
  }

  /** Content-free model usage, the input to the per-user daily budget. */
  async saveModelSpend(rows: { modelClass: string; modelId: string; purpose: string; inputTokens: number; outputTokens: number; costUsd: number; latencyMs: number; outcome: string }[]): Promise<void> {
    for (const r of rows) {
      await this.c.query("INSERT INTO vnext_model_spend (tenant_id, user_id, model_class, model_id, purpose, input_tokens, output_tokens, cost_usd, latency_ms, outcome) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
        [this.t, this.u, r.modelClass, r.modelId.slice(0, 120), r.purpose.replace(/[^a-z_.]/g, "_").slice(0, 40), r.inputTokens, r.outputTokens, r.costUsd, r.latencyMs, r.outcome.replace(/[^a-z_:]/g, "_").slice(0, 60)]);
    }
  }

  /**
   * Brief shadow readings (migration 0024): closed codes and ISO dates only, one row per event and prompt version.
   * A newer read of the same body under the same version replaces the row in place (the runtime role has no DELETE).
   */
  async saveBriefReadings(rows: { eventId: string; reading: Record<string, string | boolean | null>; promptVersion: string }[]): Promise<void> {
    for (const r of rows) {
      const g = r.reading;
      await this.c.query(
        "INSERT INTO vnext_brief_readings (tenant_id, user_id, event_id, prompt_version, tier, confidence, kind_of_thing, consequence, action, deadline, closure_condition, settles_earlier, timely_kind, timely_moment, has_reference, stakes) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) " +
        "ON CONFLICT (tenant_id, event_id, prompt_version) DO UPDATE SET tier = EXCLUDED.tier, confidence = EXCLUDED.confidence, kind_of_thing = EXCLUDED.kind_of_thing, consequence = EXCLUDED.consequence, action = EXCLUDED.action, deadline = EXCLUDED.deadline, closure_condition = EXCLUDED.closure_condition, settles_earlier = EXCLUDED.settles_earlier, timely_kind = EXCLUDED.timely_kind, timely_moment = EXCLUDED.timely_moment, has_reference = EXCLUDED.has_reference, stakes = EXCLUDED.stakes, read_at = now()",
        [this.t, this.u, r.eventId, r.promptVersion, g.tier, g.confidence, g.kind_of_thing, g.consequence_if_ignored, g.action, g.deadline, g.closure_condition, g.settles_earlier, g.timely_kind, g.timely_moment, g.has_reference, g.stakes]);
    }
  }

  /**
   * The owner's live "Not relevant" rules (migration 0025). A database without the table has none.
   * The table is looked up first instead of catching "no such table": inside a transaction a failed statement aborts
   * everything after it, and this runs inside ingest's transaction.
   */
  async loadMemoryRules(): Promise<{ id: string; senderDomain: string; kind: string }[]> {
    const has = await this.c.query("SELECT to_regclass('public.vnext_memory_rules') IS NOT NULL AS present");
    if (!has.rows[0]?.present) return [];
    // Release 110: a paused rule (migration 0028) is kept but not applied. A database without the column pauses nothing.
    return (await this.listMemoryRules()).filter((r) => !r.paused).map(({ id, senderDomain, kind }) => ({ id, senderDomain, kind }));
  }

  /** Release 114 (migration 0030): the addresses the owner confirmed as "never wait". Empty before the migration. */
  async loadVip(): Promise<string[]> {
    const has = await this.c.query("SELECT to_regclass('public.vnext_vip_people') IS NOT NULL AS present");
    if (!has.rows[0]?.present) return [];
    return (await this.c.query("SELECT address FROM vnext_vip_people WHERE tenant_id = $1 AND user_id = $2 AND revoked_at IS NULL ORDER BY created_at", [this.t, this.u])).rows.map((r: { address: string }) => String(r.address));
  }

  /** Every rule not forgotten, with whether it is paused (Settings › Memory). Works before and after migration 0028. */
  async listMemoryRules(): Promise<{ id: string; senderDomain: string; kind: string; paused: boolean }[]> {
    const has = await this.c.query("SELECT to_regclass('public.vnext_memory_rules') IS NOT NULL AS present, EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'vnext_memory_rules' AND column_name = 'paused_at') AS pausable");
    if (!has.rows[0]?.present) return [];
    const r = await this.c.query(`SELECT id, sender_domain, kind_of_thing, ${has.rows[0].pausable ? "paused_at IS NOT NULL" : "false"} AS paused FROM vnext_memory_rules WHERE tenant_id = $1 AND user_id = $2 AND revoked_at IS NULL ORDER BY created_at`, [this.t, this.u]);
    return r.rows.map((x: { id: string; sender_domain: string; kind_of_thing: string; paused: boolean }) => ({ id: x.id, senderDomain: x.sender_domain, kind: x.kind_of_thing, paused: x.paused === true }));
  }

  /** Pause a rule or switch it back on (migration 0028). Returns how many changed (0 or 1); -1 when the column is not there yet. */
  async setMemoryRulePaused(id: string, paused: boolean): Promise<number> {
    const has = await this.c.query("SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'vnext_memory_rules' AND column_name = 'paused_at') AS pausable");
    if (!has.rows[0]?.pausable) return -1;
    const r = await this.c.query(`UPDATE vnext_memory_rules SET paused_at = ${paused ? "now()" : "NULL"} WHERE tenant_id = $1 AND user_id = $2 AND id = $3 AND revoked_at IS NULL`, [this.t, this.u, id]);
    return r.rowCount ?? 0;
  }

  /**
   * The newest Brief reading among these events (migration 0024): its kind and stakes, for a memory rule. Null when the
   * shadow never read any of them (most cards from before 16 Nov 2026).
   */
  async briefKindOf(eventIds: string[]): Promise<{ kind: string; stakes: string; consequence: string } | null> {
    if (!eventIds.length) return null;
    const r = await this.c.query("SELECT kind_of_thing, stakes, consequence FROM vnext_brief_readings WHERE tenant_id = $1 AND user_id = $2 AND event_id = ANY($3::uuid[]) ORDER BY read_at DESC LIMIT 1", [this.t, this.u, eventIds]);
    return r.rows[0] ? { kind: String(r.rows[0].kind_of_thing), stakes: String(r.rows[0].stakes), consequence: String(r.rows[0].consequence) } : null;
  }

  /** A "Not relevant" rule (migration 0025). One live rule per sender and kind: a repeat is a no-op. */
  async addMemoryRule(r: { senderDomain: string; kind: string; situationKey: string | null; source?: "owner_said_not_relevant" | "owner_calibration" | "owner_action_learned" }): Promise<void> {
    await this.c.query("INSERT INTO vnext_memory_rules (tenant_id, user_id, sender_domain, kind_of_thing, source, situation_key) VALUES ($1, $2, $3, $4, $6, $5) ON CONFLICT DO NOTHING",
      [this.t, this.u, r.senderDomain, r.kind, r.situationKey, r.source ?? "owner_said_not_relevant"]);
  }

  /** "Bring back" on the card a rule came from: the rule stops applying. Never deleted. Returns how many were revoked. */
  async revokeMemoryRulesFrom(situationKey: string): Promise<number> {
    const r = await this.c.query("UPDATE vnext_memory_rules SET revoked_at = now() WHERE tenant_id = $1 AND user_id = $2 AND situation_key = $3 AND revoked_at IS NULL", [this.t, this.u, situationKey]);
    return r.rowCount ?? 0;
  }

  /** "Forget" on the Brief page's memory list: that one rule stops applying. Never deleted. Returns how many were revoked (0 or 1). */
  async revokeMemoryRule(id: string): Promise<number> {
    const r = await this.c.query("UPDATE vnext_memory_rules SET revoked_at = now() WHERE tenant_id = $1 AND user_id = $2 AND id = $3 AND revoked_at IS NULL", [this.t, this.u, id]);
    return r.rowCount ?? 0;
  }

  async spentTodayUsd(): Promise<number> {
    const r = await this.c.query("SELECT coalesce(sum(cost_usd), 0)::float AS usd FROM vnext_model_spend WHERE tenant_id = $1 AND user_id = $2 AND at >= date_trunc('day', now())", [this.t, this.u]);
    return Number(r.rows[0]?.usd ?? 0);
  }

  /** The schema's own retention function, for this user (tenant and user from the session context). */
  async retentionSweep(): Promise<number> {
    const r = await this.c.query("SELECT vnext_state_retention_sweep() AS n");
    return Number(r.rows[0]?.n ?? 0);
  }

  /** The derivation's index: which Situation each event belongs to and which are open (what retention protects). */
  async writeIndex(rows: { situationKey: string; open: boolean; attentionLevel: string; firstEventAt: string; lastEventAt: string; eventIds: string[] }[]): Promise<void> {
    for (const s of rows) {
      await this.c.query(
        `INSERT INTO vnext_situation_index (tenant_id, user_id, situation_key, open, attention_level, first_event_at, last_event_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, now())
         ON CONFLICT (tenant_id, user_id, situation_key) DO UPDATE SET open = EXCLUDED.open, attention_level = EXCLUDED.attention_level, first_event_at = EXCLUDED.first_event_at, last_event_at = EXCLUDED.last_event_at, updated_at = now()`,
        [this.t, this.u, s.situationKey, s.open, s.attentionLevel, new Date(s.firstEventAt), new Date(s.lastEventAt)]);
      await this.c.query("UPDATE vnext_event_log SET situation_key = $3 WHERE tenant_id = $1 AND user_id = $2 AND id = ANY($4::uuid[]) AND situation_key IS DISTINCT FROM $3",
        [this.t, this.u, s.situationKey, s.eventIds]);
    }
  }
}
