import { createClient } from "@supabase/supabase-js";

const TOKEN_PATH = "/oauth2/tokenP";
const INVESTOR_TIME_PATH = "/uapi/domestic-stock/v1/quotations/inquire-investor-time-by-market";
const FUTURES_PRICE_PATH = "/uapi/domestic-futureoption/v1/quotations/inquire-price";
const KOSPI200_FUTURES_CACHE_MS = 30 * 1000;
const KIS_WEBSOCKET_URL = "wss://ops.koreainvestment.com:21000/tryitout/H0MFCNT0";
// KIS KRX-night futures' continuous quote code, used by its REST and WebSocket APIs.
const KOSPI200_NIGHT_FUTURES_CODE = "101W9000";
const KOSPI200_FUTURES_MONTH_CODES = [
  { month: 2, code: "H" },
  { month: 5, code: "M" },
  { month: 8, code: "U" },
  { month: 11, code: "Z" },
];

const MARKET_CODES = {
  // KIS current market-time API codes: KSP/KSQ are market identifiers and
  // 0001 is each market's composite index. The former 999/S001 values return
  // a different legacy aggregation and do not match HTS 0403 market totals.
  KOSPI: { market: "KSP", sector: "0001" },
  KOSDAQ: { market: "KSQ", sector: "1001" },
};

let accessToken = null;
let tokenExpiresAt = 0;
let kospi200FuturesQuote = null;
let kospi200FuturesQuoteAt = 0;
const KOSPI200_NIGHT_FUTURES_CACHE_KEY = "kospi200-night-futures";

const toNumber = (value) => {
  const number = Number(String(value ?? "").replace(/,/g, ""));
  return Number.isFinite(number) ? number : 0;
};

const toNullableNumber = (value) => {
  const number = Number(String(value ?? "").replace(/,/g, ""));
  return Number.isFinite(number) ? number : null;
};

const firstFiniteNumber = (...values) =>
  values.map(toNullableNumber).find((value) => value !== null) ?? null;

const firstPositiveNumber = (...values) =>
  values.map(toNullableNumber).find((value) => value !== null && value > 0) ?? null;

const getKoreaTimeParts = (date = new Date()) => Object.fromEntries(
  new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Seoul",
    year: "numeric",
    month: "numeric",
    day: "numeric",
  }).formatToParts(date)
    .filter(({ type }) => type !== "literal")
    .map(({ type, value }) => [type, Number(value)]),
);

const getSecondThursday = (year, month) => {
  const firstDay = new Date(Date.UTC(year, month, 1)).getUTCDay();
  const firstThursday = 1 + ((4 - firstDay + 7) % 7);
  return firstThursday + 7;
};

// REST price queries require the active quarterly contract (for example 101H7),
// while the WebSocket accepts the continuous KRX-night code 101W9000.
const getCurrentKospi200FuturesCode = () => {
  const now = getKoreaTimeParts();
  let year = now.year;

  for (let cycle = 0; cycle < 2; cycle += 1) {
    for (const contract of KOSPI200_FUTURES_MONTH_CODES) {
      if (year === now.year && contract.month < now.month - 1) continue;
      const expired = year === now.year
        && contract.month === now.month - 1
        && now.day > getSecondThursday(year, contract.month);
      if (!expired) return `101${contract.code}${String(year).at(-1)}`;
    }
    year += 1;
  }

  return "101H7";
};

const getKisConfig = () => {
  const baseUrl = process.env.KIS_BASE_URL?.trim().replace(/\/$/, "");
  const appKey = process.env.KIS_APP_KEY?.trim();
  const appSecret = process.env.KIS_APP_SECRET?.trim();

  if (!baseUrl || !appKey || !appSecret) {
    throw new Error("한국투자증권 API 환경변수가 설정되지 않았습니다.");
  }

  return { baseUrl, appKey, appSecret };
};

const getTokenStore = () => {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceRoleKey) {
    throw new Error("한투 토큰 공유를 위해 SUPABASE_SERVICE_ROLE_KEY 환경변수가 필요합니다.");
  }

  return {
    host: new URL(url).host,
    client: createClient(url, serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    }),
  };
};

const getCachedNightFuturesQuote = async () => {
  try {
    const { client } = getTokenStore();
    const { data, error } = await client
      .from("market_quote_cache")
      .select("value, change_percent, captured_at")
      .eq("quote_key", KOSPI200_NIGHT_FUTURES_CACHE_KEY)
      .maybeSingle();
    if (error || !data) return null;

    const value = toNullableNumber(data.value);
    const changePercent = toNullableNumber(data.change_percent);
    if (!value || changePercent === null) return null;
    return { code: KOSPI200_NIGHT_FUTURES_CODE, value, changePercent, capturedAt: data.captured_at };
  } catch (_error) {
    return null;
  }
};

