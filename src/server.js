require('dotenv').config({ path: '.env.local' }); // Load Neon local env variables
require('dotenv').config(); // Load fallback .env variables
const express = require('express');
const sharp = require('sharp');
const compression = require('compression');
const axios = require('axios');
const cors = require('cors');
const db = require('./db');
const neonServices = require('./neonServices');

const app = express();
const PORT = process.env.PORT || 3000;
// Task endpoints: /api/tasks, /api/tasks/all, /api/tasks/create, /admin/api/tasks/*

app.use(cors());
// Increase JSON body limit for proof uploads
app.use(express.json({ limit: '10mb' }));

// ============================================
// NEON POSTGRES (replaces Supabase client)
// ============================================
const supabase = db;

// ============================================
// FIREBASE ADMIN (for push notifications)
// ============================================
let admin = null;
try {
  const firebaseAdmin = require('firebase-admin');
  if (process.env.FIREBASE_PRIVATE_KEY && process.env.FIREBASE_CLIENT_EMAIL) {
    if (!firebaseAdmin.apps.length) {
      firebaseAdmin.initializeApp({
        credential: firebaseAdmin.credential.cert({
          projectId: process.env.FIREBASE_PROJECT_ID || 'acorn-data-saver-app',
          clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
          privateKey: process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n')
        })
      });
    }
    admin = firebaseAdmin;
    console.log('Firebase Admin initialized');
  } else {
    console.log('Firebase credentials not configured - push notifications disabled');
  }
} catch (e) {
  console.log('Firebase init failed:', e.message);
}

function generateReferralCode(phone) {
  const digits = (phone || '').replace(/[^0-9]/g, '');
  const shortDigits = digits.length > 6 ? digits.slice(-6) : digits;
  return 'DS' + shortDigits + Math.random().toString(36).substring(2, 5).toUpperCase();
}

async function ensureReferralCode(user, phone) {
  if (user.referral_code) return user.referral_code;
  const code = generateReferralCode(phone);
  await supabase.from('users').update({ referral_code: code }).eq('id', user.id);
  return code;
}

// DataStation API config
const DATASTATION_URL = process.env.DATASTATION_URL || 'https://datastationapi.com/api';
const DATASTATION_TOKEN = process.env.DATASTATION_TOKEN;

// Paystack config
const PAYSTACK_SECRET = process.env.PAYSTACK_SECRET;
const PAYSTACK_PUBLIC = process.env.PAYSTACK_PUBLIC;

// DataStation uses numeric network IDs
const NETWORK_IDS = { 'MTN': 1, 'GLO': 2, '9MOBILE': 3, 'AIRTEL': 4 };

// ============================================
// DATA PLANS API
// ============================================

