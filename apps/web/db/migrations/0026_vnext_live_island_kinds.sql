-- 0026_vnext_live_island_kinds.sql — Brief island: "Understood" on the new Live Now kinds can be kept (2026-11-16).
-- NOT APPLIED ANYWHERE. Written as a file only. Applying it, locally or in production, needs the owner's explicit YES.
-- Why: phase 4 adds island items read from the Brief reading (a requested sign-in code, a parcel, a trip, a booking, an
-- appointment). The user's "Understood" on one is kept in vnext_live_resolutions, whose kind check allows only the two
-- original kinds, so that insert would be refused. This widens the closed list; nothing else changes.
-- RELEASE ORDER: apply BEFORE setting XAVIOUR_VNEXT_BRIEF_ISLAND=on. An image without the island runs unchanged with it
-- applied (it only ever writes the two original kinds), so an app rollback never needs this undone.
-- Idempotent (DROP IF EXISTS, then ADD): the runners re-apply every file each run.

SET lock_timeout = '10s';

ALTER TABLE vnext_live_resolutions DROP CONSTRAINT IF EXISTS vnext_live_resolutions_kind_check;
ALTER TABLE vnext_live_resolutions ADD CONSTRAINT vnext_live_resolutions_kind_check
  CHECK (kind IN ('deadline_soon', 'send_in_flight', 'code', 'parcel', 'travel', 'reservation', 'appointment'));