const saveNightFuturesQuote = async (quote) => {
  try {
    const { client } = getTokenStore();
    await client.from("market_quote_cache").upsert({
      quote_key: KOSPI200_NIGHT_FUTURES_CACHE_KEY,
      value: quote.value,
      change_percent: quote.changePercent,
      captured_at: quote.capturedAt,
      updated_at: new Date().toISOString(),
    });
  } catch (_error) {
    // The live quote remains useful even before the optional durable cache exists.
  }
};

const getStoredToken = async (store, host) => {
  const validAfter = new Date(Date.now() + 5 * 60 * 1000).toISOString();
  const { data, error } = await store
    .from("kis_access_tokens")
    .select("access_token, expires_at")
    .eq("provider", "KIS")
    .gt("expires_at", validAfter)
    .maybeSingle();

  if (error) {
    if (error.code === "42P01" || error.message?.includes("Could not find the table")) {
      throw new Error(`한투 토큰 테이블이 ${host}에 없습니다.`);
    }
    throw new Error(`한투 토큰 저장소 접근 실패: ${error.message}`);
  }
  if (!data?.access_token) return null;

  return {
    token: data.access_token,
    expiresAt: new Date(data.expires_at).getTime(),
  };
};

const getAccessToken = async (config) => {
  if (accessToken && Date.now() < tokenExpiresAt) return accessToken;

  const { client: store, host } = getTokenStore();
  const stored = await getStoredToken(store, host);
  if (stored) {
    accessToken = stored.token;
    tokenExpiresAt = stored.expiresAt;
    return accessToken;
  }

  const response = await fetch(`${config.baseUrl}${TOKEN_PATH}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      grant_type: "client_credentials",
      appkey: config.appKey,
      appsecret: config.appSecret,
    }),
    cache: "no-store",
  });
  const payload = await response.json().catch(() => ({}));

  if (!response.ok || !payload?.access_token) {
    throw new Error(payload?.error_description || "한국투자증권 인증 토큰 발급에 실패했습니다.");
  }

  accessToken = payload.access_token;
  tokenExpiresAt = Date.now() + Math.max((Number(payload.expires_in) || 86400) - 300, 60) * 1000;
  const { error } = await store.from("kis_access_tokens").upsert({
    provider: "KIS",
    access_token: accessToken,
    expires_at: new Date(tokenExpiresAt).toISOString(),
  });
  if (error) {
    throw new Error("한투 토큰을 안전하게 저장하지 못했습니다.");
  }
  return accessToken;
};

const amountSummary = (output, prefix) => ({
  sell: toNumber(output?.[`${prefix}_seln_tr_pbmn`]),
  buy: toNumber(output?.[`${prefix}_shnu_tr_pbmn`]),
  net: toNumber(output?.[`${prefix}_ntby_tr_pbmn`]),
});

export const fetchKisMarketInvestorTime = async (market) => {
  const code = MARKET_CODES[market];
  if (!code) throw new Error("지원하지 않는 시장입니다.");

  const config = getKisConfig();
  const token = await getAccessToken(config);
  const params = new URLSearchParams({
    FID_INPUT_ISCD: code.market,
    FID_INPUT_ISCD_2: code.sector,
  });
  const response = await fetch(`${config.baseUrl}${INVESTOR_TIME_PATH}?${params}`, {
    headers: {
      authorization: `Bearer ${token}`,
      appkey: config.appKey,
      appsecret: config.appSecret,
      tr_id: "FHPTJ04030000",
      custtype: "P",
    },
    cache: "no-store",
  });
  const payload = await response.json().catch(() => ({}));

  if (!response.ok || payload?.rt_cd !== "0") {
    throw new Error(payload?.msg1 || "한국투자증권 시장 수급 조회에 실패했습니다.");
  }

  const output = Array.isArray(payload?.output) ? payload.output[0] : payload?.output || {};
  const netValues = {
    foreign: toNumber(output?.frgn_ntby_tr_pbmn),
    individual: toNumber(output?.prsn_ntby_tr_pbmn),
    institution: toNumber(output?.orgn_ntby_tr_pbmn),
    securities: toNumber(output?.scrt_ntby_tr_pbmn),
    investmentTrust: toNumber(output?.ivtr_ntby_tr_pbmn),
    privateFund: toNumber(output?.pe_fund_ntby_tr_pbmn),
    bank: toNumber(output?.bank_ntby_tr_pbmn),
    insurance: toNumber(output?.insu_ntby_tr_pbmn),
    finance: toNumber(output?.mrbn_ntby_tr_pbmn),
    pension: toNumber(output?.fund_ntby_tr_pbmn),
    otherInstitution: toNumber(output?.etc_orgt_ntby_tr_pbmn),
    // HTS 0403's "기타" column corresponds to the KIS other-corporation
    // amount. The generic etc_ntby field is not supplied by this endpoint.
    otherCorporation: toNumber(output?.etc_corp_ntby_tr_pbmn),
  };
  return {
    market,
    fetchedAt: new Date().toISOString(),
    netValues,
    summary: {
      foreign: amountSummary(output, "frgn"),
      individual: amountSummary(output, "prsn"),
      institution: amountSummary(output, "orgn"),
    },
    institutionDetails: {
      securities: amountSummary(output, "scrt"),
      investmentTrust: amountSummary(output, "ivtr"),
      privateFund: amountSummary(output, "pe_fund"),
      bank: amountSummary(output, "bank"),
      insurance: amountSummary(output, "insu"),
      finance: amountSummary(output, "mrbn"),
      pension: amountSummary(output, "fund"),
      otherInstitution: amountSummary(output, "etc_orgt"),
      otherCorporation: amountSummary(output, "etc_corp"),
    },
  };
};

export const fetchKisKospi200FuturesQuote = async () => {
  if (kospi200FuturesQuote && Date.now() - kospi200FuturesQuoteAt < KOSPI200_FUTURES_CACHE_MS) {
    return kospi200FuturesQuote;
  }

  try {
    const config = getKisConfig();
    const token = await getAccessToken(config);
    const code = getCurrentKospi200FuturesCode();
    const params = new URLSearchParams({
      FID_COND_MRKT_DIV_CODE: "CM",
      FID_INPUT_ISCD: code,
    });
    const response = await fetch(`${config.baseUrl}${FUTURES_PRICE_PATH}?${params}`, {
      headers: {
        authorization: `Bearer ${token}`,
        appkey: config.appKey,
        appsecret: config.appSecret,
        tr_id: "FHMIF10000000",
        custtype: "P",
      },
      cache: "no-store",
    });
    const payload = await response.json().catch(() => ({}));

    if (!response.ok || payload?.rt_cd !== "0") {
      throw new Error(payload?.msg1 || "한국투자증권 코스피200 선물 시세 조회에 실패했습니다.");
    }

    const outputs = [payload?.output1, payload?.output2, payload?.output3, payload?.output]
      .flatMap((output) => (Array.isArray(output) ? output : [output]))
      .filter((output) => output && typeof output === "object");
    const value = firstPositiveNumber(
      ...outputs.map((output) => output?.futs_prpr),
      ...outputs.map((output) => output?.prpr),
      ...outputs.map((output) => output?.stck_prpr),
      ...outputs.map((output) => output?.futs_prdy_clpr),
    );
    const previousClose = firstPositiveNumber(...outputs.map((output) => output?.futs_prdy_clpr));
    const apiChangePercent = firstFiniteNumber(
      ...outputs.map((output) => output?.futs_prdy_ctrt),
      ...outputs.map((output) => output?.prdy_ctrt),
      ...outputs.map((output) => output?.fluctuations_ratio),
    );
    const changePercent =
      apiChangePercent ?? (previousClose ? ((value - previousClose) / previousClose) * 100 : null);
    if (value === null || changePercent === null) {
      throw new Error("한국투자증권 코스피200 선물 시세 형식을 해석하지 못했습니다.");
    }

    kospi200FuturesQuote = { code, value, changePercent, capturedAt: new Date().toISOString() };
    kospi200FuturesQuoteAt = Date.now();
    void saveNightFuturesQuote(kospi200FuturesQuote);
    return kospi200FuturesQuote;
  } catch (error) {
    const cached = await getCachedNightFuturesQuote();
    if (cached) return cached;
    throw error;
  }
};

export const getKisNightFuturesWebSocketApproval = async () => {
  const config = getKisConfig();
  const response = await fetch(`${config.baseUrl}/oauth2/Approval`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      grant_type: "client_credentials",
      appkey: config.appKey,
      secretkey: config.appSecret,
    }),
    cache: "no-store",
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload?.approval_key) {
    throw new Error(payload?.error_description || "한국투자증권 WebSocket 접속키 발급에 실패했습니다.");
  }

  return { approvalKey: payload.approval_key, webSocketUrl: KIS_WEBSOCKET_URL };
};