// GET /api/plans?network=MTN
app.get('/api/plans', async (req, res) => {
  try {
    let query = supabase.from('data_plans').select('*').eq('active', true).order('amount', { ascending: true });
    if (req.query.network) {
      query = query.eq('network', req.query.network.toUpperCase());
    }
    const { data, error } = await query;
    if (error) return res.status(500).json({ error: error.message });
    // Override amount with selling_price for user-facing display
    const plans = (data || []).map(p => ({ ...p, amount: p.selling_price || p.amount }));
    res.json(plans);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/subscription-plans - public endpoint for mobile app to get subscription pricing
app.get('/api/subscription-plans', async (req, res) => {
  try {
    const { data: settings, error } = await supabase.from('app_settings').select('key, value');
    if (error) return res.status(500).json({ error: error.message });
    
    // Convert array to object
    const settingsObj = {};
    if (settings) {
      for (const s of settings) {
        settingsObj[s.key] = s.value;
      }
    }
    
    // Return subscription plans + Naira rate + multiplier from database
    res.json({
      naira_per_mb: parseFloat(settingsObj.naira_per_mb) || 1,
      savings_multiplier: parseFloat(settingsObj.savings_multiplier) || 1,
      premium: {
        price: parseInt(settingsObj.premium_price) || 500,
        duration: parseInt(settingsObj.premium_duration) || 7
      },
      professional: {
        price: parseInt(settingsObj.professional_price) || 1500,
        duration: parseInt(settingsObj.professional_duration) || 30
      },
      enterprise: {
        price: parseInt(settingsObj.enterprise_price) || 5000,
        duration: parseInt(settingsObj.enterprise_duration) || 30
      }
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ============================================
// USER API
// ============================================

// POST /api/register  { email, pin, name, phone, referral_code }
app.post('/api/register', async (req, res) => {
  const { phone, pin, name, email, referral_code } = req.body;
  if (!email || !pin || !phone) return res.status(400).json({ error: 'Phone number, email and PIN are required' });

  try {
    // Check if email already exists
    const { data: emailExists } = await supabase.from('users').select('id').eq('email', email).single();
    if (emailExists) return res.status(409).json({ error: 'Email already registered. Please login instead.' });

    // Check if phone already exists
    if (phone) {
      const { data: existing } = await supabase.from('users').select('id').eq('phone', phone).single();
      if (existing) return res.status(409).json({ error: 'Phone number already registered. Please login instead.' });
    }

    // Generate referral code for this user
    const digits = (phone || '').replace(/[^0-9]/g, '');
    const shortDigits = digits.length > 6 ? digits.slice(-6) : digits;
    const userReferralCode = 'DS' + shortDigits + Math.random().toString(36).substring(2, 5).toUpperCase();

    const row = { email, pin: pin || '0000', name: name || '', phone: phone || null, referral_code: userReferralCode };
    const { data, error } = await supabase.from('users').insert(row).select('id, name, phone, email, wallet_balance, subscription_plan, referral_code').single();
    if (error) return res.status(500).json({ error: error.message });

    // If referral code provided, apply referral (stored as pending, admin approves rewards)
    let referralMsg = '';
    let referralApplied = false;
    if (referral_code && data.id) {
      try {
        const normalizedCode = String(referral_code).trim().toUpperCase();
        const { data: referrer, error: refLookupErr } = await supabase
          .from('users')
          .select('id, phone, referral_code')
          .ilike('referral_code', normalizedCode)
          .maybeSingle();

        if (refLookupErr) {
          console.log('Referral lookup error:', refLookupErr.message);
        } else if (!referrer) {
          console.log('Referral code not found:', normalizedCode);
          referralMsg = ' Note: referral code was not recognized.';
        } else if (referrer.phone === phone) {
          console.log('Self-referral blocked for phone:', phone);
          referralMsg = ' Note: you cannot use your own referral code.';
        } else {
          const { data: settings } = await supabase.from('app_settings').select('value').eq('key', 'referral_reward_amount').single();
          const rewardAmount = settings ? parseInt(settings.value) : 500;

          const { error: insertErr } = await supabase.from('referrals').insert({
            referrer_user_id: referrer.id,
            referred_user_id: data.id,
            reward_amount: rewardAmount,
            status: 'pending'
          });

          if (insertErr) {
            console.log('Referral insert error:', insertErr.message);
            referralMsg = ' Note: referral could not be recorded.';
          } else {
            referralApplied = true;
            referralMsg = ' Referral recorded for ' + (referrer.phone || 'your referrer') + '. Reward pending admin approval.';
            console.log('Referral created: referrer', referrer.id, 'referred', data.id);
          }
        }
      } catch (refErr) {
        console.log('Referral apply failed:', refErr.message);
        referralMsg = ' Note: referral could not be recorded.';
      }
    }

    // Welcome notification for new users (phone-targeted only)
    try {
      await supabase.from('notifications').insert({
        title: 'Welcome to DataSaver',
        body: 'Subscribe to a plan to start saving data and enjoy all features.',
        type: 'reminder',
        target_phone: phone
      });
    } catch (welcomeErr) {
      console.log('Welcome notification failed:', welcomeErr.message);
    }

    res.json({ success: true, user_id: data.id, name: data.name, phone: data.phone, email: data.email, wallet_balance: data.wallet_balance, subscription_plan: data.subscription_plan || 'none', referral_code: data.referral_code, referral_applied: referralApplied, message: 'Account created' + referralMsg });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/fcm-token  { phone, fcm_token }
// Register FCM token for push notifications
app.post('/api/fcm-token', async (req, res) => {
  const { phone, fcm_token } = req.body;
  if (!phone || !fcm_token) return res.status(400).json({ error: 'Phone and fcm_token required' });

  try {
    const { error } = await supabase.from('users').update({ fcm_token }).eq('phone', phone);
    if (error) return res.status(500).json({ error: error.message });
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/login  { email, pin } or { phone, pin }
app.post('/api/login', async (req, res) => {
  const { phone, email, pin } = req.body;
  if ((!phone && !email) || !pin) return res.status(400).json({ error: 'Email/phone and PIN required' });

  try {
    let query = supabase.from('users').select('id, name, phone, email, pin, wallet_balance, subscription_plan, subscription_expires_at, referral_code');
    if (email) {
      // Try email first, then fall back to treating it as phone
      const { data: emailUser } = await query.eq('email', email).single();
      if (emailUser) {
        if (emailUser.pin !== pin) return res.status(401).json({ error: 'Incorrect PIN' });
        return res.json({ success: true, user_id: emailUser.id, name: emailUser.name, phone: emailUser.phone, email: emailUser.email, wallet_balance: emailUser.wallet_balance, subscription_plan: emailUser.subscription_plan || 'none', referral_code: emailUser.referral_code || '', message: 'Login successful' });
      }
      // Email not found, try as phone number
      const { data: phoneUser } = await supabase.from('users').select('id, name, phone, email, pin, wallet_balance, subscription_plan, subscription_expires_at, referral_code').eq('phone', email).single();
      if (phoneUser) {
        if (phoneUser.pin !== pin) return res.status(401).json({ error: 'Incorrect PIN' });
        return res.json({ success: true, user_id: phoneUser.id, name: phoneUser.name, phone: phoneUser.phone, email: phoneUser.email, wallet_balance: phoneUser.wallet_balance, subscription_plan: phoneUser.subscription_plan || 'none', referral_code: phoneUser.referral_code || '', message: 'Login successful' });
      }
      return res.status(404).json({ error: 'Account not found. Please sign up first.' });
    } else {
      query = query.eq('phone', phone);
      const { data: user, error } = await query.single();
      if (error || !user) return res.status(404).json({ error: 'Account not found. Please sign up first.' });
      if (user.pin !== pin) return res.status(401).json({ error: 'Incorrect PIN' });
      res.json({ success: true, user_id: user.id, name: user.name, phone: user.phone, email: user.email, wallet_balance: user.wallet_balance, subscription_plan: user.subscription_plan || 'none', referral_code: user.referral_code || '', message: 'Login successful' });
    }
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/user/update  { phone, name, email, new_phone, photo_base64 }
app.post('/api/user/update', async (req, res) => {
  const { phone, name, email, new_phone, photo_base64 } = req.body;
  if (!phone) return res.status(400).json({ error: 'phone required' });
  try {
    const updates = {};
    if (name !== undefined && name !== null) updates.name = name;
    if (email !== undefined && email !== null) updates.email = email;
    if (new_phone) updates.phone = new_phone;
    if (photo_base64) updates.photo_base64 = photo_base64;
    if (Object.keys(updates).length === 0) return res.json({ success: true, message: 'Nothing to update' });
    const { data, error } = await supabase.from('users').update(updates).eq('phone', phone).select();
    if (error) return res.status(500).json({ error: error.message });
    if (!data || data.length === 0) return res.status(404).json({ error: 'User not found with phone: ' + phone });
    res.json({ success: true, message: 'Profile updated' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/user/delete  { phone, pin }
app.post('/api/user/delete', async (req, res) => {
  const { phone, pin } = req.body;
  if (!phone || !pin) return res.status(400).json({ error: 'phone and pin required' });
  try {
    const { data: user, error: findErr } = await supabase.from('users').select('id, pin').eq('phone', phone).single();
    if (findErr || !user) return res.status(404).json({ error: 'User not found' });
    if (String(user.pin || '') !== String(pin)) {
      return res.status(401).json({ error: 'Incorrect PIN' });
    }
    const { error: delErr } = await supabase.from('users').delete().eq('id', user.id);
    if (delErr) return res.status(500).json({ error: delErr.message });
    res.json({ success: true, message: 'Account deleted permanently' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/savings/sync  { phone, saved_bytes, blocked_requests, ad_bytes, bg_bytes }
// Records each sync to activity log for permanent record
app.post('/api/savings/sync', async (req, res) => {
  const { phone, saved_bytes, blocked_requests, ad_bytes, bg_bytes } = req.body;
  console.log('SAVINGS SYNC:', { phone, saved_bytes, blocked_requests });
  if (!phone) return res.status(400).json({ error: 'phone required' });
  try {
    // Get user ID
    const { data: user, error: userErr } = await supabase.from('users').select('id').eq('phone', phone).single();
    if (userErr || !user) {
      console.log('SAVINGS SYNC ERROR: User not found', phone);
      return res.status(404).json({ error: 'User not found' });
    }

    const incomingSaved = saved_bytes || 0;
    const incomingBlocked = blocked_requests || 0;

    // Fetch dynamic Naira per MB rate from app_settings (default: ₦1/MB)
    const { data: rateRow } = await supabase.from('app_settings').select('value').eq('key', 'naira_per_mb').single();
    const nairaPerMb = parseFloat(rateRow?.value) || 1;
    const savedNaira = (incomingSaved / (1024 * 1024)) * nairaPerMb;
    
    // Record to ACTIVITY LOG - this is the permanent record
    const { data: logData, error: logError } = await supabase.from('savings_activity_log').insert({
      user_id: user.id,
      phone: phone,
      saved_bytes: incomingSaved,
      blocked_requests: incomingBlocked,
      saved_naira: savedNaira
    });
    
    if (logError) {
      console.log('SAVINGS SYNC ERROR: Activity log insert failed', logError);
    } else {
      console.log('SAVINGS SYNC SUCCESS: Activity log recorded', { phone, saved_bytes: incomingSaved, blocked: incomingBlocked });
      neonServices.publishRealtimeEvent(`savings:${phone}`, 'sync', {
        phone,
        saved_bytes: incomingSaved,
        blocked_requests: incomingBlocked,
        saved_naira: savedNaira,
      }).catch(() => {});
    }
    
    // Also save to daily history for backward compatibility
    const today = new Date().toISOString().split('T')[0];
    const { data: existing } = await supabase.from('savings_history')
      .select('id, saved_bytes, blocked_requests').eq('user_id', user.id).eq('date', today).single();
    
    const existingSaved = existing ? (existing.saved_bytes || 0) : 0;
    const existingBlocked = existing ? (existing.blocked_requests || 0) : 0;
    
    let savedDelta = 0;
    let blockedDelta = 0;
    if (incomingSaved > existingSaved) savedDelta = incomingSaved - existingSaved;
    if (incomingBlocked > existingBlocked) blockedDelta = incomingBlocked - existingBlocked;
    
    if (existing) {
      const newSaved = (existing.saved_bytes || 0) + savedDelta;
      const newBlocked = (existing.blocked_requests || 0) + blockedDelta;
      await supabase.from('savings_history').update({
        saved_bytes: newSaved,
        blocked_requests: newBlocked
      }).eq('id', existing.id);
    } else {
      await supabase.from('savings_history').insert({
        user_id: user.id, date: today,
        saved_bytes: incomingSaved,
        blocked_requests: incomingBlocked
      });
    }
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/savings/:phone  — get savings history FROM ACTIVITY LOG (aggregated in SQL, WAT timezone)
app.get('/api/savings/:phone', async (req, res) => {
  try {
    // Get user ID
    const { data: user } = await supabase.from('users').select('id').eq('phone', req.params.phone).single();
    if (!user) return res.status(404).json({ error: 'User not found' });

    const { data: settingsRows } = await supabase.from('app_settings').select('key, value').in('key', ['naira_per_mb', 'savings_multiplier']);
    const cfgMap = {};
    if (settingsRows) for (const r of settingsRows) cfgMap[r.key] = r.value;
    const nairaPerMb = parseFloat(cfgMap.naira_per_mb) || 1;
    const mult = Math.max(0.1, parseFloat(cfgMap.savings_multiplier) || 1);

    const totalsRes = await db.query(
      `SELECT
         COALESCE(SUM(saved_bytes), 0)::bigint AS total_saved,
         COALESCE(SUM(blocked_requests), 0)::bigint AS total_blocked,
         COALESCE(SUM(saved_bytes) FILTER (WHERE (created_at AT TIME ZONE 'Africa/Lagos')::date >= (NOW() AT TIME ZONE 'Africa/Lagos')::date), 0)::bigint AS today_saved,
         COALESCE(SUM(blocked_requests) FILTER (WHERE (created_at AT TIME ZONE 'Africa/Lagos')::date >= (NOW() AT TIME ZONE 'Africa/Lagos')::date), 0)::bigint AS today_blocked,
         COALESCE(SUM(saved_bytes) FILTER (WHERE (created_at AT TIME ZONE 'Africa/Lagos')::date >= ((NOW() AT TIME ZONE 'Africa/Lagos')::date - 7)), 0)::bigint AS week_saved,
         COALESCE(SUM(blocked_requests) FILTER (WHERE (created_at AT TIME ZONE 'Africa/Lagos')::date >= ((NOW() AT TIME ZONE 'Africa/Lagos')::date - 7)), 0)::bigint AS week_blocked,
         COALESCE(SUM(saved_bytes) FILTER (WHERE (created_at AT TIME ZONE 'Africa/Lagos')::date >= ((NOW() AT TIME ZONE 'Africa/Lagos')::date - 30)), 0)::bigint AS month_saved,
         COALESCE(SUM(blocked_requests) FILTER (WHERE (created_at AT TIME ZONE 'Africa/Lagos')::date >= ((NOW() AT TIME ZONE 'Africa/Lagos')::date - 30)), 0)::bigint AS month_blocked
       FROM savings_activity_log
       WHERE user_id = $1`,
      [user.id]
    );
    const t = totalsRes.rows[0] || {};
    const totalSaved = Math.round(Number(t.total_saved || 0) * mult);
    const totalBlocked = Math.round(Number(t.total_blocked || 0) * mult);
    const todaySaved = Math.round(Number(t.today_saved || 0) * mult);
    const todayBlocked = Math.round(Number(t.today_blocked || 0) * mult);
    const weekSaved = Math.round(Number(t.week_saved || 0) * mult);
    const weekBlocked = Math.round(Number(t.week_blocked || 0) * mult);
    const monthSaved = Math.round(Number(t.month_saved || 0) * mult);
    const monthBlocked = Math.round(Number(t.month_blocked || 0) * mult);

    const dailyRes = await db.query(
      `SELECT
         TO_CHAR((created_at AT TIME ZONE 'Africa/Lagos')::date, 'YYYY-MM-DD') AS date,
         COALESCE(SUM(saved_bytes), 0)::bigint AS saved_bytes,
         COALESCE(SUM(blocked_requests), 0)::bigint AS blocked_requests
       FROM savings_activity_log
       WHERE user_id = $1
       GROUP BY 1
       ORDER BY 1 DESC
       LIMIT 30`,
      [user.id]
    );

    const toNaira = (bytes) => Math.round(((bytes / (1024 * 1024)) * nairaPerMb) * 100) / 100;
    const history = dailyRes.rows.map((r) => {
      const sb = Math.round(Number(r.saved_bytes || 0) * mult);
      return {
        date: r.date,
        saved_bytes: sb,
        blocked_requests: Math.round(Number(r.blocked_requests || 0) * mult),
        saved_naira: toNaira(sb),
      };
    });

    res.json({
      naira_per_mb: nairaPerMb,
      savings_multiplier: mult,
      total_saved: totalSaved,
      total_blocked: totalBlocked,
      total_saved_naira: toNaira(totalSaved),
      today: { saved: todaySaved, blocked: todayBlocked, saved_naira: toNaira(todaySaved) },
      week: { saved: weekSaved, blocked: weekBlocked, saved_naira: toNaira(weekSaved) },
      month: { saved: monthSaved, blocked: monthBlocked, saved_naira: toNaira(monthSaved) },
      history
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/savings/activity/:phone  — get activity log
app.get('/api/savings/activity/:phone', async (req, res) => {
  try {
    const { data: user } = await supabase.from('users').select('id').eq('phone', req.params.phone).single();
    if (!user) return res.status(404).json({ error: 'User not found' });

    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 1000);

    // Fetch activity log - most recent first
    const { data: logs } = await supabase.from('savings_activity_log')
      .select('id, saved_bytes, blocked_requests, saved_naira, created_at')
      .eq('user_id', user.id)
      .order('created_at', { ascending: false })
      .limit(limit);

    res.json({ activity: logs || [] });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/user/:phone
app.get('/api/user/:phone', async (req, res) => {
  try {
    const { data, error } = await supabase.from('users')
      .select('id, phone, name, email, wallet_balance, subscription_plan, subscription_expires_at, created_at, photo_base64')
      .eq('phone', req.params.phone)
      .single();
    if (error) return res.status(404).json({ error: 'User not found' });
    // Check if subscription expired
    if (data.subscription_plan && data.subscription_plan !== 'none' && data.subscription_expires_at) {
      if (new Date(data.subscription_expires_at) < new Date()) {
        await supabase.from('users').update({ subscription_plan: 'none', subscription_expires_at: null }).eq('id', data.id);
        data.subscription_plan = 'none';
        data.subscription_expires_at = null;
      }
    }
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ============================================
// BUY DATA
// ============================================

// POST /api/buy-data  { phone, network, data_plan_id, user_id }
app.post('/api/buy-data', async (req, res) => {
  const { phone, network, data_plan_id, user_id } = req.body;
  if (!phone || !data_plan_id) return res.status(400).json({ error: 'phone and data_plan_id required' });

  try {
    // Get plan details
    const { data: plan, error: planErr } = await supabase.from('data_plans')
      .select('*').eq('data_id', data_plan_id).single();
    if (planErr || !plan) return res.status(404).json({ error: 'Plan not found' });

    // Resolve user
    let userId = user_id || null;
    let walletBal = 0;
    if (!userId && phone) {
      const { data: u } = await supabase.from('users').select('id, wallet_balance').eq('phone', phone).single();
      if (u) { userId = u.id; walletBal = parseFloat(u.wallet_balance || 0); }
    } else if (userId) {
      const { data: u } = await supabase.from('users').select('id, wallet_balance').eq('id', userId).single();
      if (u) walletBal = parseFloat(u.wallet_balance || 0);
    }

    // Check wallet balance
    if (walletBal < parseFloat(plan.selling_price || plan.amount)) {
      return res.status(400).json({ success: false, error: 'Insufficient wallet balance. You have \u20a6' + walletBal.toFixed(0) + ' but need \u20a6' + (plan.selling_price || plan.amount) });
    }

    // Create pending transaction
    const { data: txn, error: txnErr } = await supabase.from('transactions')
      .insert({
        user_id: userId,
        type: 'data',
        network: plan.network,
        phone,
        amount: plan.selling_price || plan.amount,
        plan_size: plan.size,
        status: 'pending'
      })
      .select('id')
      .single();
    if (txnErr) return res.status(500).json({ error: txnErr.message });

    // Call DataStation API
    try {
      const networkId = NETWORK_IDS[plan.network] || 1;
      const apiRes = await axios.post(DATASTATION_URL + '/data/', {
        network: networkId,
        mobile_number: phone,
        plan: plan.data_id,
        Ported_number: true
      }, {
        headers: {
          'Authorization': 'Token ' + DATASTATION_TOKEN,
          'Content-Type': 'application/json'
        }
      });

      // Debit wallet
      const chargeAmount = parseFloat(plan.selling_price || plan.amount);
      await supabase.from('users').update({ wallet_balance: walletBal - chargeAmount }).eq('id', userId);
      await supabase.from('wallet_transactions').insert({ user_id: userId, type: 'debit', amount: chargeAmount, description: plan.size + ' ' + plan.network + ' data' });

      // Update transaction
      await supabase.from('transactions')
        .update({ status: 'success', api_response: JSON.stringify(apiRes.data) })
        .eq('id', txn.id);

      // Send notification for successful purchase
      try {
        await supabase.from('notifications').insert({
          title: 'Data Purchased',
          body: plan.size + ' ' + plan.network + ' data sent to ' + phone,
          type: 'data',
          target_phone: phone
        });
      } catch (nfe) { console.log('Notif error:', nfe.message); }

      res.json({ success: true, transaction_id: txn.id, message: plan.size + ' data sent to ' + phone, api: apiRes.data, wallet_balance: walletBal - chargeAmount });
    } catch (apiErr) {
      const errMsg = apiErr.response ? JSON.stringify(apiErr.response.data) : apiErr.message;
      await supabase.from('transactions')
        .update({ status: 'failed', api_response: errMsg })
        .eq('id', txn.id);
      res.status(502).json({ success: false, transaction_id: txn.id, error: 'API call failed', detail: errMsg });
    }
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ============================================
// BUY AIRTIME
// ============================================

// POST /api/buy-airtime  { phone, network, amount, user_id }
app.post('/api/buy-airtime', async (req, res) => {
  const { phone, network, amount, user_id } = req.body;
  if (!phone || !network || !amount) return res.status(400).json({ error: 'phone, network, amount required' });

  try {
    // Resolve user
    let userId = user_id || null;
    let walletBal = 0;
    if (!userId && phone) {
      const { data: u } = await supabase.from('users').select('id, wallet_balance').eq('phone', phone).single();
      if (u) { userId = u.id; walletBal = parseFloat(u.wallet_balance || 0); }
    } else if (userId) {
      const { data: u } = await supabase.from('users').select('id, wallet_balance').eq('id', userId).single();
      if (u) walletBal = parseFloat(u.wallet_balance || 0);
    }

    // Check wallet balance
    if (walletBal < parseFloat(amount)) {
      return res.status(400).json({ success: false, error: 'Insufficient wallet balance. You have \u20a6' + walletBal.toFixed(0) + ' but need \u20a6' + amount });
    }

    // Create pending transaction
    const { data: txn, error: txnErr } = await supabase.from('transactions')
      .insert({
        user_id: userId,
        type: 'airtime',
        network,
        phone,
        amount: parseFloat(amount),
        status: 'pending'
      })
      .select('id')
      .single();
    if (txnErr) return res.status(500).json({ error: txnErr.message });

    // Call DataStation API
    try {
      const networkId = NETWORK_IDS[network] || 1;
      const apiRes = await axios.post(DATASTATION_URL + '/topup/', {
        network: networkId,
        mobile_number: phone,
        amount: parseInt(amount),
        Ported_number: true,
        airtime_type: 'VTU'
      }, {
        headers: {
          'Authorization': 'Token ' + DATASTATION_TOKEN,
          'Content-Type': 'application/json'
        }
      });

      // Debit wallet
      await supabase.from('users').update({ wallet_balance: walletBal - parseFloat(amount) }).eq('id', userId);
      await supabase.from('wallet_transactions').insert({ user_id: userId, type: 'debit', amount: parseFloat(amount), description: '\u20a6' + amount + ' ' + network + ' airtime' });

      await supabase.from('transactions')
        .update({ status: 'success', api_response: JSON.stringify(apiRes.data) })
        .eq('id', txn.id);

      // Send notification for successful purchase
      try {
        await supabase.from('notifications').insert({
          title: 'Airtime Purchased',
          body: '₦' + amount + ' ' + network + ' airtime sent to ' + phone,
          type: 'airtime',
          target_phone: phone
        });
      } catch (nfe) { console.log('Notif error:', nfe.message); }

      res.json({ success: true, transaction_id: txn.id, message: '₦' + amount + ' airtime sent to ' + phone, api: apiRes.data, wallet_balance: walletBal - parseFloat(amount) });
    } catch (apiErr) {
      const errMsg = apiErr.response ? JSON.stringify(apiErr.response.data) : apiErr.message;
      await supabase.from('transactions')
        .update({ status: 'failed', api_response: errMsg })
        .eq('id', txn.id);
      res.status(502).json({ success: false, transaction_id: txn.id, error: 'API call failed', detail: errMsg });
    }
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ============================================
// TRANSACTION HISTORY
// ============================================

// GET /api/transactions/:phone
app.get('/api/transactions/:phone', async (req, res) => {
  try {
    const { data: user } = await supabase.from('users').select('id, wallet_balance').eq('phone', req.params.phone).single();
    if (!user) return res.json([]);

    const { data, error } = await supabase.from('transactions')
      .select('*')
      .eq('user_id', user.id)
      .order('created_at', { ascending: false })
      .limit(50);
    if (error) return res.status(500).json({ error: error.message });
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ============================================
// SUBSCRIPTIONS
// ============================================

// Device limits per plan (not admin-configurable)
const PLAN_DEVICES = { premium: 1, professional: 2, enterprise: 5 };

// Fetch subscription pricing from admin settings (app_settings), with fallback to defaults
async function getSubscriptionPricing() {
  const defaults = {
    premium:      { price: 500,  duration: 7,  devices: 1 },
    professional: { price: 1500, duration: 30, devices: 2 },
    enterprise:   { price: 5000, duration: 30, devices: 5 }
  };
  try {
    const { data: settings } = await supabase.from('app_settings').select('key, value');
    const s = {};
    if (settings) for (const row of settings) s[row.key] = row.value;
    return {
      premium:      { price: parseInt(s.premium_price) || defaults.premium.price, duration: parseInt(s.premium_duration) || defaults.premium.duration, devices: 1 },
      professional: { price: parseInt(s.professional_price) || defaults.professional.price, duration: parseInt(s.professional_duration) || defaults.professional.duration, devices: 2 },
      enterprise:   { price: parseInt(s.enterprise_price) || defaults.enterprise.price, duration: parseInt(s.enterprise_duration) || defaults.enterprise.duration, devices: 5 }
    };
  } catch (e) {
    return defaults;
  }
}

// POST /api/subscribe  { phone, plan }
app.post('/api/subscribe', async (req, res) => {
  const { phone, plan } = req.body;
  if (!phone || !plan) return res.status(400).json({ error: 'phone and plan required' });
  const pricing = await getSubscriptionPricing();
  const cfg = pricing[plan];
  if (!cfg) return res.status(400).json({ error: 'Invalid plan. Choose premium, professional, or enterprise' });

  try {
    const { data: user } = await supabase.from('users').select('id, wallet_balance, subscription_plan').eq('phone', phone).single();
    if (!user) return res.status(404).json({ error: 'User not found' });

    const bal = parseFloat(user.wallet_balance || 0);
    if (bal < cfg.price) {
      return res.status(400).json({ success: false, error: 'Insufficient wallet balance. You have \u20a6' + bal.toFixed(0) + ' but need \u20a6' + cfg.price });
    }

    const durationMs = cfg.duration * 24 * 60 * 60 * 1000;
    const durationLabel = cfg.duration + ' days';
    const expiresAt = new Date(Date.now() + durationMs).toISOString();
    const newBal = bal - cfg.price;

    // Update user
    await supabase.from('users').update({ subscription_plan: plan, subscription_expires_at: expiresAt, wallet_balance: newBal }).eq('id', user.id);

    // Log subscription
    await supabase.from('subscriptions').insert({ user_id: user.id, plan, amount: cfg.price, duration: durationLabel, expires_at: expiresAt });

    // Log wallet debit
    await supabase.from('wallet_transactions').insert({ user_id: user.id, type: 'debit', amount: cfg.price, description: plan.charAt(0).toUpperCase() + plan.slice(1) + ' subscription (' + durationLabel + ')' });
    
    // Send notification for subscription
    try {
      await supabase.from('notifications').insert({
        title: 'Subscription Activated',
        body: 'You have subscribed to the ' + plan.charAt(0).toUpperCase() + plan.slice(1) + ' plan for ' + durationLabel,
        type: 'subscription',
        target_phone: phone
      });
    } catch (nfe) { console.log('Notif error:', nfe.message); }
    
    res.json({ success: true, plan, expires_at: expiresAt, wallet_balance: newBal, message: 'Subscribed to ' + plan.charAt(0).toUpperCase() + plan.slice(1) + ' plan' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/google-play/subscribe  { phone, plan, product_id, purchase_token, order_id }
app.post('/api/google-play/subscribe', async (req, res) => {
  const { phone, plan, product_id, purchase_token, order_id } = req.body;
  if (!phone || !plan || !purchase_token) {
    return res.status(400).json({ error: 'phone, plan, and purchase_token required' });
  }
  const pricing = await getSubscriptionPricing();
  const cfg = pricing[plan];
  if (!cfg) return res.status(400).json({ error: 'Invalid plan' });

  try {
    const { data: user } = await supabase.from('users').select('id').eq('phone', phone).single();
    if (!user) return res.status(404).json({ error: 'User not found' });

    const durationMs = cfg.duration * 24 * 60 * 60 * 1000;
    const expiresAt = new Date(Date.now() + durationMs).toISOString();

    await supabase.from('users').update({
      subscription_plan: plan,
      subscription_expires_at: expiresAt
    }).eq('id', user.id);

    await supabase.from('subscriptions').insert({
      user_id: user.id,
      plan,
      amount: cfg.price,
      status: 'active',
      expires_at: expiresAt
    });

    try {
      await supabase.from('notifications').insert({
        title: 'Subscription Activated',
        body: 'Your ' + plan.charAt(0).toUpperCase() + plan.slice(1) + ' plan is active via Google Play (' + (order_id || product_id || plan) + ')',
        type: 'subscription',
        target_phone: phone
      });
    } catch (nfe) {}

    res.json({ success: true, plan, expires_at: expiresAt, message: 'Subscribed to ' + plan.charAt(0).toUpperCase() + plan.slice(1) + ' plan via Google Play' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/subscription/:phone
app.get('/api/subscription/:phone', async (req, res) => {
  try {
    const { data: user } = await supabase.from('users').select('id, subscription_plan, subscription_expires_at').eq('phone', req.params.phone).single();
    if (!user) return res.status(404).json({ error: 'User not found' });
    // Check expiry
    let plan = user.subscription_plan || 'none';
    let expires = user.subscription_expires_at;
    if (plan !== 'none' && expires && new Date(expires) < new Date()) {
      await supabase.from('users').update({ subscription_plan: 'none', subscription_expires_at: null }).eq('id', user.id);
      plan = 'none';
      expires = null;
    }
    res.json({ plan, expires_at: expires });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ============================================
// WALLET + PAYSTACK
// ============================================

// POST /api/wallet/initialize  { phone, amount, email }
app.post('/api/wallet/initialize', async (req, res) => {
  const { phone, amount, email } = req.body;
  if (!amount) return res.status(400).json({ error: 'amount required' });
  if (!email && !phone) return res.status(400).json({ error: 'email or phone required' });

  let payEmail = email;
  let payPhone = phone;
  if (!payEmail && payPhone) {
    const { data: u } = await supabase.from('users').select('email, phone').eq('phone', payPhone).single();
    if (u && u.email) payEmail = u.email;
  }
  if (!payEmail) return res.status(400).json({ error: 'Email is required for payment. Please update your profile.' });

  try {
    const paystackRes = await axios.post('https://api.paystack.co/transaction/initialize', {
      email: payEmail,
      amount: Math.round(parseFloat(amount) * 100),
      currency: 'NGN',
      metadata: { phone: payPhone || '', email: payEmail, type: 'wallet_topup' },
      callback_url: 'https://datasaver-server.onrender.com/api/wallet/callback'
    }, {
      headers: { 'Authorization': 'Bearer ' + PAYSTACK_SECRET, 'Content-Type': 'application/json' }
    });
    const ref = paystackRes.data.data.reference;

    // Save pending wallet transaction immediately
    let user = null;
    if (payPhone) { const { data: u } = await supabase.from('users').select('id').eq('phone', payPhone).single(); user = u; }
    if (!user && payEmail) { const { data: u } = await supabase.from('users').select('id').eq('email', payEmail).single(); user = u; }
    if (user) {
      await supabase.from('wallet_transactions').insert({ user_id: user.id, type: 'credit', amount: parseFloat(amount), status: 'pending', description: 'Wallet top-up (ref: ' + ref + ')' });
    }

    res.json({ success: true, authorization_url: paystackRes.data.data.authorization_url, reference: ref });
  } catch (e) {
    const msg = e.response ? JSON.stringify(e.response.data) : e.message;
    res.status(500).json({ error: 'Paystack init failed: ' + msg });
  }
});

// Helper: credit wallet and update pending transaction to success
async function creditWallet(ref, amount, phone, email) {
  let user = null;
  if (phone) { const { data: u } = await supabase.from('users').select('id, wallet_balance, phone').eq('phone', phone).single(); user = u; }
  if (!user && email) { const { data: u } = await supabase.from('users').select('id, wallet_balance, phone').eq('email', email).single(); user = u; }
  if (!user) return null;

  // Check if already credited (prevent double credit)
  const { data: existing } = await supabase.from('wallet_transactions').select('id, status').ilike('description', '%' + ref + '%').single();
  if (existing && existing.status === 'success') return user;

  // Update pending record to success, or insert if missing
  if (existing) {
    await supabase.from('wallet_transactions').update({ status: 'success' }).eq('id', existing.id);
  } else {
    await supabase.from('wallet_transactions').insert({ user_id: user.id, type: 'credit', amount, status: 'success', description: 'Paystack top-up (ref: ' + ref + ')' });
  }

  const newBal = parseFloat(user.wallet_balance || 0) + amount;
  await supabase.from('users').update({ wallet_balance: newBal }).eq('id', user.id);

  // Send notification for successful deposit (only on first credit)
  try {
    if (user.phone) {
      await supabase.from('notifications').insert({
        title: 'Wallet Credited',
        body: '\u20a6' + amount + ' has been added to your wallet',
        type: 'wallet',
        target_phone: user.phone
      });
    }
  } catch (nfe) { console.log('Notif error:', nfe.message); }

  return { ...user, wallet_balance: newBal };
}

// Helper: mark pending transaction as failed
async function failWalletTxn(ref) {
  const { data: existing } = await supabase.from('wallet_transactions').select('id').ilike('description', '%' + ref + '%').single();
  if (existing) await supabase.from('wallet_transactions').update({ status: 'failed' }).eq('id', existing.id);
}

// GET /api/wallet/callback?reference=xxx (Paystack redirects here)
app.get('/api/wallet/callback', async (req, res) => {
  const ref = req.query.reference || req.query.trxref;
  if (!ref) return res.send('<h2>Missing reference</h2>');
  try {
    const verify = await axios.get('https://api.paystack.co/transaction/verify/' + ref, {
      headers: { 'Authorization': 'Bearer ' + PAYSTACK_SECRET }
    });
    const txn = verify.data.data;
    if (txn.status === 'success') {
      const amount = txn.amount / 100;
      await creditWallet(ref, amount, txn.metadata.phone, txn.metadata.email);
      res.send('<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{font-family:sans-serif;text-align:center;padding:40px;background:#f0f4f8}h1{color:#43A047}p{color:#333;font-size:18px}</style></head><body><h1>Payment Successful!</h1><p>\u20a6' + amount + ' has been added to your wallet.</p><p>You can close this page and return to the app.</p></body></html>');
    } else {
      await failWalletTxn(ref);
      res.send('<h2>Payment not successful: ' + txn.status + '</h2>');
    }
  } catch (e) {
    res.send('<h2>Verification failed</h2><p>' + e.message + '</p>');
  }
});

// POST /api/wallet/webhook (Paystack sends payment events here)
app.post('/api/wallet/webhook', async (req, res) => {
  const crypto = require('crypto');
  const hash = crypto.createHmac('sha512', PAYSTACK_SECRET).update(JSON.stringify(req.body)).digest('hex');
  if (hash !== req.headers['x-paystack-signature']) return res.sendStatus(400);

  const event = req.body;
  if (event.event === 'charge.success') {
    const txn = event.data;
    try {
      const result = await creditWallet(txn.reference, txn.amount / 100, txn.metadata && txn.metadata.phone, txn.metadata && txn.metadata.email);
      console.log('Webhook: credited ref', txn.reference, result ? 'OK' : 'user not found');
    } catch (e) {
      console.log('Webhook error:', e.message);
    }
  }
  res.sendStatus(200);
});

// POST /api/wallet/verify  { reference }
app.post('/api/wallet/verify', async (req, res) => {
  const { reference } = req.body;
  if (!reference) return res.status(400).json({ error: 'reference required' });
  try {
    const verify = await axios.get('https://api.paystack.co/transaction/verify/' + reference, {
      headers: { 'Authorization': 'Bearer ' + PAYSTACK_SECRET }
    });
    const txn = verify.data.data;
    if (txn.status === 'success') {
      const result = await creditWallet(reference, txn.amount / 100, txn.metadata.phone, txn.metadata.email);
      if (result) return res.json({ success: true, balance: result.wallet_balance });
      return res.status(404).json({ error: 'User not found' });
    }
    await failWalletTxn(reference);
    res.json({ success: false, status: txn.status });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/wallet/transactions/:phone — all wallet transactions
app.get('/api/wallet/transactions/:phone', async (req, res) => {
  try {
    const { data: user } = await supabase.from('users').select('id').eq('phone', req.params.phone).single();
    if (!user) return res.json([]);
    const { data, error } = await supabase.from('wallet_transactions')
      .select('*').eq('user_id', user.id).order('created_at', { ascending: false }).limit(50);
    if (error) return res.status(500).json({ error: error.message });
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/wallet/topup  { phone, amount } (manual/admin topup)
app.post('/api/wallet/topup', async (req, res) => {
  const { phone, amount } = req.body;
  if (!phone || !amount) return res.status(400).json({ error: 'phone and amount required' });
  try {
    const { data: user } = await supabase.from('users').select('id, wallet_balance').eq('phone', phone).single();
    if (!user) return res.status(404).json({ error: 'User not found' });
    const newBal = parseFloat(user.wallet_balance || 0) + parseFloat(amount);
    await supabase.from('users').update({ wallet_balance: newBal }).eq('id', user.id);
    await supabase.from('wallet_transactions').insert({ user_id: user.id, type: 'credit', amount: parseFloat(amount), description: 'Wallet top-up' });
    
    // Send notification for wallet top-up
    try {
      await supabase.from('notifications').insert({
        title: 'Wallet Credited',
        body: '₦' + amount + ' has been added to your wallet',
        type: 'wallet',
        target_phone: phone
      });
    } catch (nfe) { console.log('Notif error:', nfe.message); }
    
    res.json({ success: true, balance: newBal });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ============================================
// TASKS & EARN
// ============================================

// TASKS & EARN
app.post('/api/tasks/submit', async (req, res) => {
  const { phone, task_id, proof_base64 } = req.body;
  if (!phone || !task_id) return res.status(400).json({ error: 'phone and task_id required' });
  try {
    const { data: user } = await supabase.from('users').select('id').eq('phone', phone).single();
    if (!user) return res.status(404).json({ error: 'User not found' });
    const { data: task } = await supabase.from('tasks').select('*').eq('id', task_id).single();
    if (!task) return res.status(404).json({ error: 'Task not found' });
    // Check if already submitted
    const { data: existing } = await supabase.from('task_submissions').select('id').eq('user_id', user.id).eq('task_id', task_id).single();
    if (existing) return res.status(409).json({ error: 'You already submitted this task' });

    // Upload proof to Supabase Storage or save as URL
    let proofUrl = null;
    if (proof_base64) {
      try {
        const fileName = `proofs/${user.id}/${task_id}_${Date.now()}.jpg`;
        const buffer = Buffer.from(proof_base64, 'base64');
        const { data: upload, error: uploadErr } = await supabase.storage
          .from('task-proofs')
          .upload(fileName, buffer, { contentType: 'image/jpeg', upsert: true });
        if (uploadErr) {
          console.log('Storage upload error:', uploadErr.message, '- saving as data URI fallback');
          // Fallback: save a truncated base64 as proof_url (first 200KB)
          const truncated = proof_base64.substring(0, 200000);
          proofUrl = 'data:image/jpeg;base64,' + truncated;
        } else {
          const { data: urlData } = supabase.storage.from('task-proofs').getPublicUrl(fileName);
          proofUrl = urlData.publicUrl;
        }
      } catch (storageErr) {
        console.log('Storage error:', storageErr.message);
        const truncated = proof_base64.substring(0, 200000);
        proofUrl = 'data:image/jpeg;base64,' + truncated;
      }
    }

    await supabase.from('task_submissions').insert({
      user_id: user.id, task_id, status: 'pending',
      reward: task.reward || 0, reward_type: task.reward_type || 'airtime',
      proof_url: proofUrl
    });
    res.json({ success: true, message: 'Proof submitted! Awaiting review.' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/tasks/claim  { phone } — claim all approved rewards
app.post('/api/tasks/claim', async (req, res) => {
  const { phone } = req.body;
  if (!phone) return res.status(400).json({ error: 'phone required' });
  try {
    const { data: user } = await supabase.from('users').select('id, wallet_balance').eq('phone', phone).single();
    if (!user) return res.status(404).json({ error: 'User not found' });
    const { data: approved } = await supabase.from('task_submissions').select('id, reward, reward_type').eq('user_id', user.id).eq('status', 'approved');
    if (!approved || approved.length === 0) return res.status(400).json({ error: 'No rewards to claim' });
    let totalReward = 0;
    const ids = [];
    for (const s of approved) { totalReward += s.reward || 0; ids.push(s.id); }
    // Credit wallet with reward amount
    const newBal = parseFloat(user.wallet_balance || 0) + totalReward;
    await supabase.from('users').update({ wallet_balance: newBal }).eq('id', user.id);
    await supabase.from('wallet_transactions').insert({ user_id: user.id, type: 'credit', amount: totalReward, status: 'success', description: 'Task reward earned (' + approved.length + ' task' + (approved.length > 1 ? 's' : '') + ')' });
    // Mark as claimed
    for (const id of ids) { await supabase.from('task_submissions').update({ status: 'claimed' }).eq('id', id); }
    res.json({ success: true, message: '\u20a6' + totalReward + ' added to your wallet! Use it to buy airtime or data.', amount: totalReward, balance: newBal });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/tasks?phone=xxx — list tasks + user's status on each (general - must be last)
app.get('/api/tasks', async (req, res) => {
  const { phone } = req.query;
  const PLAN_LEVEL = { none: 0, premium: 1, professional: 2, enterprise: 3 };
  const DAILY_TASK_LIMITS = { none: 0, premium: 5, professional: 8, enterprise: 999 };
  try {
    const { data: allTasks } = await supabase.from('tasks').select('*').eq('active', true).order('created_at', { ascending: false });
    let pending_reward = 0, claimable_reward = 0;
    let userPlan = 'none';
    const subMap = {};

    if (phone) {
      const { data: user } = await supabase.from('users').select('id, subscription_plan').eq('phone', phone).single();
      if (user) {
        userPlan = user.subscription_plan || 'none';
        const { data: submissions } = await supabase.from('task_submissions').select('task_id, status, reward').eq('user_id', user.id);
        if (submissions) {
          for (const s of submissions) {
            subMap[s.task_id] = s.status;
            if (s.status === 'pending') pending_reward += s.reward || 0;
            if (s.status === 'approved') claimable_reward += s.reward || 0;
          }
        }
      }
    }

    const userLevel = PLAN_LEVEL[userPlan] ?? 0;
    const dailyLimit = DAILY_TASK_LIMITS[userPlan] ?? 2;
    const visibleTasks = [];
    const lockedTasks = [];

    for (const t of (allTasks || [])) {
      const taskMinPlan = t.min_plan || 'none';
      const taskLevel = PLAN_LEVEL[taskMinPlan] ?? 0;
      t.user_status = subMap[t.id] || 'available';
      if (taskLevel <= userLevel) {
        visibleTasks.push(t);
      } else {
        lockedTasks.push({ id: t.id, title: t.title, reward: t.reward, reward_type: t.reward_type, min_plan: taskMinPlan, locked: true });
      }
    }

    const limitedTasks = visibleTasks.slice(0, dailyLimit);
    const hiddenCount = Math.max(0, visibleTasks.length - dailyLimit);

    res.json({ tasks: limitedTasks, locked_tasks: lockedTasks, hidden_count: hiddenCount, daily_limit: dailyLimit, user_plan: userPlan, pending_reward, claimable_reward });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ADMIN PANEL API (for admin-vercel)
// Password check middleware
const ADMIN_PW = process.env.ADMIN_PW || 'admin123';
const adminAuth = (req, res, next) => {
  const pw = req.headers['x-admin-password'];
  if (pw !== ADMIN_PW) {
    return res.status(403).json({ error: 'Invalid admin password' });
  }
  next();
};

// ADMIN TASK ROUTES
// GET /api/tasks/all — admin: get all tasks
app.get('/api/tasks/all', adminAuth, async (req, res) => {
  try {
    const { data, error } = await supabase.from('tasks').select('*').order('created_at', { ascending: false });
    if (error) return res.status(500).json({ error: error.message });
    res.json(data || []);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Also support /admin/api/tasks/all
app.get('/admin/api/tasks/all', adminAuth, async (req, res) => {
  try {
    const { data, error } = await supabase.from('tasks').select('*').order('created_at', { ascending: false });
    if (error) return res.status(500).json({ error: error.message });
    res.json(data || []);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/tasks/create — admin: create task
app.post('/api/tasks/create', adminAuth, async (req, res) => {
  try {
    const { title, type, description, instructions, link, reward, reward_type, max_participants } = req.body;
    if (!title || !reward) return res.status(400).json({ error: 'title and reward required' });
    
    const { data, error } = await supabase.from('tasks').insert({
      title,
      description: description || instructions || '',
      reward,
      reward_type: reward_type || type || 'airtime',
      active: true
    });
    
    if (error) return res.status(500).json({ error: error.message });
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Also support /admin/api/tasks/create
app.post('/admin/api/tasks/create', adminAuth, async (req, res) => {
  try {
    const { title, type, description, instructions, link, reward, reward_type, max_participants } = req.body;
    if (!title || !reward) return res.status(400).json({ error: 'title and reward required' });
    
    const { data, error } = await supabase.from('tasks').insert({
      title,
      description: description || instructions || '',
      instructions: instructions || '',
      link: link || '',
      reward,
      reward_type: reward_type || type || 'airtime',
      active: true
    });
    
    if (error) return res.status(500).json({ error: error.message });
    res.json({ success: true, data });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ADMIN SUBMISSIONS API
// Get all task submissions
app.get('/api/submissions', adminAuth, async (req, res) => {
  try {
    const { status } = req.query;
    let query = supabase.from('task_submissions').select('*, tasks(title, reward, reward_type), users(phone, name)').order('created_at', { ascending: false });
    if (status && status !== 'all') query = query.eq('status', status);
    const { data, error } = await query;
    if (error) return res.status(500).json({ error: error.message });
    res.json(data || []);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Approve submission
app.post('/api/submissions/:id/approve', adminAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const { data: sub, error: subErr } = await supabase.from('task_submissions').select('*, users(phone)').eq('id', id).single();
    if (subErr || !sub) return res.status(404).json({ error: 'Submission not found' });
    
    await supabase.from('task_submissions').update({ status: 'approved' }).eq('id', id);
    
    const { data: user } = await supabase.from('users').select('id, wallet_balance').eq('id', sub.user_id).single();
    if (user) {
      const reward = sub.tasks?.reward || 0;
      const newBalance = (parseFloat(user.wallet_balance) || 0) + reward;
      await supabase.from('users').update({ wallet_balance: newBalance }).eq('id', user.id);
      await supabase.from('wallet_transactions').insert({
        user_id: user.id,
        type: 'task_reward',
        amount: reward,
        description: 'Task reward: ' + (sub.tasks?.title || 'Task'),
        status: 'completed'
      });
      
      // Send notification for task approval
      try {
        const userPhone = sub.users?.phone;
        if (userPhone) {
          await supabase.from('notifications').insert({
            title: 'Task Approved!',
            body: 'Your task "' + (sub.tasks?.title || 'Task') + '" has been approved! ₦' + reward + ' has been added to your wallet.',
            type: 'task',
            target_phone: userPhone
          });
        }
      } catch (nfe) { console.log('Notif error:', nfe.message); }
    }
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Reject submission
app.post('/api/submissions/:id/reject', adminAuth, async (req, res) => {
  try {
    const { id } = req.params;
    await supabase.from('task_submissions').update({ status: 'rejected' }).eq('id', id);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Dashboard
app.get('/admin/api/dashboard', adminAuth, async (req, res) => {
  try {
    const today = new Date().toISOString().split('T')[0];
    const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
    
    const { data: users } = await supabase.from('users').select('id, created_at, name, phone, email, wallet_balance, subscription_plan, subscription_expires_at');
    const { data: txns } = await supabase.from('transactions').select('*').order('created_at', { ascending: false }).limit(100);
    const { data: savings } = await supabase.from('savings_history').select('*').order('created_at', { ascending: false });
    
    // Calculate stats
    const totalUsers = users?.length || 0;
    const signupsToday = users?.filter(u => u.created_at?.startsWith(today)).length || 0;
    const activeSubscriptions = users?.filter(u => {
      const plan = (u.subscription_plan || '').toLowerCase();
      return plan && plan !== 'none' && plan !== 'basic' && plan !== 'free' && (!u.subscription_expires_at || new Date(u.subscription_expires_at) > new Date());
    }).length || 0;

    // Airtime/Data revenue calculations
    const successTxns = txns?.filter(t => t.status === 'success') || [];
    const revenueToday = successTxns.filter(t => t.created_at?.startsWith(today)).reduce((sum, t) => sum + (parseFloat(t.amount) || 0), 0);
    const revenueWeek = successTxns.filter(t => t.created_at >= weekAgo).reduce((sum, t) => sum + (parseFloat(t.amount) || 0), 0);
    const airtimeDataTotal = successTxns.reduce((sum, t) => sum + (parseFloat(t.amount) || 0), 0);

    // Subscription revenue
    const { data: subs } = await supabase.from('subscriptions').select('amount, status');
    const subscriptionRevenue = (subs || [])
      .filter(s => !s.status || s.status === 'active' || s.status === 'success' || s.status === 'completed')
      .reduce((sum, s) => sum + (parseFloat(s.amount) || 0), 0);
    const revenueTotal = airtimeDataTotal + subscriptionRevenue;

    // Wallet deposits (only count successful/completed credits, never failed/pending)
    const { data: walletTxns } = await supabase.from('wallet_transactions').select('amount, type, status');
    const validWalletTxns = (walletTxns || []).filter(t => !t.status || t.status === 'success' || t.status === 'completed');
    const depositsTotal = validWalletTxns
      .filter(t => t.type === 'credit')
      .reduce((sum, t) => sum + (parseFloat(t.amount) || 0), 0);

    const walletBalanceTotal = (users || []).reduce((sum, u) => sum + (parseFloat(u.wallet_balance) || 0), 0);
    const profit = revenueTotal;

    // Pending tasks
    const { count: pendingTasks } = await supabase.from('task_submissions').select('*', { count: 'exact', head: true }).eq('status', 'pending');

    res.json({
      totalUsers,
      signupsToday,
      activeSubscriptions,
      revenueToday,
      revenueWeek,
      revenueTotal,
      airtimeDataTotal,
      subscriptionRevenue,
      depositsTotal,
      walletBalanceTotal,
      profit,
      pendingTasks: pendingTasks || 0,
      recentUsers: users?.slice(0, 5) || [],
      recentTransactions: txns || [],
      savingsHistory: savings || []
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Landing page analytics (/ecosystem/data-saver on Acorn website)
app.get('/admin/api/landing-analytics', adminAuth, async (req, res) => {
  try {
    const days = Math.min(parseInt(req.query.days) || 30, 90);
    const sinceMs = Date.now() - days * 24 * 60 * 60 * 1000;
    const sinceIso = new Date(sinceMs).toISOString();
    const sinceDay = sinceIso.split('T')[0];
    const today = new Date().toISOString().split('T')[0];
    const weekAgoIso = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();

    let dailySummary = [];
    const dailyRes = await supabase
      .from('acorn_hub_ds_analytics_daily_summary')
      .select('*')
      .gte('day', sinceDay)
      .order('day', { ascending: false });
    if (dailyRes.error) {
      const fallback = await supabase
        .from('acorn_hub_ds_analytics_daily_summary')
        .select('*')
        .order('day', { ascending: false })
        .limit(days);
      if (!fallback.error) dailySummary = fallback.data || [];
    } else {
      dailySummary = dailyRes.data || [];
    }

    const { data: recentEvents, error: eventsErr } = await supabase
      .from('acorn_hub_ds_analytics_events')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(500);
    if (eventsErr) return res.status(500).json({ error: eventsErr.message });

    const { data: periodEvents, error: periodErr } = await supabase
      .from('acorn_hub_ds_analytics_events')
      .select('event_type, event_location, session_id, referrer, created_at, metadata')
      .gte('created_at', sinceIso)
      .order('created_at', { ascending: false })
      .limit(5000);
    if (periodErr) return res.status(500).json({ error: periodErr.message });

    const allEvents = periodEvents || [];
    const isToday = (ts) => ts && ts.startsWith(today);
    const isThisWeek = (ts) => ts && ts >= weekAgoIso;

    function sessionSet(events, type, filterFn) {
      const s = new Set();
      events.forEach(e => {
        if (type && e.event_type !== type) return;
        if (filterFn && !filterFn(e.created_at)) return;
        if (e.session_id) s.add(e.session_id);
      });
      return s;
    }

    function countEvents(type, filterFn) {
      return allEvents.filter(e => e.event_type === type && (!filterFn || filterFn(e.created_at))).length;
    }

    const pageViewSessionsAll = sessionSet(allEvents, 'page_view');
    const pageViewSessionsToday = sessionSet(allEvents, 'page_view', isToday);
    const pageViewSessionsWeek = sessionSet(allEvents, 'page_view', isThisWeek);
    const scrollSessions = sessionSet(allEvents, 'scroll_end');

    const clickTypes = ['click_playstore', 'click_android'];
    const dialogTypes = ['dialog_proceed_download', 'dialog_see_instructions', 'dialog_complete_download'];

    const clicksByLocation = {};
    allEvents.forEach(e => {
      if (!clickTypes.includes(e.event_type)) return;
      const loc = e.event_location || 'unknown';
      const key = loc + '|' + e.event_type;
      clicksByLocation[key] = (clicksByLocation[key] || 0) + 1;
    });

    const clicksByType = {};
    clickTypes.forEach(t => { clicksByType[t] = countEvents(t); });
    dialogTypes.forEach(t => { clicksByType[t] = countEvents(t); });
    clicksByType.scroll_end = countEvents('scroll_end');

    const funnel = {
      page_views: countEvents('page_view'),
      any_download_click: allEvents.filter(e => clickTypes.includes(e.event_type)).length,
      dialog_proceed: countEvents('dialog_proceed_download'),
      dialog_complete: countEvents('dialog_complete_download'),
      unique_sessions_page_view: pageViewSessionsAll.size,
      unique_sessions_any_click: sessionSet(allEvents.filter(e => clickTypes.includes(e.event_type)), null).size
    };

    const referrerCounts = {};
    allEvents.filter(e => e.event_type === 'page_view').forEach(e => {
      const ref = (e.referrer && e.referrer.trim()) ? e.referrer.trim() : '(direct / none)';
      referrerCounts[ref] = (referrerCounts[ref] || 0) + 1;
    });
    const topReferrers = Object.entries(referrerCounts)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 15)
      .map(([referrer, count]) => ({ referrer, count }));

    const locationLabels = {
      hero: 'Hero (top section)',
      social_proof: 'Social proof (screenshots)',
      get_started: 'Get started banner',
      dialog: 'Install dialog',
      page: 'Page (general)',
      unknown: 'Unknown'
    };

    const eventLabels = {
      page_view: 'Page view',
      click_playstore: 'Play Store click',
      click_android: 'Android APK click',
      scroll_end: 'Scrolled to bottom',
      dialog_proceed_download: 'Dialog: Proceed & Download',
      dialog_see_instructions: 'Dialog: See Instructions',
      dialog_complete_download: 'Dialog: Complete Download'
    };

    res.json({
      page_path: '/ecosystem/data-saver',
      period_days: days,
      summary: {
        page_views_today: countEvents('page_view', isToday),
        page_views_week: countEvents('page_view', isThisWeek),
        page_views_period: countEvents('page_view'),
        unique_visitors_today: pageViewSessionsToday.size,
        unique_visitors_week: pageViewSessionsWeek.size,
        unique_visitors_period: pageViewSessionsAll.size,
        scroll_end_count: countEvents('scroll_end'),
        scroll_rate_pct: pageViewSessionsAll.size
          ? Math.round((scrollSessions.size / pageViewSessionsAll.size) * 1000) / 10
          : 0,
        playstore_clicks: countEvents('click_playstore'),
        android_clicks: countEvents('click_android'),
        total_download_clicks: countEvents('click_playstore') + countEvents('click_android')
      },
      funnel,
      clicks_by_location: Object.entries(clicksByLocation).map(([key, count]) => {
        const [loc, type] = key.split('|');
        return {
          location: loc,
          location_label: locationLabels[loc] || loc,
          event_type: type,
          event_label: eventLabels[type] || type,
          count
        };
      }).sort((a, b) => b.count - a.count),
      clicks_by_type: clicksByType,
      top_referrers: topReferrers,
      daily_summary: dailySummary,
      recent_events: (recentEvents || []).slice(0, 100).map(e => ({
        ...e,
        event_label: eventLabels[e.event_type] || e.event_type,
        location_label: locationLabels[e.event_location] || e.event_location || '-'
      })),
      event_labels: eventLabels,
      location_labels: locationLabels
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Debug test route
app.get('/admin/api/test-new-route', adminAuth, async (req, res) => {
  res.json({ success: true, message: 'New route works!' });
});

// Users
app.get('/admin/api/all-users', adminAuth, async (req, res) => {
  try {
    const { data, error } = await supabase.from('users').select('id, created_at, name, phone, email, wallet_balance, subscription_plan').order('created_at', { ascending: false });
    if (error) return res.status(500).json({ error: error.message });
    res.json({ users: data || [], total: data?.length || 0 });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Transactions
app.get('/admin/api/transactions', adminAuth, async (req, res) => {
  try {
    const { status, type } = req.query;
    let query = supabase.from('transactions').select('*', { count: 'exact' }).order('created_at', { ascending: false });
    if (status) query = query.eq('status', status);
    if (type) query = query.eq('type', type);
    const { data, count, error } = await query.limit(200);
    if (error) return res.status(500).json({ error: error.message });
    res.json({ transactions: data || [], total: count || 0 });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Subscriptions
app.get('/admin/api/subscriptions', adminAuth, async (req, res) => {
  try {
    const { data: users } = await supabase.from('users').select('id, name, phone, subscription_plan, subscription_expires_at, wallet_balance').order('created_at', { ascending: false });
    const { data: history } = await supabase.from('subscriptions').select('*').order('created_at', { ascending: false }).limit(100);
    
    const activeUsers = users?.filter(u => u.subscription_plan && u.subscription_plan !== 'basic' && (!u.subscription_expires_at || new Date(u.subscription_expires_at) > new Date())) || [];
    
    res.json({ activeUsers, history: history || [] });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Wallet transactions
app.get('/admin/api/wallet/:phone', adminAuth, async (req, res) => {
  try {
    const { data: user } = await supabase.from('users').select('id').eq('phone', req.params.phone).single();
    if (!user) return res.json({ transactions: [] });
    const { data, error } = await supabase.from('wallet_transactions').select('*').eq('user_id', user.id).order('created_at', { ascending: false });
    if (error) return res.status(500).json({ error: error.message });
    res.json({ transactions: data || [] });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Update user wallet
app.post('/admin/api/wallet/topup', adminAuth, async (req, res) => {
  try {
    const { phone, amount } = req.body;
    const { data: user } = await supabase.from('users').select('*').eq('phone', phone).single();
    if (!user) return res.status(404).json({ error: 'User not found' });
    const newBalance = (parseFloat(user.wallet_balance) || 0) + parseFloat(amount);
    await supabase.from('users').update({ wallet_balance: newBalance }).eq('id', user.id);
    await supabase.from('wallet_transactions').insert({
      user_id: user.id,
      type: 'credit',
      amount: parseFloat(amount),
      description: 'Admin topup'
    });
    res.json({ success: true, new_balance: newBalance });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ============================================
// ADMIN USER MANAGEMENT
// ============================================

// GET user details
app.get('/admin/api/users/:id', adminAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const { data: user, error: userErr } = await supabase.from('users').select('*').eq('id', id).single();
    if (userErr || !user) return res.status(404).json({ error: 'User not found' });
    
    const { data: transactions } = await supabase.from('transactions').select('*').eq('user_id', id).order('created_at', { ascending: false }).limit(50);
    const { data: walletTransactions } = await supabase.from('wallet_transactions').select('*').eq('user_id', id).order('created_at', { ascending: false }).limit(50);
    const { data: taskSubmissions } = await supabase.from('task_submissions').select('*').eq('user_id', id).order('created_at', { ascending: false }).limit(20);
    
    res.json({ user, transactions: transactions || [], walletTransactions: walletTransactions || [], taskSubmissions: taskSubmissions || [] });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Credit user wallet
app.post('/admin/api/users/:id/credit', adminAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const { amount, description } = req.body;
    if (!amount) return res.status(400).json({ error: 'Amount required' });
    
    const { data: user, error: userErr } = await supabase.from('users').select('*').eq('id', id).single();
    if (userErr || !user) return res.status(404).json({ error: 'User not found' });
    
    const newBalance = (parseFloat(user.wallet_balance) || 0) + parseFloat(amount);
    await supabase.from('users').update({ wallet_balance: newBalance }).eq('id', id);
    await supabase.from('wallet_transactions').insert({
      user_id: id,
      type: 'credit',
      amount: parseFloat(amount),
      description: description || 'Admin credit',
      status: 'success'
    });
    res.json({ success: true, balance: newBalance });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Debit user wallet
app.post('/admin/api/users/:id/debit', adminAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const { amount, description } = req.body;
    if (!amount) return res.status(400).json({ error: 'Amount required' });
    
    const { data: user, error: userErr } = await supabase.from('users').select('*').eq('id', id).single();
    if (userErr || !user) return res.status(404).json({ error: 'User not found' });
    
    const currentBalance = parseFloat(user.wallet_balance) || 0;
    const debitAmount = parseFloat(amount);
    if (currentBalance < debitAmount) return res.status(400).json({ error: 'Insufficient balance' });
    
    const newBalance = currentBalance - debitAmount;
    await supabase.from('users').update({ wallet_balance: newBalance }).eq('id', id);
    await supabase.from('wallet_transactions').insert({
      user_id: id,
      type: 'debit',
      amount: debitAmount,
      description: description || 'Admin debit',
      status: 'success'
    });
    res.json({ success: true, balance: newBalance });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Change user subscription
app.post('/admin/api/users/:id/subscription', adminAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const { plan, days } = req.body;
    if (!plan) return res.status(400).json({ error: 'Plan required' });
    
    const updates = { subscription_plan: plan };
    if (days && days > 0) {
      const expiresAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
      updates.subscription_expires_at = expiresAt;
    } else {
      updates.subscription_expires_at = null;
    }
    
    await supabase.from('users').update(updates).eq('id', id);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Update user profile
app.post('/admin/api/users/:id/update', adminAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const { name, phone, email } = req.body;
    const updates = {};
    if (name !== undefined) updates.name = name;
    if (phone !== undefined) updates.phone = phone;
    if (email !== undefined) updates.email = email;
    
    const { error } = await supabase.from('users').update(updates).eq('id', id);
    if (error) return res.status(500).json({ error: error.message });
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Delete user
app.delete('/admin/api/users/:id', adminAuth, async (req, res) => {
  try {
    const { id } = req.params;
    // Delete related data first
    await supabase.from('wallet_transactions').delete().eq('user_id', id);
    await supabase.from('task_submissions').delete().eq('user_id', id);
    await supabase.from('transactions').delete().eq('user_id', id);
    await supabase.from('savings_history').delete().eq('user_id', id);
    // Delete user
    const { error } = await supabase.from('users').delete().eq('id', id);
    if (error) return res.status(500).json({ error: error.message });
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ============================================
// ADMIN REFERRALS MANAGEMENT
// ============================================

// GET /admin/api/referrals - list all referrals with user details
app.get('/admin/api/referrals', adminAuth, async (req, res) => {
  try {
    const { data: referrals, error } = await supabase
      .from('referrals')
      .select('*, referrer:users!referrer_user_id(name,phone,email), referred:users!referred_user_id(name,phone,email)')
      .order('created_at', { ascending: false });
    
    if (error) return res.status(500).json({ error: error.message });
    
    // Format for admin display
    const rows = (referrals || []).map(r => ({
      id: r.id,
      referrer_name: r.referrer?.name || '-',
      referrer_phone: r.referrer?.phone || '-',
      referred_name: r.referred?.name || '-',
      referred_phone: r.referred?.phone || '-',
      reward_amount: r.reward_amount,
      status: r.status,
      created_at: r.created_at
    }));
    
    res.json({ referrals: rows, total: rows.length });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /admin/api/referrals/:id/approve - approve referral and credit reward
app.post('/admin/api/referrals/:id/approve', adminAuth, async (req, res) => {
  try {
    const { id } = req.params;
    
    // Get referral details
    const { data: referral, error: refError } = await supabase
      .from('referrals')
      .select('*, referrer:users!referrer_user_id(*), referred:users!referred_user_id(*)')
      .eq('id', id)
      .single();
    
    if (refError || !referral) return res.status(404).json({ error: 'Referral not found' });
    if (referral.status === 'completed') return res.status(400).json({ error: 'Referral already approved' });
    
    // Credit referrer's wallet
    const referrer = referral['referrer:users!referrer_user_id'];
    if (referrer) {
      const newBal = parseFloat(referrer.wallet_balance || 0) + referral.reward_amount;
      await supabase.from('users').update({ wallet_balance: newBal }).eq('id', referrer.id);
      
      // Log transaction
      await supabase.from('wallet_transactions').insert({
        user_id: referrer.id,
        type: 'credit',
        amount: referral.reward_amount,
        description: 'Referral reward for inviting ' + (referral['referrer:users!referred_user_id']?.phone || 'user')
      });
    }
    
    // Update referral status
    await supabase.from('referrals').update({ status: 'completed' }).eq('id', id);
    
    res.json({ success: true, message: 'Referral approved! ₦' + referral.reward_amount + ' credited to referrer.' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /admin/api/referrals/:id/reject - reject referral
app.post('/admin/api/referrals/:id/reject', adminAuth, async (req, res) => {
  try {
    const { id } = req.params;
    
    const { error } = await supabase.from('referrals').update({ status: 'rejected' }).eq('id', id);
    if (error) return res.status(500).json({ error: error.message });
    
    res.json({ success: true, message: 'Referral rejected.' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ============================================
// ADMIN DATA PLANS MANAGEMENT
// ============================================

// Get all data plans
app.get('/admin/api/data-plans', adminAuth, async (req, res) => {
  try {
    const { network } = req.query;
    let query = supabase.from('data_plans').select('*').order('amount', { ascending: true });
    if (network) query = query.eq('network', network.toUpperCase());
    const { data, error } = await query;
    if (error) return res.status(500).json({ error: error.message });
    res.json(data || []);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Create data plan
app.post('/admin/api/data-plans', adminAuth, async (req, res) => {
  try {
    const { network, size, amount, selling_price, data_id, active } = req.body;
    if (!size || !amount) return res.status(400).json({ error: 'Size and cost required' });
    
    const { data, error } = await supabase.from('data_plans').insert({
      network: network || 'MTN',
      size,
      amount,
      selling_price: selling_price || amount,
      data_id,
      active: active !== false
    });
    
    if (error) return res.status(500).json({ error: error.message });
    res.json({ success: true, data });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Update data plan
app.post('/admin/api/data-plans/:id', adminAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const { network, size, amount, selling_price, data_id, active } = req.body;
    const updates = {};
    if (network) updates.network = network;
    if (size) updates.size = size;
    if (amount) updates.amount = amount;
    if (selling_price !== undefined) updates.selling_price = selling_price;
    if (data_id !== undefined) updates.data_id = data_id;
    if (active !== undefined) updates.active = active;
    
    const { error } = await supabase.from('data_plans').update(updates).eq('id', id);
    if (error) return res.status(500).json({ error: error.message });
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Delete data plan
app.post('/admin/api/data-plans/:id/delete', adminAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const { error } = await supabase.from('data_plans').delete().eq('id', id);
    if (error) return res.status(500).json({ error: error.message });
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ============================================
// ADMIN PANEL (deployed separately via admin-vercel)
// ============================================

// ============================================
// PRIVACY POLICY
// ============================================

app.get('/privacy', (req, res) => {
  res.send(`<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>Privacy Policy - DataSaver</title>
<style>body{font-family:sans-serif;max-width:700px;margin:0 auto;padding:20px;color:#333}h1{color:#1565C0}h2{color:#555;margin-top:24px}</style></head><body>
<h1>DataSaver Privacy Policy</h1><p>Last updated: 2024</p>
<h2>Data We Collect</h2><p>We collect your phone number for account identification and transaction processing. We monitor app-level data usage locally on your device to show savings statistics.</p>
<h2>How We Use Data</h2><p>Your phone number is used to process airtime and data purchases. Usage statistics are stored locally on your device and never sent to our servers.</p>
<h2>Data Compression</h2><p>When compression is active, web requests are routed through our proxy server for optimization. We do not store, log, or inspect the content of your browsing.</p>
<h2>Third Parties</h2><p>We use DataStation API to fulfill airtime and data purchases. Your phone number is shared with them solely for transaction processing.</p>
<h2>Security</h2><p>All communications use HTTPS encryption. Your PIN is stored securely and never transmitted in plain text.</p>
<h2>Contact</h2><p>For questions about this policy, contact us through the app.</p>
</body></html>`);
});

// ============================================
// COMPRESSION PROXY (existing)
// ============================================

let totalOriginal = 0;
let totalCompressed = 0;

app.use(compression({ level: 9 }));

app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    database: 'neon-postgres',
    neon_branch: neonServices.NEON_BRANCH || 'unknown',
    build: '2026-12-30-neon',
    saved: {
      original: totalOriginal,
      compressed: totalCompressed,
      savedBytes: totalOriginal - totalCompressed,
      savedPercent: totalOriginal > 0
        ? ((1 - totalCompressed / totalOriginal) * 100).toFixed(1) : 0
    }
  });
});

app.get('/api/auth/neon-config', (req, res) => {
  res.json(neonServices.getNeonAuthConfig());
});

app.post('/api/auth/verify', async (req, res) => {
  try {
    const authHeader = req.headers.authorization || '';
    const token = (req.body && req.body.token) || authHeader.replace(/^Bearer\s+/i, '').trim();
    const payload = await neonServices.verifyNeonAuthToken(token);
    res.json({ valid: true, payload });
  } catch (e) {
    res.status(401).json({ valid: false, error: e.message });
  }
});

app.get('/api/neon/status', async (req, res) => {
  const result = {
    branch: neonServices.NEON_BRANCH,
    branch_id: neonServices.NEON_BRANCH_ID,
    postgres: { ok: false },
    auth: { ok: false },
    functions: { ok: false },
    realtime: { ok: false },
  };
  try {
    const dbRes = await db.query('SELECT NOW() AS now, current_database() AS db');
    result.postgres = { ok: true, db: dbRes.rows[0].db, now: dbRes.rows[0].now };
  } catch (e) {
    result.postgres = { ok: false, error: e.message };
  }
  try {
    const keys = await neonServices.fetchJwks(true);
    result.auth = { ok: Array.isArray(keys) && keys.length > 0, jwks_keys: keys.length, base_url: neonServices.getNeonAuthConfig().baseUrl };
  } catch (e) {
    result.auth = { ok: false, error: e.message };
  }
  try {
    const fnRes = await neonServices.invokeNeonFunction('hello');
    result.functions = fnRes;
  } catch (e) {
    result.functions = { ok: false, error: e.message };
  }
  try {
    const rtRes = await neonServices.publishRealtimeEvent('health-check', 'ping', { ts: Date.now() });
    result.realtime = rtRes;
  } catch (e) {
    result.realtime = { ok: false, error: e.message };
  }
  res.json(result);
});

app.get('/stats', (req, res) => {
  res.json({
    originalBytes: totalOriginal,
    compressedBytes: totalCompressed,
    savedBytes: totalOriginal - totalCompressed,
    savedPercent: totalOriginal > 0
      ? parseFloat(((1 - totalCompressed / totalOriginal) * 100).toFixed(1)) : 0
  });
});

app.get('/proxy', async (req, res) => {
  const targetUrl = req.query.url;
  if (!targetUrl) return res.status(400).json({ error: 'url param required' });

  try {
    const response = await axios.get(targetUrl, {
      responseType: 'arraybuffer',
      timeout: 15000,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36',
        'Accept': req.headers.accept || '*/*'
      },
      maxRedirects: 10,
      decompress: true
    });

    const contentType = response.headers['content-type'] || '';
    const originalSize = response.data.length;
    totalOriginal += originalSize;

    if (contentType.includes('image/')) {
      try {
        const quality = parseInt(req.query.quality) || 40;
        let compressed;
        if (contentType.includes('png')) {
          compressed = await sharp(response.data).png({ quality: Math.min(quality, 50), compressionLevel: 9 }).toBuffer();
        } else if (contentType.includes('webp')) {
          compressed = await sharp(response.data).webp({ quality }).toBuffer();
        } else if (contentType.includes('gif')) {
          compressed = response.data;
        } else {
          compressed = await sharp(response.data).webp({ quality }).toBuffer();
        }
        totalCompressed += compressed.length;
        const saved = ((1 - compressed.length / originalSize) * 100).toFixed(1);
        res.set({
          'Content-Type': contentType.includes('png') ? 'image/png' : 'image/webp',
          'Content-Length': compressed.length,
          'X-Original-Size': originalSize,
          'X-Compressed-Size': compressed.length,
          'X-Data-Saved': `${saved}%`
        });
        return res.send(compressed);
      } catch (imgErr) {
        totalCompressed += originalSize;
        res.set('Content-Type', contentType);
        return res.send(response.data);
      }
    }

    totalCompressed += originalSize;
    res.set('Content-Type', contentType);
    res.send(response.data);
  } catch (err) {
    res.status(502).json({ error: 'Failed to fetch', message: err.message, url: targetUrl });
  }
});

app.get('/debug-env', (req, res) => {
  res.json({
    DATASTATION_URL: process.env.DATASTATION_URL || 'NOT SET',
    DATASTATION_TOKEN: process.env.DATASTATION_TOKEN ? 'SET' : 'NOT SET',
    NODE_ENV: process.env.NODE_ENV
  });
});

// ============================================
// NOTIFICATIONS API
// ============================================

// GET /api/notifications?phone=xxx&since_id=0&limit=30
app.get('/api/notifications', async (req, res) => {
  try {
    const { phone, since_id, limit } = req.query;
    if (!phone) return res.status(400).json({ error: 'Phone required' });

    // Get user ID from phone
    const { data: user } = await supabase.from('users').select('id').eq('phone', phone).single();
    if (!user) return res.json([]);

    let query = supabase.from('notifications')
      .select('*')
      .eq('target_phone', phone)
      .order('created_at', { ascending: false });

    if (since_id && since_id !== '0') {
      query = query.gt('id', parseInt(since_id));
    }

    const maxLimit = Math.min(parseInt(limit) || 30, 100);
    query = query.limit(maxLimit);

    const { data, error } = await query;
    if (error) return res.status(500).json({ error: error.message });
    res.json(data || []);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/notifications  { title, body, type, target_phone?, admin_key }
// admin_key must match ADMIN_KEY env var
app.post('/api/notifications', async (req, res) => {
  try {
    const { title, body, type, target_phone, admin_key } = req.body;
    if (!title || !body) return res.status(400).json({ error: 'Title and body required' });
    if (admin_key !== (process.env.ADMIN_KEY || 'datasaver-admin-2024')) {
      return res.status(403).json({ error: 'Invalid admin key' });
    }

    // Store in database (broadcast = one row per user so inbox stays per-user)
    let data = null;
    if (target_phone) {
      const row = {
        title,
        body,
        type: type || 'general',
        target_phone
      };
      const result = await supabase.from('notifications').insert(row).select().single();
      if (result.error) return res.status(500).json({ error: result.error.message });
      data = result.data;
    } else {
      const { data: allUsers, error: usersErr } = await supabase
        .from('users')
        .select('phone')
        .not('phone', 'is', null);
      if (usersErr) return res.status(500).json({ error: usersErr.message });
      const rows = (allUsers || [])
        .filter(u => u.phone)
        .map(u => ({
          title,
          body,
          type: type || 'general',
          target_phone: u.phone
        }));
      if (rows.length === 0) {
        return res.status(400).json({ error: 'No users found to notify' });
      }
      const result = await supabase.from('notifications').insert(rows).select();
      if (result.error) return res.status(500).json({ error: result.error.message });
      data = (result.data && result.data[0]) || { title, body, type: type || 'general' };
    }

    // Send via FCM if Firebase is configured
    if (admin) {
      // Build FCM message
      const message = {
        notification: {
          title: title,
          body: body
        },
        data: {
          type: type || 'general',
          click_action: 'OPEN_APP'
        },
        android: {
          priority: 'high',
          notification: {
            channel_id: 'datasaver_push',
            sound: 'default',
            priority: 'high'
          }
        }
      };

      if (target_phone) {
        // Find user's FCM token
        const { data: user } = await supabase.from('users').select('fcm_token').eq('phone', target_phone).single();
        if (user && user.fcm_token) {
          message.token = user.fcm_token;
          await admin.messaging().send(message);
          console.log('FCM sent to', target_phone);
        }
      } else {
        // Broadcast to all users - send to first 500 tokens
        const { data: users } = await supabase.from('users').select('fcm_token').not('fcm_token', 'is', null).limit(500);
        if (users && users.length > 0) {
          // Send to multiple tokens
          const tokens = users.map(u => u.fcm_token).filter(t => t);
          if (tokens.length > 0) {
            message.tokens = tokens;
            try {
              const response = await admin.messaging().sendEachForMulticast(message);
              console.log('FCM broadcast:', response.successCount, 'sent');
            } catch (e) {
              console.log('FCM broadcast error:', e.message);
            }
          }
        }
      }
    }

    res.json({ success: true, notification: data });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ADMIN: Get all notifications
app.get('/admin/api/notifications', adminAuth, async (req, res) => {
  try {
    const { data, error } = await supabase.from('notifications')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(50);
    if (error) return res.status(500).json({ error: error.message });
    res.json(data || []);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ============================================
// REFERRAL SYSTEM
// ============================================

// GET /api/referrals/stats?phone=xxx
app.get('/api/referrals/stats', async (req, res) => {
  try {
    const { phone } = req.query;
    if (!phone) return res.status(400).json({ error: 'Phone required' });

    const { data: user } = await supabase.from('users').select('id, referral_code').eq('phone', phone).single();
    if (!user) return res.status(404).json({ error: 'User not found' });

    const referralCode = await ensureReferralCode(user, phone);

    // Count ALL referrals (pending + completed); earnings only from completed
    const { data: referrals, error } = await supabase.from('referrals')
      .select('*')
      .eq('referrer_user_id', user.id);

    if (error) return res.status(500).json({ error: error.message });

    const count = (referrals || []).length; // Count ALL referrals
    const totalEarnings = (referrals || []).filter(r => r.status === 'completed')
      .reduce((sum, r) => sum + (r.reward_amount || 0), 0);

    // Get admin-configurable reward per referral (default 500)
    const { data: settings } = await supabase.from('app_settings')
      .select('value')
      .eq('key', 'referral_reward_amount')
      .single();
    const rewardPerRef = settings ? parseInt(settings.value) : 500;

    res.json({
      referral_count: count,
      total_earnings: totalEarnings,
      reward_per_referral: rewardPerRef,
      referral_code: referralCode
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/referrals/apply  { phone, referral_code }
// Called when a new user signs up with a referral code
app.post('/api/referrals/apply', async (req, res) => {
  try {
    const { phone, referral_code } = req.body;
    if (!phone || !referral_code) return res.status(400).json({ error: 'Phone and referral_code required' });

    const normalizedCode = String(referral_code).trim().toUpperCase();

    // Find referrer by their referral code (case-insensitive)
    const { data: referrer } = await supabase.from('users')
      .select('id, phone')
      .ilike('referral_code', normalizedCode)
      .maybeSingle();

    if (!referrer) return res.status(404).json({ error: 'Invalid referral code' });
    if (referrer.phone === phone) return res.status(400).json({ error: 'Cannot refer yourself' });

    // Find the new user
    const { data: newUser } = await supabase.from('users')
      .select('id')
      .eq('phone', phone)
      .single();
    if (!newUser) return res.status(404).json({ error: 'User not found' });

    // Check if referral already exists
    const { data: existing } = await supabase.from('referrals')
      .select('id')
      .eq('referred_user_id', newUser.id)
      .single();
    if (existing) return res.status(409).json({ error: 'Referral already applied' });

    // Get reward amount
    const { data: settings } = await supabase.from('app_settings')
      .select('value')
      .eq('key', 'referral_reward_amount')
      .single();
    const rewardAmount = settings ? parseInt(settings.value) : 500;

    // Create referral record as PENDING (admin must approve to credit reward)
    await supabase.from('referrals').insert({
      referrer_user_id: referrer.id,
      referred_user_id: newUser.id,
      reward_amount: rewardAmount,
      status: 'pending'
    });

    res.json({ success: true, message: 'Referral recorded! Reward will be credited when admin approves.' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// PUT /api/referrals/settings  { admin_key, reward_amount }
// Admin endpoint to update referral reward amount
app.put('/api/referrals/settings', async (req, res) => {
  try {
    const { admin_key, reward_amount } = req.body;
    if (admin_key !== (process.env.ADMIN_KEY || 'datasaver-admin-2024')) {
      return res.status(403).json({ error: 'Invalid admin key' });
    }
    if (!reward_amount || reward_amount < 0) return res.status(400).json({ error: 'Invalid reward amount' });

    // Upsert the setting
    await supabase.from('app_settings').upsert(
      { key: 'referral_reward_amount', value: String(reward_amount) },
      { onConflict: 'key' }
    );

    res.json({ success: true, reward_amount });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// WALLET TRANSACTIONS
app.get('/api/wallet-transactions', adminAuth, async (req, res) => {
  try {
    const { type } = req.query;
    let query = supabase.from('wallet_transactions').select('*, users(phone, name)').order('created_at', { ascending: false });
    if (type && type !== 'all') query = query.eq('type', type);
    const { data, error } = await query;
    if (error) return res.status(500).json({ error: error.message });
    res.json(data || []);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ADMIN SETTINGS
app.post('/api/settings', adminAuth, async (req, res) => {
  try {
    const { premium_price, premium_duration, professional_price, professional_duration, enterprise_price, enterprise_duration, announcement, new_password } = req.body;
    
    // Log settings changes - would need settings table to store
    console.log('Settings update:', { premium_price, premium_duration, professional_price, professional_duration, enterprise_price, enterprise_duration, announcement });
    
    if (new_password) {
      console.log('Admin password change requested');
    }
    
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// DELETE task
app.delete('/api/tasks/:id', adminAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const { error } = await supabase.from('tasks').delete().eq('id', id);
    if (error) return res.status(500).json({ error: error.message });
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// DELETE task (admin prefix version)
app.delete('/admin/api/tasks/:id', adminAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const { error } = await supabase.from('tasks').delete().eq('id', id);
    if (error) return res.status(500).json({ error: error.message });
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// UPDATE task
app.post('/api/tasks/:id/update', adminAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const { title, description, reward, reward_type, active } = req.body;
    const updates = {};
    if (title) updates.title = title;
    if (description !== undefined) updates.description = description;
    if (reward) updates.reward = reward;
    if (reward_type) updates.reward_type = reward_type;
    if (active !== undefined) updates.active = active;
    
    const { error } = await supabase.from('tasks').update(updates).eq('id', id);
    if (error) return res.status(500).json({ error: error.message });
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// UPDATE task - /admin/api version for admin panel
app.post('/admin/api/tasks/:id/update', adminAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const { title, description, instructions, link, reward, reward_type, active } = req.body;
    const updates = {};
    if (title) updates.title = title;
    if (description !== undefined) updates.description = description;
    if (instructions !== undefined) updates.instructions = instructions;
    if (link !== undefined) updates.link = link;
    if (reward) updates.reward = reward;
    if (reward_type) updates.reward_type = reward_type;
    if (active !== undefined) updates.active = active;
    
    const { error } = await supabase.from('tasks').update(updates).eq('id', id);
    if (error) return res.status(500).json({ error: error.message });
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ADMIN API VERSIONS (with /admin prefix for admin panel)
app.get('/admin/api/submissions', adminAuth, async (req, res) => {
  try {
    const { status } = req.query;
    let query = supabase.from('task_submissions').select('*, tasks(title, reward, reward_type), users(phone, name)').order('created_at', { ascending: false });
    if (status && status !== 'all') query = query.eq('status', status);
    const { data, error } = await query;
    if (error) return res.status(500).json({ error: error.message });
    res.json(data || []);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/admin/api/submissions/:id/approve', adminAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const { data: sub, error: subErr } = await supabase.from('task_submissions').select('*, tasks(reward, reward_type)').eq('id', id).single();
    if (subErr || !sub) return res.status(404).json({ error: 'Submission not found' });
    await supabase.from('task_submissions').update({ status: 'approved' }).eq('id', id);
    const { data: user } = await supabase.from('users').select('id, wallet_balance').eq('id', sub.user_id).single();
    if (user) {
      const reward = sub.tasks?.reward || 0;
      const newBalance = (parseFloat(user.wallet_balance) || 0) + reward;
      await supabase.from('users').update({ wallet_balance: newBalance }).eq('id', user.id);
      await supabase.from('wallet_transactions').insert({ user_id: user.id, type: 'task_reward', amount: reward, description: 'Task reward', status: 'completed' });
    }
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/admin/api/submissions/:id/reject', adminAuth, async (req, res) => {
  try {
    const { id } = req.params;
    await supabase.from('task_submissions').update({ status: 'rejected' }).eq('id', id);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/admin/api/wallet-transactions', adminAuth, async (req, res) => {
  try {
    const { type } = req.query;
    let query = supabase.from('wallet_transactions').select('*, users(phone, name)').order('created_at', { ascending: false });
    if (type && type !== 'all') query = query.eq('type', type);
    const { data, error } = await query;
    if (error) return res.status(500).json({ error: error.message });
    const rows = data || [];
    const valid = rows.filter(t => !t.status || t.status === 'success' || t.status === 'completed');
    const totalIn = valid.filter(t => t.type === 'credit' || t.type === 'task_reward' || t.type === 'referral_reward').reduce((s, t) => s + (parseFloat(t.amount) || 0), 0);
    const totalOut = valid.filter(t => t.type === 'debit').reduce((s, t) => s + (parseFloat(t.amount) || 0), 0);
    res.json({ transactions: rows, total: rows.length, totalIn, totalOut, netBalance: totalIn - totalOut });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET settings for admin panel
app.get('/admin/api/settings', adminAuth, async (req, res) => {
  try {
    const { data: settings, error } = await supabase.from('app_settings').select('key, value');
    if (error) return res.status(500).json({ error: error.message });
    
    // Convert array to object
    const settingsObj = {};
    if (settings) {
      for (const s of settings) {
        settingsObj[s.key] = s.value;
      }
    }
    res.json(settingsObj);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/admin/api/settings', adminAuth, async (req, res) => {
  try {
    const { premium_price, premium_duration, professional_price, professional_duration, enterprise_price, enterprise_duration, naira_per_mb, savings_multiplier, admin_password } = req.body;
    
    // Save each setting to app_settings table
    const settings = {
      premium_price: String(premium_price || '500'),
      premium_duration: String(premium_duration || '7'),
      professional_price: String(professional_price || '1500'),
      professional_duration: String(professional_duration || '30'),
      enterprise_price: String(enterprise_price || '5000'),
      enterprise_duration: String(enterprise_duration || '30'),
      naira_per_mb: String(naira_per_mb || '1'),
      savings_multiplier: String(savings_multiplier || '1')
    };
    
    for (const [key, value] of Object.entries(settings)) {
      await supabase.from('app_settings').upsert({ key, value }, { onConflict: 'key' });
    }
    
    // Handle admin password change
    if (admin_password) {
      console.log('Admin password change requested');
      // Note: Password change would require updating the ADMIN_PW env var on Render
      // For now, just log it. In production, you'd store in app_settings and check there
    }
    
    console.log('Settings saved:', settings);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ============================================
// DATA SAVING TIPS API
// ============================================
app.get('/api/tips', async (req, res) => {
  try {
    const { data, error } = await supabase.from('data_tips').select('id, tip').eq('active', true).order('id', { ascending: true });
    if (error) return res.status(500).json({ error: error.message });
    res.json({ tips: data || [] });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/admin/api/tips', adminAuth, async (req, res) => {
  try {
    const { data, error } = await supabase.from('data_tips').select('*').order('id', { ascending: false });
    if (error) return res.status(500).json({ error: error.message });
    res.json(data || []);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/admin/api/tips', adminAuth, async (req, res) => {
  try {
    const tip = (req.body && req.body.tip ? String(req.body.tip) : '').trim();
    if (!tip) return res.status(400).json({ error: 'tip is required' });
    const { data, error } = await supabase.from('data_tips').insert({ tip, active: true }).select('*').single();
    if (error) return res.status(500).json({ error: error.message });
    res.json({ success: true, tip: data });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.delete('/admin/api/tips/:id', adminAuth, async (req, res) => {
  try {
    const { error } = await supabase.from('data_tips').delete().eq('id', req.params.id);
    if (error) return res.status(500).json({ error: error.message });
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`DataSaver server running on port ${PORT}`);
  console.log(`API: http://localhost:${PORT}/api/plans`);
  console.log(`Proxy: http://localhost:${PORT}/proxy?url=https://example.com`);
});

