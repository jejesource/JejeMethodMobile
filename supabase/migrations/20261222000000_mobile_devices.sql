-- ═══════════════════════════════════════════════════════════════════════
-- JejeMethod Mobile — iPhone app support (run AFTER supabase_plans_redeem.sql)
--
-- What this does
--   • Adds a second, independent device slot for phones: users.mobile_hwid.
--     A Discord account can now be used on ONE PC (users.hwid, existing)
--     AND ONE iPhone (users.mobile_hwid, new) at the same time.
--   • Adds mobile_* RPCs used by the PWA / iOS app:
--       discord_login_mobile(p_discord_id, p_discord_username, p_global_name, p_hwid)
--       get_credits_mobile(p_username, p_hwid, p_tz)
--       spend_credits_mobile(p_username, p_hwid, p_amount, p_tz)
--       redeem_code_mobile(p_username, p_hwid, p_code)
--   • Credits, weekly reset (Monday 06:00 local time), plans, bonus credits,
--     redeem codes and the credit_transactions audit log are SHARED with the
--     desktop app — both devices spend from the same balance.
--
-- The existing desktop RPCs (discord_login, get_credits, spend_credits,
-- redeem_code) are NOT modified, so current Windows builds keep working.
--
-- SECURITY: the four *_mobile RPCs are NOT callable with the public anon key.
-- EXECUTE is revoked from PUBLIC / anon / authenticated and granted only to
-- service_role, so they can only be reached through the mobile-auth and
-- tikquick Edge Functions (which verify the Discord login session first).
--
-- Idempotent: safe to run again at any time.
-- ═══════════════════════════════════════════════════════════════════════

-- ── 1. Columns ──────────────────────────────────────────────────────────
ALTER TABLE users ADD COLUMN IF NOT EXISTS mobile_hwid TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS mobile_last_login TIMESTAMPTZ;

-- Optional helper indexes for lookups by mobile device.
CREATE INDEX IF NOT EXISTS users_mobile_hwid_idx ON users (mobile_hwid);

-- ── 2. Discord login from the phone ─────────────────────────────────────
-- Mirrors discord_login() but locks the account to users.mobile_hwid instead
-- of users.hwid, so a desktop user can log in on their iPhone without
-- tripping the "locked to another PC" check (and vice-versa).
DROP FUNCTION IF EXISTS discord_login_mobile(TEXT, TEXT, TEXT, TEXT);
CREATE OR REPLACE FUNCTION discord_login_mobile(
  p_discord_id       TEXT,
  p_discord_username TEXT,
  p_global_name      TEXT,
  p_hwid             TEXT
) RETURNS JSONB AS $$
DECLARE
  normalized_id              TEXT;
  normalized_hwid            TEXT;
  u_record                   RECORD;
  new_username               TEXT;
  new_discord_username       TEXT;
  new_global_name            TEXT;
  existing_hwid              TEXT;
