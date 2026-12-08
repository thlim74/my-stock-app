import { NextResponse } from "next/server";
import { fetchNaverWorldStockQuote } from "@/lib/world-stock-quote";

const isForeignTicker = (code) =>
  code && (code.includes(":") || /^[A-Z]+(?:\.(?:O|N|A))?$/.test(code));

const parseNumber = (value) => {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (value === null || value === undefined) return null;
  const number = Number(String(value).replace(/,/g, ""));
  return Number.isFinite(number) ? number : null;
};

const isKoreanPreOpenWindow = (date = new Date()) => {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Seoul",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const values = Object.fromEntries(
    parts
      .filter(({ type }) => type !== "literal")
      .map(({ type, value }) => [type, value]),
  );
  const hour = Number(values.hour);
  const minute = Number(values.minute);

  return !["Sat", "Sun"].includes(values.weekday) && hour === 8 && minute >= 30;
};

const buildTickerCandidates = (rawCode) => {
  const raw = String(rawCode || "").trim();
  const dotNormalized = raw.split(".")[0];
  const colonNormalized = raw.includes(":") ? raw.split(":").pop() : raw;
  const foreign = isForeignTicker(raw);

  const candidates = foreign
    ? [raw, colonNormalized, dotNormalized]
    : [dotNormalized, raw];

  return [...new Set(candidates.filter(Boolean))];
};

const fetchPrice = async (rawCode) => {
  if (isForeignTicker(rawCode)) {
    const quote = await fetchNaverWorldStockQuote(rawCode);
    return quote
      ? {
          code: rawCode,
          sourceCode: quote.reutersCode,
          price: quote.regularClose,
          previousClose: quote.previousClose,
          preOpen: quote.preOpen,
          regularOpen: quote.regularOpen,
          marketState: quote.marketState,
          ok: true,
        }
      : { code: rawCode, error: "Price not found", ok: false };
  }

  for (const code of buildTickerCandidates(rawCode)) {
    const response = await fetch(
      `https://polling.finance.naver.com/api/realtime?query=SERVICE_ITEM:${code}`,
      {
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        },
        cache: "no-store",
      },
    );

    if (!response.ok) {
      continue;
    }

    const data = await response.json();
    const quote = data?.result?.areas?.[0]?.datas?.[0];
    const price = parseNumber(quote?.nv);

    if (price !== null) {
      return {
        code: rawCode,
        sourceCode: code,
        price,
          previousClose: parseNumber(quote?.pcv),
        // Naver exposes the indicative call-auction price as the current price before 09:00.
        preOpen: isKoreanPreOpenWindow() ? price : null,
        regularOpen: parseNumber(quote?.ov),
        marketState: quote?.ms || null,
        ok: true,
      };
    }
  }

  return { code: rawCode, error: "Price not found", ok: false };
};

export async function POST(request) {
  try {
    const body = await request.json();
    const codes = Array.isArray(body?.codes)
      ? [...new Set(body.codes.map((code) => String(code || "").trim()).filter(Boolean))]
      : [];

    if (codes.length === 0) {
      return NextResponse.json({ prices: [] });
    }

    const prices = await Promise.all(codes.map(fetchPrice));
    return NextResponse.json({ prices });
  } catch (error) {
    return NextResponse.json(
      { error: error.message || "Unknown server error" },
      { status: 500 },
    );
  }
}
