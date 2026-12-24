/**
 * MONEYPULATOR M2 — instrument classification & provider symbol mapping.
 *
 * Responsibilities (directive §2/§3):
 *  - Classify an instrument (from screenshot or user input) into an asset CLASS
 *    so that screenshot-vs-feed comparisons verify instrument IDENTITY before
 *    any numeric comparison (an AAPL chart must never be compared with an FX rate).
 *  - Map a normalized instrument to a provider symbol (Yahoo chart v8 today).
 *
 * Deterministic, synchronous, no network. Unknown stays unknown — never guessed.
 */
'use strict';

// ISO-like currency codes we can recognize as FX legs (not exhaustive; honest).
const CURRENCIES = new Set(['USD', 'EUR', 'GBP', 'JPY', 'CHF', 'AUD', 'NZD', 'CAD', 'SEK', 'NOK',
  'DKK', 'MXN', 'ZAR', 'TRY', 'CNY', 'HKD', 'SGD', 'PLN', 'CZK', 'HUF', 'RON', 'BRL', 'INR',
  'KRW', 'THB', 'ILS', 'ISK', 'MYR', 'PHP', 'IDR', 'RUB', 'NGN', 'KES']);

const METALS = new Set(['XAU', 'XAG', 'XPT', 'XPD']);

/** Normalize any user/vision instrument string to a canonical alphanumeric form. */
function normalizeInstrument(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const up = raw.toUpperCase().trim();
  if (!up || up === 'UNKNOWN') return null;
  // strip provider suffixes like EURUSD=X, strips separators: EUR/USD, EUR-USD, "eur usd"
  let s = up.replace(/=X$/i, '').replace(/[^A-Z0-9]/g, '');
  return s || null;
}

/**
 * Classify a raw instrument string.
 * @returns {{ class: 'fx'|'metal'|'crypto'|'index'|'equity'|'unknown', normalized: string|null, detail: string }}
 */
function classifyInstrument(raw) {
  const n = normalizeInstrument(raw);
  if (!n) return { class: 'unknown', normalized: null, detail: 'no legible instrument' };

  // Metals quoted like FX: XAUUSD, XAGUSD
  if (METALS.has(n.slice(0, 3)) && CURRENCIES.has(n.slice(3))) {
    return { class: 'metal', normalized: n, detail: `precious metal vs ${n.slice(3)}` };
  }
  // Crypto majors quoted against a currency: BTCUSD, ETHUSD...
  const CRYPTO = ['BTC', 'ETH', 'LTC', 'XRP', 'BCH', 'ADA', 'SOL', 'DOGE', 'DOT', 'AVAX'];
  if (CRYPTO.includes(n.slice(0, 3)) || CRYPTO.includes(n.slice(0, 4))) {
    const base = CRYPTO.find(c => n.startsWith(c));
    if (base && CURRENCIES.has(n.slice(base.length))) {
      return { class: 'crypto', normalized: n, detail: `${base} vs ${n.slice(base.length)}` };
    }
  }
  // 6-letter FX pair: both halves must be known currency codes (this is what makes it FX,
  // not merely 6 letters — an arbitrary equity ticker must not be misread as a pair).
  if (n.length === 6 && CURRENCIES.has(n.slice(0, 3)) && CURRENCIES.has(n.slice(3))) {
    return { class: 'fx', normalized: n, detail: `${n.slice(0, 3)}/${n.slice(3)} currency pair` };
  }
  // Known index symbols (Yahoo ^…)
  if (/^\^/.test(raw.toUpperCase().trim()) || ['GSPC', 'NDX', 'DJI', 'VIX', 'FTSE', 'DAX', 'NI225'].includes(n)) {
    return { class: 'index', normalized: n, detail: 'market index' };
  }
  // Anything else alphabetic up to 6 chars: treat as an equity/ETF ticker (honest: class verified by provider call)
  if (/^[A-Z0-9]{1,6}$/.test(n)) {
    return { class: 'equity', normalized: n, detail: 'ticker symbol (class to be confirmed by the provider call)' };
  }
  // Unrecognized form: unknown WITHOUT a normalized symbol — provider calls are refused
  return { class: 'unknown', normalized: null, detail: 'unrecognized symbol form' };
}

/** Yahoo chart-v8 symbol. Only tested mappings; anything else passes through as-is and is labelled. */
function toYahooSymbol(normalized, klass) {
  if (!normalized) return null;
  if (klass === 'fx' || klass === 'metal') return `${normalized}=X`;       // EURUSD -> EURUSD=X
  if (klass === 'crypto') return `${normalized.slice(0, -3)}-${normalized.slice(-3)}`; // BTCUSD -> BTC-USD
  if (klass === 'index') {
    const map = { GSPC: '^GSPC', NDX: '^NDX', DJI: '^DJI', VIX: '^VIX', FTSE: '^FTSE', DAX: '^GDAXI', NI225: '^N225' };
    return map[normalized] || `^${normalized}`;
  }
  return normalized; // equity/other: pass through
}

/** Human display form: EURUSD -> EUR/USD, AAPL -> AAPL. */
function displayInstrument(normalized, klass) {
  if (!normalized) return null;
  if (klass === 'fx') return `${normalized.slice(0, 3)}/${normalized.slice(3)}`;
  if (klass === 'metal') return `${normalized.slice(0, 3)}/${normalized.slice(3)}`;
  return normalized;
}

module.exports = { normalizeInstrument, classifyInstrument, toYahooSymbol, displayInstrument, CURRENCIES };