BEGIN
  normalized_id := LOWER(TRIM(COALESCE(p_discord_id, '')));
  normalized_hwid := LOWER(TRIM(COALESCE(p_hwid, '')));
  new_discord_username := NULLIF(TRIM(COALESCE(p_discord_username, '')), '');
  new_global_name := NULLIF(TRIM(COALESCE(p_global_name, '')), '');

  IF normalized_id = '' THEN
    RETURN '{"valid": false, "error": "Missing Discord ID!"}'::jsonb;
  END IF;
  IF normalized_hwid = '' THEN
    RETURN '{"valid": false, "error": "Missing phone device ID!"}'::jsonb;
  END IF;

  SELECT * INTO u_record FROM users WHERE discord_id = normalized_id;

  IF NOT FOUND THEN
    -- First Discord login (from the phone) -> create the account.
    new_username := normalized_id;
    IF EXISTS (SELECT 1 FROM users WHERE username = new_username) THEN
      new_username := normalized_id || '_discord';
    END IF;

    INSERT INTO users (
      username, discord_id, discord_username, global_name,
      hwid, mobile_hwid, last_login, mobile_last_login
    )
    VALUES (
      new_username,
      normalized_id,
      COALESCE(new_discord_username, new_username),
      COALESCE(new_global_name, new_username),
      NULL,
      normalized_hwid,
      now(),
      now()
    )
    RETURNING * INTO u_record;
  ELSE
    -- Returning user -> enforce the one-phone device lock.
    existing_hwid := LOWER(TRIM(COALESCE(u_record.mobile_hwid, '')));
    IF existing_hwid = '' THEN
      UPDATE users
         SET mobile_hwid = normalized_hwid,
             discord_username = COALESCE(new_discord_username, discord_username),
             global_name = COALESCE(new_global_name, global_name),
             last_login = now(),
             mobile_last_login = now()
       WHERE id = u_record.id
       RETURNING * INTO u_record;
    ELSIF existing_hwid <> normalized_hwid THEN
      RETURN '{"valid": false, "error": "Account is locked to another phone!"}'::jsonb;
    ELSE
      UPDATE users
         SET discord_username = COALESCE(new_discord_username, discord_username),
             global_name = COALESCE(new_global_name, global_name),
             last_login = now(),
             mobile_last_login = now()
       WHERE id = u_record.id
       RETURNING * INTO u_record;
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'valid', true,
    'username', LOWER(TRIM(u_record.username)),
    'discord_id', normalized_id,
    'discord_username', COALESCE(u_record.discord_username, ''),
    'global_name', COALESCE(u_record.global_name, ''),
    'avatar', COALESCE(u_record.avatar, ''),
    'last_login', u_record.last_login
  );
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp;

REVOKE ALL ON FUNCTION discord_login_mobile(TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION discord_login_mobile(TEXT, TEXT, TEXT, TEXT) TO service_role;

-- ── 3. Read balance from the phone ──────────────────────────────────────
-- Plan-aware, mirrors get_credits() from supabase_plans_redeem.sql, but
-- checks users.mobile_hwid. Shared weekly reset + shared credits.
DROP FUNCTION IF EXISTS get_credits_mobile(TEXT, TEXT, TEXT);
CREATE OR REPLACE FUNCTION get_credits_mobile(
  p_username TEXT,
  p_hwid     TEXT,
  p_tz       TEXT
) RETURNS JSONB AS $$
DECLARE
  u_record RECORD;
  weekly   INTEGER;
  cost     CONSTANT INTEGER := 10;
  tz       TEXT;
  eff_plan TEXT;
BEGIN
  SELECT * INTO u_record
    FROM users
   WHERE LOWER(TRIM(username)) = LOWER(TRIM(COALESCE(p_username, '')))
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('valid', false, 'error', 'User not found. Please log in with Discord again.');
  END IF;

  IF TRIM(COALESCE(p_hwid, '')) = '' THEN
    RETURN jsonb_build_object('valid', false, 'error', 'Missing phone device ID. Please log in again.');
  END IF;

  IF COALESCE(u_record.mobile_hwid, '') <> ''
     AND LOWER(TRIM(u_record.mobile_hwid)) <> LOWER(TRIM(p_hwid)) THEN
    RETURN jsonb_build_object('valid', false, 'error', 'Account is locked to another phone!');
  END IF;

  -- A phone may claim the mobile slot on first use (e.g. account created on PC).
  IF COALESCE(TRIM(u_record.mobile_hwid), '') = '' THEN
    UPDATE users SET mobile_hwid = LOWER(TRIM(p_hwid)) WHERE id = u_record.id;
  END IF;

  tz := COALESCE(NULLIF(TRIM(u_record.reset_tz), ''), NULLIF(TRIM(p_tz), ''), 'UTC');
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_timezone_names WHERE name = tz) THEN
    tz := 'UTC';
  END IF;
  IF COALESCE(NULLIF(TRIM(u_record.reset_tz), ''), '') = '' THEN
    UPDATE users SET reset_tz = tz WHERE id = u_record.id;
  END IF;

  -- Expire paid plans automatically.
  IF u_record.plan_expires_at IS NOT NULL AND now() >= u_record.plan_expires_at THEN
    UPDATE users
       SET plan = 'free', plan_expires_at = NULL
     WHERE id = u_record.id
     RETURNING * INTO u_record;
  END IF;

  eff_plan := CASE WHEN COALESCE(u_record.is_admin, false)
                   THEN 'unlimited'
                   ELSE LOWER(COALESCE(u_record.plan, 'free'))
              END;
  weekly := plan_weekly_allowance(eff_plan);

  IF NOT COALESCE(u_record.is_admin, false)
     AND (u_record.credits_reset_at IS NULL OR now() >= u_record.credits_reset_at) THEN
    UPDATE users
       SET credits = weekly + GREATEST(0, COALESCE(bonus_credits, 0)),
           credits_reset_at = oliver_next_reset(tz)
     WHERE id = u_record.id
     RETURNING * INTO u_record;
  END IF;

  RETURN jsonb_build_object(
    'valid', true,
    'credits', COALESCE(u_record.credits, 0),
    'bonus_credits', GREATEST(0, COALESCE(u_record.bonus_credits, 0)),
    'weekly_allowance', weekly,
    'reset_at', u_record.credits_reset_at,
    'reset_timezone', tz,
    'cost_per_method', cost,
    'is_admin', COALESCE(u_record.is_admin, false),
    'plan', eff_plan,
    'plan_expires_at', u_record.plan_expires_at
  );
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp;

