-- 0025_vnext_memory_rules.sql — Brief memory: the owner's "Not relevant" rules (2026-11-16).
-- NOT APPLIED ANYWHERE. Written as a file only. Applying it, locally or in production, needs the owner's explicit YES.
-- Why: phase 2 of the Brief wiring. The reading is accurate about matters the owner has chosen to ignore (a bank he
-- does not use, a subscription he is letting lapse); only a rule he agreed to can know that. A rule is a sender's
-- domain plus a closed kind of thing. It is applied by ordinary code after the reading (vnext/src/brief/memoryRules.ts)
-- and can only move a shown item to "worth knowing"; a high-stakes security alert is never moved.
-- Content: a domain name and closed codes. No message text, no address of a person (personal mailbox providers are
-- refused in code and by the check below).
-- One new table. Nothing existing changes. An image that does not know the table runs unchanged with it applied.
-- A rule is never deleted: "Forget" (or "Bring back" on the card it came from) sets revoked_at, so what was hidden and
-- why stays explainable.
-- Idempotent: the runners re-apply every file each run.

SET lock_timeout = '10s';

CREATE TABLE IF NOT EXISTS vnext_memory_rules (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      TEXT NOT NULL,
  user_id        TEXT NOT NULL,
  sender_domain  TEXT NOT NULL CHECK (sender_domain ~ '^[a-z0-9-]+(\.[a-z0-9-]+)+$' AND char_length(sender_domain) <= 120
                                      AND sender_domain NOT IN ('gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com',
                                                                'yahoo.com', 'icloud.com', 'me.com', 'proton.me', 'protonmail.com', 'aol.com')),
  kind_of_thing  TEXT NOT NULL CHECK (kind_of_thing IN ('any', 'payment_or_invoice', 'subscription_or_renewal', 'booking_or_travel', 'delivery', 'appointment_or_event',
                                                        'identity_or_verification', 'security_alert', 'statement_or_document', 'circular_or_notice', 'invitation',
                                                        'message_from_a_person', 'marketing', 'other')),
  source         TEXT NOT NULL CHECK (source IN ('owner_said_not_relevant', 'owner_told_assistant')),
  -- The card the rule was made from (its first stored event), so "Bring back" on that card can revoke it.
  situation_key  UUID,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at     TIMESTAMPTZ,
  FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id)
);
-- One live rule per sender and kind.
CREATE UNIQUE INDEX IF NOT EXISTS vnext_memory_rules_live_uniq ON vnext_memory_rules (tenant_id, user_id, sender_domain, kind_of_thing) WHERE revoked_at IS NULL;

ALTER TABLE vnext_memory_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE vnext_memory_rules FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS vnext_own ON vnext_memory_rules;
CREATE POLICY vnext_own ON vnext_memory_rules
  USING (tenant_id = current_setting('app.tenant_id', true) AND user_id = current_setting('app.user_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true) AND user_id = current_setting('app.user_id', true));
DO $$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS vnext_owner_fn ON vnext_memory_rules';
  EXECUTE format('CREATE POLICY vnext_owner_fn ON vnext_memory_rules FOR ALL TO %I USING (true) WITH CHECK (true)', current_user);
END $$;

-- Least privilege: read, add, and mark revoked. Never DELETE, never rewrite what a rule says.
REVOKE ALL ON vnext_memory_rules FROM xaviour_app;
GRANT SELECT, INSERT ON vnext_memory_rules TO xaviour_app;
GRANT UPDATE (revoked_at) ON vnext_memory_rules TO xaviour_app;
