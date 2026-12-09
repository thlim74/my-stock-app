import { NextResponse } from "next/server";
import { getCurrentUser, getServerSupabase } from "@/lib/server-auth";
import { fetchKisMarketInvestorTime } from "@/lib/kis-market-investor";

const KIS_REQUEST_INTERVAL_MS = 1100;
let lastKisRequestAt = 0;

const getCronAuthStatus = (request) => {
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret) return "missing-secret";

  const authorization = request.headers.get("authorization")?.trim();
  return authorization === `Bearer ${secret}` ? "authorized" : "invalid-authorization";
};

const cronAuthErrorResponse = (status) => NextResponse.json(
  {
    error: status === "missing-secret"
      ? "CRON_SECRET 환경 변수가 Production 배포에 적용되지 않았습니다. Vercel에서 값을 저장한 뒤 Production을 다시 배포해 주세요."
      : "Cron Authorization 헤더 값이 Production의 CRON_SECRET과 일치하지 않습니다.",
  },
  { status: 401 },
);

const waitForKisRateLimit = async () => {
  const waitMs = Math.max(0, KIS_REQUEST_INTERVAL_MS - (Date.now() - lastKisRequestAt));
  if (waitMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
  lastKisRequestAt = Date.now();
};

const getKstParts = (date = new Date()) => {
  const values = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: "Asia/Seoul",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(date)
      .filter(({ type }) => type !== "literal")
      .map(({ type, value }) => [type, value]),
  );
  return {
    ...values,
    hour: Number(values.hour),
    minute: Number(values.minute),
  };
};

const getFiveMinuteBucket = () => {
  const parts = getKstParts();
  // The quote endpoint keeps its last cumulative value after close. Store it at
  // the market close rather than creating misleading late-night time buckets.
  if (parts.hour * 60 + parts.minute > 20 * 60) {
    return `${parts.year}-${parts.month}-${parts.day}T20:00:00+09:00`;
  }
  const minute = String(Math.floor(parts.minute / 5) * 5).padStart(2, "0");
  return `${parts.year}-${parts.month}-${parts.day}T${String(parts.hour).padStart(2, "0")}:${minute}:00+09:00`;
};

const isKoreanInvestorStorageWindow = () => {
  const { weekday, hour, minute } = getKstParts();
  if (["Sat", "Sun"].includes(weekday)) return false;
  const currentMinute = hour * 60 + minute;
  return currentMinute >= 8 * 60 + 30;
};

const isBeforeKoreanInvestorSession = () => {
  const { weekday, hour, minute } = getKstParts();
  return ["Sat", "Sun"].includes(weekday) || hour * 60 + minute < 8 * 60 + 30;
};

const isKoreanInvestorRefreshWindow = () => {
  const { weekday, hour, minute } = getKstParts();
  if (["Sat", "Sun"].includes(weekday)) return false;
  const currentMinute = hour * 60 + minute;
  return currentMinute >= 8 * 60 + 30 && currentMinute <= 20 * 60;
};

const getKstDayRange = () => {
  const { year, month, day } = getKstParts();
  const date = `${year}-${month}-${day}`;
  return {
    start: `${date}T00:00:00+09:00`,
    end: `${date}T23:59:59.999+09:00`,
  };
};

const storeAndLoadHistory = async (market, netValues) => {
  try {
    const supabase = getServerSupabase();
    if (netValues && isKoreanInvestorStorageWindow()) {
      const { error } = await supabase
        .from("market_investor_snapshots")
        .upsert(
          {
            market,
            captured_at: getFiveMinuteBucket(),
            net_values: netValues,
          },
          { onConflict: "market,captured_at" },
        );
      if (error) {
        return { history: [], error: `시간별 수급 저장 실패: ${error.message}` };
      }
    }

    const { start, end } = getKstDayRange();
    const { data, error } = await supabase
      .from("market_investor_snapshots")
      .select("captured_at, net_values")
      .eq("market", market)
      .gte("captured_at", start)
      .lte("captured_at", end)
      .order("captured_at", { ascending: false });

    if (error) {
      return { history: [], error: `시간별 수급 이력 조회 실패: ${error.message}` };
    }
    return { history: data || [], error: null };
  } catch (error) {
    return { history: [], error: `시간별 수급 저장소 연결 실패: ${error.message}` };
  }
};

const collectInvestorSnapshots = async (requestedMarket, { forceRefresh = false } = {}) => {
  const markets = requestedMarket === "ALL"
    ? ["KOSPI", "KOSDAQ"]
    : [requestedMarket === "KOSDAQ" ? "KOSDAQ" : "KOSPI"];
  const results = [];

  for (const market of markets) {
    const stored = await storeAndLoadHistory(market, null);
    if (!forceRefresh && !isKoreanInvestorRefreshWindow()) {
      if (stored.history.length > 0 || isBeforeKoreanInvestorSession()) {
        results.push([market, { market, fetchedAt: null, netValues: null, ...stored }]);
        continue;
      }
    }
    await waitForKisRateLimit();
    const data = await fetchKisMarketInvestorTime(market);
    const saved = await storeAndLoadHistory(market, data.netValues);
    results.push([market, { ...data, ...saved, error: saved.error || stored.error }]);
  }

  return requestedMarket === "ALL" ? { markets: Object.fromEntries(results) } : results[0][1];
};

const respondWithSnapshots = async (request, { cron = false } = {}) => {
  try {
    const { searchParams } = new URL(request.url);
    const requestedMarket = searchParams.get("market") || "ALL";
    const data = await collectInvestorSnapshots(requestedMarket, { forceRefresh: cron });
    return NextResponse.json(data, {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (error) {
    return NextResponse.json(
      { error: error.message || "시장별 시간 수급을 불러오지 못했습니다." },
      { status: 502 },
    );
  }
};

export async function GET(request) {
  const cronAuthStatus = getCronAuthStatus(request);
  if (cronAuthStatus === "authorized") {
    return respondWithSnapshots(request, { cron: true });
  }

  // A scheduler supplied an Authorization header, so return a safe diagnostic
  // instead of treating it as an ordinary browser request requiring sign-in.
  if (request.headers.has("authorization")) {
    return cronAuthErrorResponse(cronAuthStatus);
  }

  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "로그인이 필요합니다." }, { status: 401 });
  }
  return respondWithSnapshots(request);
}

export async function POST(request) {
  const cronAuthStatus = getCronAuthStatus(request);
  if (cronAuthStatus !== "authorized") {
    return cronAuthErrorResponse(cronAuthStatus);
  }
  return respondWithSnapshots(request, { cron: true });
}