REVOKE ALL ON FUNCTION get_credits_mobile(TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION get_credits_mobile(TEXT, TEXT, TEXT) TO service_role;

-- ── 4. Spend credits from the phone ─────────────────────────────────────
-- Called once after a successful Jeje Method run. Same price/rules as the
-- desktop version: 10 credits, unlimited plan never spends, audit logged.
DROP FUNCTION IF EXISTS spend_credits_mobile(TEXT, TEXT, INTEGER, TEXT);
CREATE OR REPLACE FUNCTION spend_credits_mobile(
  p_username TEXT,
  p_hwid     TEXT,
  p_amount   INTEGER,
  p_tz       TEXT
) RETURNS JSONB AS $$
DECLARE
  u_record RECORD;
  weekly   INTEGER;
  cost     CONSTANT INTEGER := 10;
  tz       TEXT;
  eff_plan TEXT;
BEGIN
  SELECT * INTO u_record
    FROM users
   WHERE LOWER(TRIM(username)) = LOWER(TRIM(COALESCE(p_username, '')))
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('valid', false, 'error', 'User not found. Please log in again.');
  END IF;

  IF TRIM(COALESCE(p_hwid, '')) = '' THEN
    RETURN jsonb_build_object('valid', false, 'error', 'Missing phone device ID. Please log in again.');
  END IF;

  IF COALESCE(u_record.mobile_hwid, '') <> ''
     AND LOWER(TRIM(u_record.mobile_hwid)) <> LOWER(TRIM(p_hwid)) THEN
    RETURN jsonb_build_object('valid', false, 'error', 'Account is locked to another phone!');
  END IF;

  tz := COALESCE(NULLIF(TRIM(u_record.reset_tz), ''), NULLIF(TRIM(p_tz), ''), 'UTC');
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_timezone_names WHERE name = tz) THEN
    tz := 'UTC';
  END IF;
  IF COALESCE(NULLIF(TRIM(u_record.reset_tz), ''), '') = '' THEN
    UPDATE users SET reset_tz = tz WHERE id = u_record.id;
  END IF;

  IF u_record.plan_expires_at IS NOT NULL AND now() >= u_record.plan_expires_at THEN
    UPDATE users
       SET plan = 'free', plan_expires_at = NULL
     WHERE id = u_record.id
     RETURNING * INTO u_record;
  END IF;

  eff_plan := CASE WHEN COALESCE(u_record.is_admin, false)
                   THEN 'unlimited'
                   ELSE LOWER(COALESCE(u_record.plan, 'free'))
              END;
  weekly := plan_weekly_allowance(eff_plan);

  IF NOT COALESCE(u_record.is_admin, false)
     AND (u_record.credits_reset_at IS NULL OR now() >= u_record.credits_reset_at) THEN
    UPDATE users
       SET credits = weekly + GREATEST(0, COALESCE(bonus_credits, 0)),
           credits_reset_at = oliver_next_reset(tz)
     WHERE id = u_record.id
     RETURNING * INTO u_record;
  END IF;

  -- Unlimited plan never spends credits.
  IF eff_plan = 'unlimited' THEN
    INSERT INTO credit_transactions (user_id, username, amount, reason, balance_after)
    VALUES (u_record.id, u_record.username, 0, 'oliver_method_unlimited', u_record.credits);

    RETURN jsonb_build_object(
      'valid', true,
      'credits', COALESCE(u_record.credits, 0),
      'bonus_credits', GREATEST(0, COALESCE(u_record.bonus_credits, 0)),
      'spent', 0,
      'weekly_allowance', weekly,
      'reset_at', u_record.credits_reset_at,
      'reset_timezone', tz,
      'cost_per_method', cost,
      'is_admin', COALESCE(u_record.is_admin, false),
      'plan', eff_plan,
      'plan_expires_at', u_record.plan_expires_at
    );
  END IF;

  IF u_record.credits < cost THEN
    RETURN jsonb_build_object(
      'valid', false,
      'error', format('Not enough credits. Jeje Method costs %s credits and you have %s.', cost, u_record.credits),
      'credits', u_record.credits,
      'required', cost,
      'weekly_allowance', weekly,
      'reset_at', u_record.credits_reset_at,
      'reset_timezone', tz,
      'cost_per_method', cost,
      'is_admin', COALESCE(u_record.is_admin, false),
      'plan', eff_plan,
      'plan_expires_at', u_record.plan_expires_at
    );
  END IF;

  UPDATE users
     SET credits = credits - cost,
         bonus_credits = GREATEST(0, COALESCE(bonus_credits, 0) - cost)
   WHERE id = u_record.id
   RETURNING * INTO u_record;

  INSERT INTO credit_transactions (user_id, username, amount, reason, balance_after)
  VALUES (u_record.id, u_record.username, -cost, 'oliver_method_mobile', u_record.credits);

  RETURN jsonb_build_object(
    'valid', true,
    'credits', u_record.credits,
    'bonus_credits', GREATEST(0, COALESCE(u_record.bonus_credits, 0)),
    'spent', cost,
    'weekly_allowance', weekly,
    'reset_at', u_record.credits_reset_at,
    'reset_timezone', tz,
    'cost_per_method', cost,
    'is_admin', COALESCE(u_record.is_admin, false),
    'plan', eff_plan,
    'plan_expires_at', u_record.plan_expires_at
  );
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp;

