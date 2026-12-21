-- Two-stage PIN lockout:
-- 1st lockout (5 failed tries) -> 15-minute temporary lock
-- 2nd lockout (5 more failed tries after expiry) -> permanent lock until owner unlocks

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS lockout_count INTEGER NOT NULL DEFAULT 0 CHECK (lockout_count >= 0),
  ADD COLUMN IF NOT EXISTS permanently_locked BOOLEAN NOT NULL DEFAULT FALSE;
