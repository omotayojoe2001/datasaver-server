-- ============================================
-- DataSaver Neon Postgres Schema & Seed
-- ============================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. USERS TABLE
CREATE TABLE IF NOT EXISTS users (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  phone VARCHAR(20) UNIQUE NOT NULL,
  pin VARCHAR(6),
  name TEXT,
  email TEXT,
  photo_base64 TEXT,
  wallet_balance DECIMAL(12,2) DEFAULT 0.00,
  subscription_plan TEXT DEFAULT 'none',
  subscription_expires_at TIMESTAMPTZ,
  fcm_token TEXT,
  referral_code TEXT,
  total_saved_bytes BIGINT DEFAULT 0,
  total_blocked_requests BIGINT DEFAULT 0,
  ad_bytes_saved BIGINT DEFAULT 0,
  bg_bytes_saved BIGINT DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS users_referral_code_unique
  ON users(referral_code) WHERE referral_code IS NOT NULL;

-- 2. DATA PLANS TABLE
CREATE TABLE IF NOT EXISTS data_plans (
  id SERIAL PRIMARY KEY,
  data_id INTEGER NOT NULL UNIQUE,
  network VARCHAR(15) NOT NULL,
  plan_type VARCHAR(30) NOT NULL,
  amount DECIMAL(10,2) NOT NULL,
  selling_price DECIMAL(10,2),
  size VARCHAR(30) NOT NULL,
  validity VARCHAR(30) NOT NULL,
  active BOOLEAN DEFAULT TRUE
);

-- 3. TRANSACTIONS TABLE
CREATE TABLE IF NOT EXISTS transactions (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  type VARCHAR(20) NOT NULL,
  network VARCHAR(15) NOT NULL,
  phone VARCHAR(20) NOT NULL,
  amount DECIMAL(10,2) NOT NULL,
  data_plan_id INTEGER,
  plan_size VARCHAR(30),
  status VARCHAR(20) DEFAULT 'pending',
  api_response TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- 4. WALLET TRANSACTIONS TABLE
CREATE TABLE IF NOT EXISTS wallet_transactions (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE CASCADE,
  type VARCHAR(30) NOT NULL,
  amount DECIMAL(12,2) NOT NULL,
  description TEXT,
  reference TEXT,
  status TEXT DEFAULT 'completed',
  balance_after DECIMAL(12,2),
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- 5. SAVINGS ACTIVITY LOG (Primary Source of Truth)
CREATE TABLE IF NOT EXISTS savings_activity_log (
  id BIGSERIAL PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  phone TEXT NOT NULL,
  saved_bytes BIGINT DEFAULT 0,
  blocked_requests BIGINT DEFAULT 0,
  saved_naira DECIMAL(10,2) DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_activity_log_phone ON savings_activity_log(phone);
CREATE INDEX IF NOT EXISTS idx_activity_log_user_created ON savings_activity_log(user_id, created_at DESC);

-- 6. SAVINGS HISTORY (Legacy / Daily summary)
CREATE TABLE IF NOT EXISTS savings_history (
  id SERIAL PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  date DATE NOT NULL,
  saved_bytes BIGINT DEFAULT 0,
  blocked_requests BIGINT DEFAULT 0,
  ad_bytes BIGINT DEFAULT 0,
  bg_bytes BIGINT DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(user_id, date)
);

CREATE INDEX IF NOT EXISTS idx_savings_history_user_date ON savings_history(user_id, date);

-- 7. SUBSCRIPTIONS TABLE
CREATE TABLE IF NOT EXISTS subscriptions (
  id BIGSERIAL PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE CASCADE,
  plan TEXT NOT NULL,
  amount DECIMAL(10,2) DEFAULT 0,
  status TEXT DEFAULT 'active',
  starts_at TIMESTAMPTZ DEFAULT NOW(),
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- 8. APP SETTINGS TABLE
CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT,
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

INSERT INTO app_settings (key, value) VALUES
  ('premium_price', '500'),
  ('premium_duration', '7'),
  ('professional_price', '1500'),
  ('professional_duration', '30'),
  ('enterprise_price', '5000'),
  ('enterprise_duration', '30'),
  ('referral_reward_amount', '500'),
  ('naira_per_mb', '1'),
  ('savings_multiplier', '1')
ON CONFLICT (key) DO NOTHING;

-- 9. TASKS & SUBMISSIONS
CREATE TABLE IF NOT EXISTS tasks (
  id BIGSERIAL PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT,
  instructions TEXT,
  link TEXT,
  reward DECIMAL(10,2) DEFAULT 0,
  reward_type TEXT DEFAULT 'cash',
  min_plan TEXT DEFAULT 'none',
  active BOOLEAN DEFAULT TRUE,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS task_submissions (
  id BIGSERIAL PRIMARY KEY,
  task_id BIGINT REFERENCES tasks(id) ON DELETE CASCADE,
  user_id UUID REFERENCES users(id) ON DELETE CASCADE,
  reward DECIMAL(10,2) DEFAULT 0,
  reward_type TEXT DEFAULT 'airtime',
  proof TEXT,
  proof_url TEXT,
  status TEXT DEFAULT 'pending',
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- 10. NOTIFICATIONS
CREATE TABLE IF NOT EXISTS notifications (
  id BIGSERIAL PRIMARY KEY,
  title TEXT NOT NULL,
  body TEXT,
  type TEXT DEFAULT 'general',
  target_phone TEXT,
  is_read BOOLEAN DEFAULT FALSE,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- 11. REFERRALS
CREATE TABLE IF NOT EXISTS referrals (
  id BIGSERIAL PRIMARY KEY,
  referrer_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  referred_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reward_amount DECIMAL(10,2) DEFAULT 500,
  status TEXT DEFAULT 'pending',
  created_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(referred_user_id)
);

CREATE INDEX IF NOT EXISTS idx_referrals_referrer ON referrals(referrer_user_id);
CREATE INDEX IF NOT EXISTS idx_referrals_status ON referrals(status);

-- 12. USER DEVICES
CREATE TABLE IF NOT EXISTS user_devices (
  id BIGSERIAL PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL,
  device_name TEXT,
  last_seen_at TIMESTAMPTZ DEFAULT NOW(),
  created_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(user_id, device_id)
);

CREATE INDEX IF NOT EXISTS idx_user_devices_user ON user_devices(user_id);

-- 13. LANDING ANALYTICS TABLES
CREATE TABLE IF NOT EXISTS acorn_hub_ds_analytics_daily_summary (
  day DATE PRIMARY KEY,
  views INTEGER DEFAULT 0,
  clicks INTEGER DEFAULT 0,
  downloads INTEGER DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS acorn_hub_ds_analytics_events (
  id BIGSERIAL PRIMARY KEY,
  event_type TEXT,
  event_location TEXT,
  session_id TEXT,
  referrer TEXT,
  metadata JSONB DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- 14. DATA TIPS TABLE
CREATE TABLE IF NOT EXISTS data_tips (
  id SERIAL PRIMARY KEY,
  tip TEXT NOT NULL,
  active BOOLEAN DEFAULT TRUE,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- 15. SEED DATA PLANS
INSERT INTO data_plans (data_id, network, plan_type, amount, size, validity) VALUES
  -- 9MOBILE
  (221, '9MOBILE', 'CORPORATE GIFTING', 150.0, '500.0 MB', '30 days'),
  (183, '9MOBILE', 'CORPORATE GIFTING', 300.0, '1.0 GB', '30 days'),
  (184, '9MOBILE', 'CORPORATE GIFTING', 450.0, '1.5 GB', '30 days'),
  (185, '9MOBILE', 'CORPORATE GIFTING', 600.0, '2.0 GB', '30 days'),
  (186, '9MOBILE', 'CORPORATE GIFTING', 900.0, '3.0 GB', '30 days'),
  (188, '9MOBILE', 'CORPORATE GIFTING', 1500.0, '5.0 GB', '30 days'),
  (189, '9MOBILE', 'CORPORATE GIFTING', 3000.0, '10.0 GB', '30 days'),
  (229, '9MOBILE', 'CORPORATE GIFTING', 6000.0, '20.0 GB', 'Monthly'),
  (265, '9MOBILE', 'CORPORATE GIFTING', 1200.0, '4.0 GB', '30 days'),
  -- AIRTEL
  (310, 'AIRTEL', 'SME', 55.0, '150.0 MB', '1 day'),
  (398, 'AIRTEL', 'SME', 114.0, '300.0 MB', '2 days'),
  (397, 'AIRTEL', 'SME', 214.0, '600.0 MB', '2 days'),
  (360, 'AIRTEL', 'SME', 314.0, '1.0 GB', '3 days'),
  (428, 'AIRTEL', 'SME', 355.0, '500.0 MB', '1 day'),
  (372, 'AIRTEL', 'SME', 514.0, '500.0 MB', '7 days'),
  (386, 'AIRTEL', 'SME', 514.0, '1.5 GB', '2 days'),
  (373, 'AIRTEL', 'SME', 814.0, '1.0 GB', '7 days'),
  (419, 'AIRTEL', 'SME', 550.0, '2.0 GB', '1 day'),
  (1014, 'AIRTEL', 'SME', 1014.0, '1.5 GB', '7 days'),
  (375, 'AIRTEL', 'SME', 1514.0, '2.0 GB', '30 days'),
  (388, 'AIRTEL', 'SME', 1514.0, '5.0 GB', '7 days'),
  (387, 'AIRTEL', 'SME', 614.0, '2.0 GB', '2 days'),
  (376, 'AIRTEL', 'SME', 765.0, '3.0 GB', '2 days'),
  (424, 'AIRTEL', 'SME', 2000.0, '3.0 GB', '30 days'),
  (377, 'AIRTEL', 'SME', 2514.0, '4.0 GB', '30 days'),
  (378, 'AIRTEL', 'SME', 3014.0, '8.0 GB', '30 days'),
  (379, 'AIRTEL', 'SME', 3014.0, '10.0 GB', '7 days'),
  (283, 'AIRTEL', 'SME', 4014.0, '10.0 GB', 'Monthly'),
  (380, 'AIRTEL', 'SME', 5014.0, '13.0 GB', '30 days'),
  (381, 'AIRTEL', 'SME', 6014.0, '18.0 GB', '7 days'),
  (382, 'AIRTEL', 'SME', 8014.0, '25.0 GB', '30 days'),
  (383, 'AIRTEL', 'SME', 10014.0, '35.0 GB', '30 days'),
  (384, 'AIRTEL', 'SME', 15014.0, '60.0 GB', '30 days'),
  (385, 'AIRTEL', 'CORPORATE GIFTING', 20014.0, '100.0 GB', '30 days'),
  -- GLO
  (225, 'GLO', 'CORPORATE GIFTING', 90.0, '200.0 MB', '14 days'),
  (203, 'GLO', 'CORPORATE GIFTING', 208.0, '500.0 MB', '30 days'),
  (286, 'GLO', 'SME', 187.0, '750.0 MB', '1 day'),
  (288, 'GLO', 'SME', 280.0, '1.5 GB', '1 day'),
  (390, 'GLO', 'CORPORATE GIFTING', 255.0, '1.0 GB', '3 days'),
  (289, 'GLO', 'SME', 468.0, '2.5 GB', '2 days'),
  (194, 'GLO', 'CORPORATE GIFTING', 415.0, '1.0 GB', '30 days'),
  (391, 'GLO', 'CORPORATE GIFTING', 765.0, '3.0 GB', '3 days'),
  (293, 'GLO', 'CORPORATE GIFTING', 294.0, '1.0 GB', '7 days'),
  (195, 'GLO', 'CORPORATE GIFTING', 830.0, '2.0 GB', '30 days'),
  (394, 'GLO', 'CORPORATE GIFTING', 882.0, '3.0 GB', '7 days'),
  (196, 'GLO', 'CORPORATE GIFTING', 1245.0, '3.0 GB', '30 days'),
  (392, 'GLO', 'CORPORATE GIFTING', 1275.0, '5.0 GB', '3 days'),
  (395, 'GLO', 'CORPORATE GIFTING', 1470.0, '5.0 GB', '7 days'),
  (290, 'GLO', 'SME', 1875.0, '10.0 GB', '7 days'),
  (197, 'GLO', 'CORPORATE GIFTING', 2075.0, '5.0 GB', '30 days'),
  (200, 'GLO', 'CORPORATE GIFTING', 4150.0, '10.0 GB', '30 days'),
  -- MTN
  (320, 'MTN', 'GIFTING', 98.0, '110.0 MB', '1 day'),
  (321, 'MTN', 'GIFTING', 74.0, '75.0 MB', '1 day'),
  (420, 'MTN', 'SME', 225.0, '1.0 GB', '1 day'),
  (366, 'MTN', 'GIFTING', 340.0, '500.0 MB', '1 day'),
  (344, 'MTN', 'GIFTING', 437.0, '750.0 MB', '3 days'),
  (345, 'MTN', 'SME', 500.0, '1.0 GB', '7 days'),
  (346, 'MTN', 'SME', 1000.0, '2.0 GB', '30 days'),
  (347, 'MTN', 'SME', 1500.0, '3.0 GB', '30 days'),
  (348, 'MTN', 'SME', 2500.0, '5.0 GB', '30 days'),
  (349, 'MTN', 'SME', 5000.0, '10.0 GB', '30 days')
ON CONFLICT (data_id) DO NOTHING;