REVOKE ALL ON FUNCTION spend_credits_mobile(TEXT, TEXT, INTEGER, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION spend_credits_mobile(TEXT, TEXT, INTEGER, TEXT) TO service_role;

-- ── 5. Redeem a code from the phone ─────────────────────────────────────
-- Mirrors redeem_code() from supabase_plans_redeem.sql with the phone lock.
DROP FUNCTION IF EXISTS redeem_code_mobile(TEXT, TEXT, TEXT);
CREATE OR REPLACE FUNCTION redeem_code_mobile(
  p_username TEXT,
  p_hwid     TEXT,
  p_code     TEXT
) RETURNS JSONB AS $$
DECLARE
  u_record RECORD;
  c_record RECORD;
BEGIN
  SELECT * INTO u_record
    FROM users
   WHERE LOWER(TRIM(username)) = LOWER(TRIM(COALESCE(p_username, '')))
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('valid', false, 'error', 'User not found. Please log in again.');
  END IF;

  IF TRIM(COALESCE(p_hwid, '')) = '' THEN
    RETURN jsonb_build_object('valid', false, 'error', 'Missing phone device ID. Please log in again.');
  END IF;

  IF COALESCE(u_record.mobile_hwid, '') <> ''
     AND LOWER(TRIM(u_record.mobile_hwid)) <> LOWER(TRIM(COALESCE(p_hwid, ''))) THEN
    RETURN jsonb_build_object('valid', false, 'error', 'Account is locked to another phone!');
  END IF;

  -- A phone may claim the mobile slot on first use (e.g. account created on PC).
  IF COALESCE(TRIM(u_record.mobile_hwid), '') = '' THEN
    UPDATE users SET mobile_hwid = LOWER(TRIM(p_hwid)) WHERE id = u_record.id;
  END IF;

  SELECT * INTO c_record
    FROM redeem_codes
   WHERE UPPER(code) = UPPER(TRIM(COALESCE(p_code, '')))
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('valid', false, 'error', 'Invalid redeem code.');
  END IF;

  IF NOT c_record.active THEN
    RETURN jsonb_build_object('valid', false, 'error', 'This code is disabled.');
  END IF;

  IF c_record.expires_at IS NOT NULL AND now() >= c_record.expires_at THEN
    RETURN jsonb_build_object('valid', false, 'error', 'This code has expired.');
  END IF;

  IF c_record.uses >= c_record.max_uses THEN
    RETURN jsonb_build_object('valid', false, 'error', 'This code has reached its usage limit.');
  END IF;

  IF EXISTS (
    SELECT 1 FROM redeem_code_uses
     WHERE code_id = c_record.id
       AND LOWER(username) = LOWER(u_record.username)
  ) THEN
    RETURN jsonb_build_object('valid', false, 'error', 'You already redeemed this code.');
  END IF;

  IF c_record.kind = 'credits' THEN
    UPDATE users
       SET credits = GREATEST(0, COALESCE(credits, 0) + c_record.credits),
           bonus_credits = GREATEST(0, COALESCE(bonus_credits, 0) + c_record.credits)
     WHERE id = u_record.id
     RETURNING * INTO u_record;

    INSERT INTO credit_transactions (user_id, username, amount, reason, balance_after)
    VALUES (u_record.id, u_record.username, c_record.credits, 'redeem_code', u_record.credits);

  ELSIF c_record.kind = 'plan' THEN
    UPDATE users
       SET plan = LOWER(COALESCE(c_record.plan, 'plus')),
           plan_expires_at = CASE
             WHEN c_record.plan_days > 0
               THEN now() + make_interval(days => c_record.plan_days)
             ELSE NULL
           END,
           credits = plan_weekly_allowance(LOWER(COALESCE(c_record.plan, 'plus')))
                     + GREATEST(0, COALESCE(u_record.bonus_credits, 0)),
           credits_reset_at = oliver_next_reset(COALESCE(NULLIF(TRIM(u_record.reset_tz), ''), 'UTC'))
     WHERE id = u_record.id
     RETURNING * INTO u_record;
  END IF;

  UPDATE redeem_codes SET uses = uses + 1 WHERE id = c_record.id;
  INSERT INTO redeem_code_uses (code_id, username) VALUES (c_record.id, u_record.username);

  RETURN jsonb_build_object(
    'valid', true,
    'kind', c_record.kind,
    'credits', COALESCE(u_record.credits, 0),
    'plan', COALESCE(u_record.plan, 'free'),
    'plan_expires_at', u_record.plan_expires_at,
    'message', CASE
      WHEN c_record.kind = 'credits'
        THEN format('%s credits added.', c_record.credits)
      ELSE format('Plan activated: %s.', COALESCE(c_record.plan, 'plus'))
    END
  );
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp;

REVOKE ALL ON FUNCTION redeem_code_mobile(TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION redeem_code_mobile(TEXT, TEXT, TEXT) TO service_role;

-- Ask PostgREST to pick up the new functions immediately.
NOTIFY pgrst, 'reload schema';
