// ============================================================
//  /api/_weex.js
//  Shared WEEX helpers: signed requests + aggregated data fetch.
//  The leading underscore prevents Vercel from treating this
//  as a public endpoint (only stats.js, cron-monthly.js and
//  leaderboard.js consume it).
// ============================================================

import crypto from 'crypto';

const WEEX_API = 'https://api-spot.weex.com';

// UIDs whose trading volume is NOT counted anywhere on the site.
// 9654489344 = owner's personal account (biggest trader in the WEEX dashboard).
// Extra UIDs can be added without code via the EXCLUDED_UIDS env var
// (comma separated).
const EXCLUDED_UIDS = new Set([
  '9654489344',
  ...(process.env.EXCLUDED_UIDS || '').split(',').map(s => s.trim()).filter(Boolean)
]);

function signRequest(timestamp, method, requestPath, body, secret) {
  const message = timestamp + method.toUpperCase() + requestPath + (body || '');
  return crypto.createHmac('sha256', secret).update(message).digest('base64');
}

export async function callWeex(path, method = 'GET', body = '') {
  const apiKey = process.env.WEEX_API_KEY;
  const apiSecret = process.env.WEEX_API_SECRET;
  const passphrase = process.env.WEEX_API_PASSPHRASE;

  if (!apiKey || !apiSecret || !passphrase) {
    throw new Error('WEEX API credentials missing');
  }

  const timestamp = Date.now().toString();
  const sign = signRequest(timestamp, method, path, body, apiSecret);

  const response = await fetch(`${WEEX_API}${path}`, {
    method,
    headers: {
      'ACCESS-KEY': apiKey,
      'ACCESS-SIGN': sign,
      'ACCESS-PASSPHRASE': passphrase,
      'ACCESS-TIMESTAMP': timestamp,
      'Content-Type': 'application/json',
      'locale': 'en-US'
    },
    body: method !== 'GET' ? body : undefined
  });

  const text = await response.text();
  if (!response.ok) {
    throw new Error(`WEEX API ${path} ${response.status}: ${text.substring(0, 300)}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`WEEX API ${path} returned non-JSON: ${text.substring(0, 300)}`);
  }
}

// Total registered affiliates (lifetime cumulative).
// FIX: originally called getAffiliateUIDs, which turns out to be a
// different/limited WEEX endpoint that only returns a small subset
// (observed: 10, while the real total is 377). getChannelUserTradeAndAsset
// reports the true total affiliate count in its "total" field regardless
// of the date range queried, so we reuse it here with pageSize=1 to keep
// the call cheap.
export async function countAffiliates() {
  try {
    const now = Date.now();
    const ninetyAgo = now - 90 * 24 * 60 * 60 * 1000;
    const resp = await callWeex(
      `/api/v3/rebate/affiliate/getChannelUserTradeAndAsset?startTime=${ninetyAgo}&endTime=${now}&page=1&pageSize=1`
    );
    const total = resp?.total ?? resp?.data?.total;
    if (typeof total === 'number') return total;
    return 0;
  } catch (err) {
    console.error('[countAffiliates] failed:', err.message);
    return 0;
  }
}

// Aggregate per-user trading data.
// Without args: last 360 days (lifetime cumulative).
// With { fromMs, toMs }: only that range, split into 90-day chunks if needed.
// Returns array of { uid, spotVolume, futuresVolume, totalVolume } sorted desc.
//
// IMPORTANT: if any 90-day window can't be fully paginated (WEEX errors out
// repeatedly on some page), this THROWS instead of silently returning a
// truncated total. Previously a partial failure here produced an
// under-counted "lifetime volume" with zero indication anything was wrong —
// which then tripped the anti-regression guard in stats.js on every run,
// permanently freezing the public cache with no visible cause.
export async function aggregatePerUser(opts = {}) {
  const userMap = new Map();
  const windowSize = 90 * 24 * 60 * 60 * 1000;
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const label = opts.label || 'unlabeled';

  // Build the list of windows to fetch
  const windows = [];
  if (opts.fromMs && opts.toMs) {
    // Custom range: split into 90-day chunks
    let cursor = opts.toMs;
    while (cursor > opts.fromMs) {
      const start = Math.max(opts.fromMs, cursor - windowSize + 1);
      windows.push({ startTime: start, endTime: cursor });
      cursor = start - 1;
    }
  } else {
    // Default: last 360 days
    const now = Date.now();
    for (let i = 0; i < 4; i++) {
      const endTime = now - i * windowSize;
      const startTime = endTime - windowSize + 1;
      windows.push({ startTime, endTime });
    }
  }

  for (const { startTime, endTime } of windows) {
    let page = 1;
    let consecutiveErrors = 0;
    let knownTotalPages = null;  // discovered on the first successful call
    let windowRecords = 0;
    let windowVolume = 0;
    let windowTotal = null;

    while (true) {
      const path = `/api/v3/rebate/affiliate/getChannelUserTradeAndAsset?startTime=${startTime}&endTime=${endTime}&page=${page}&pageSize=100`;
      let resp;
      let errored = false;
      try {
        resp = await callWeex(path);
        consecutiveErrors = 0;
      } catch (err) {
        errored = true;
        consecutiveErrors += 1;
        if (consecutiveErrors <= 3) {
          await sleep(500 * consecutiveErrors);
          continue;
        }
        // FIX: previously this just `break`-ed out of the page loop,
        // silently dropping every remaining page of this window and
        // returning an under-counted total with no error anywhere.
        throw new Error(
          `[aggregatePerUser] window ${startTime}-${endTime} failed at page ${page} ` +
          `after 3 retries: ${err.message}`
        );
      }
      if (errored) continue;

      const records = resp?.records || resp?.data?.records || [];
      windowRecords += records.length;
      const totalRaw = resp?.total ?? resp?.data?.total;
      if (typeof totalRaw === 'number') windowTotal = totalRaw;

      // Read pagination info (coerce to Number in case the API returns strings)
      const totalPagesRaw = resp?.pages ?? resp?.data?.pages;
      const totalPages = Number(totalPagesRaw);
      if (Number.isFinite(totalPages) && totalPages > 0) {
        knownTotalPages = totalPages;
      }

      // Absorb records from this page (unless empty - but keep paginating!)
      for (const r of records) {
        if (!r.uid) continue;
        // Owner's personal account: excluded from every volume figure on the
        // site (totals, month, day, leaderboard, commission estimates).
        if (EXCLUDED_UIDS.has(String(r.uid))) continue;
        const spot = parseFloat(r.spotTradingAmount || 0);
        const futures = parseFloat(r.futuresTradingAmount || 0);
        windowVolume += spot + futures;
        const existing = userMap.get(r.uid) || { uid: r.uid, spotVolume: 0, futuresVolume: 0 };
        existing.spotVolume += spot;
        existing.futuresVolume += futures;
        userMap.set(r.uid, existing);
      }

      // Decide whether to fetch the next page.
      // Priority: use knownTotalPages if the API told us. Otherwise, stop only
      // when we get an empty page.
      if (knownTotalPages !== null) {
        if (page >= knownTotalPages) break;
      } else if (records.length === 0) {
        break;
      }
      page += 1;
      // Small delay between pages to avoid tripping WEEX rate limits —
      // repeated rapid pagination is the most likely cause of the
      // page-N-failed-after-retries errors seen in production.
      await sleep(120);
    }

    console.log(`[aggregatePerUser:${label}] window ${new Date(startTime).toISOString()} -> ${new Date(endTime).toISOString()}: ` +
      `records=${windowRecords}, declaredTotal=${windowTotal}, windowVolume=${Math.round(windowVolume)}`);
  }

  // Build sorted list
  const list = [];
  for (const u of userMap.values()) {
    const total = u.spotVolume + u.futuresVolume;
    if (total > 0) {
      list.push({
        uid: u.uid,
        spotVolume: u.spotVolume,
        futuresVolume: u.futuresVolume,
        totalVolume: total
      });
    }
  }
  list.sort((a, b) => b.totalVolume - a.totalVolume);
  const grandTotal = list.reduce((s, u) => s + u.totalVolume, 0);
  console.log(`[aggregatePerUser:${label}] TOTAL across all windows: uniqueTradersWithVolume=${list.length}, totalVolume=${Math.round(grandTotal)}`);
  return list;
}

// Mask a UID for privacy: keep first 3 + last 4 digits, mask the middle.
//   "7606813926" -> "760***3926"
export function maskUid(uid) {
  const s = String(uid);
  if (s.length <= 7) return s;
  return s.slice(0, 3) + '***' + s.slice(-4);
}
