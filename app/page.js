"use client";

import React, { useState, useEffect, useMemo, useRef, useCallback } from "react";
import AppHeader from "@/components/app-header";
import AssetSummaryGrid from "@/components/asset-summary-grid";
import AuthManagementTab from "@/components/auth-management-tab";
import CashFlowsTab from "@/components/cash-flows-tab";
import DailyPricesTab from "@/components/daily-prices-tab";
import DailyReturnsTab from "@/components/daily-returns-tab";
import HoldingsTab from "@/components/holdings-tab";
import HoldingsSummaryTab from "@/components/holdings-summary-tab";
import InvestorTrendsTab from "@/components/investor-trends-tab";
import MarketIndexGrid from "@/components/market-index-grid";
import MonthlyReturnsTab from "@/components/monthly-returns-tab";
import PivotHistoryTab from "@/components/pivot-history-tab";
import StockMasterTab from "@/components/stock-master-tab";
import TabNavigation from "@/components/tab-navigation";
import TransactionsTab from "@/components/transactions-tab";
import WatchlistTab from "@/components/watchlist-tab";
import {
  applyManualPrice,
  buildCashPayload,
  buildStockSaveResult,
  buildTransactionPayload,
  createEditableStock,
  createEditableTransaction,
  getSelectableTargets,
  parseCleanNum,
  removeItemByTab,
  removeSelectedByTab,
  toggleAllSelectedIds,
  toggleSelectedId,
  upsertTransaction,
} from "@/lib/crud-utils";
import {
  buildCashCsvRows,
  buildMasterCsvRows,
  buildTransactionsCsvRows,
  downloadCsv,
  parseCashFlowsCsv,
  parseStockMasterCsv,
  parseTransactionsCsv,
  readTextFile,
} from "@/lib/csv-utils";
import { buildPortfolioStats } from "@/lib/portfolio-stats";
import { inferMarketFromTicker, isForeignMarket } from "@/lib/market-utils";
import { buildActiveHoldingQuantities, buildPivotData } from "@/lib/pivot-data";
import {
  createInitialCash,
  createInitialManualPriceForm,
  createInitialStock,
  createInitialTx,
  DEFAULT_STOCK_PRICES as defaultStockPrices,
  INITIAL_LIVE_TICKS,
  INITIAL_STOCK_MASTER,
  STORAGE_KEYS,
} from "@/lib/seed-data";

const DAILY_CLOSE_SYNC_KEY = "ultimate_v39_11_daily_close_sync_final_date";
const ACTIVE_PORTFOLIO_STORAGE_KEY = "ultimate_v39_11_active_portfolio";
const INDEX_REFRESH_MS = 15 * 1000;
const KIS_NIGHT_FUTURES_RECONNECT_MS = 30 * 1000;
const KOSPI200_NIGHT_FUTURES_CACHE_KEY = "kospi200-night-futures-quote";
const INVESTOR_TREND_REFRESH_MS = 20 * 60 * 1000;
const KIS_INVESTOR_TIME_REFRESH_MS = 5 * 60 * 1000;
const LIVE_PRICE_REFRESH_MS = 5 * 1000;
const AFTER_HOURS_REFRESH_MS = 10 * 1000;
const DAILY_CLOSE_SYNC_MS = 60 * 60 * 1000;
const PRICE_GAP_HISTORY_DAYS = 14;
const PRICE_GAP_AFTER_RECORD_MS = 5 * 60 * 1000;
const PRICE_GAP_RETRY_MS = 60 * 1000;

const gapPointTypeToKey = {
  regular_close: "regularClose",
  after_close: "afterClose",
  pre_open: "preOpen",
  regular_open: "regularOpen",
};

const toPositivePrice = (value) => {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
};

const buildPriceGapPointMap = (points = []) => {
  const map = {};

  points.forEach((point) => {
    const code = point?.code;
    const date = point?.date;
    const key = gapPointTypeToKey[point?.pointType || point?.point_type];
    const price = toPositivePrice(point?.price);

    if (!code || !date || !key || price === null) return;

    if (!map[code]) map[code] = {};
    if (!map[code][date]) map[code][date] = {};
    map[code][date][key] = price;
  });

  return map;
};

const formatToday = () => {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
};

const hasMarketValue = (value) =>
  value !== null && value !== undefined && Number.isFinite(Number(value));

const formatMarketValue = (value, { maximumFractionDigits = 2, suffix = "" } = {}) => {
  if (!hasMarketValue(value)) return "-";
  return `${Number(value).toLocaleString(undefined, { maximumFractionDigits })}${suffix}`;
};

const isKoreanNightFuturesSession = () => {
  const time = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Seoul",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date());
  const value = (type) => Number(time.find((part) => part.type === type)?.value);
  const minutes = value("hour") * 60 + value("minute");
  return minutes >= 18 * 60 || minutes < 6 * 60;
};

const formatKoreanQuoteTime = (value) => {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return new Intl.DateTimeFormat("ko-KR", {
    timeZone: "Asia/Seoul",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(date).replace(/\. /g, ".").replace(/\.$/, "");
};

/**
 * [STOCK-MANAGER ULTIMATE FINAL V39.11 - PIVOT FILTER PATCH]
 * - [개선] '보유종목일별' 탭의 시작일/종료일 지정 후 [조회] 버튼 클릭 시 필터링 완벽 바인딩
 * - [보존] 외국주식 시장분류 수정 시 거래단가, 수수료, 세금 통화 자동 변경 스위칭 유지
 * - [준수] 5대 기본 전제 완벽 준수 및 단 한 줄의 생략도 없는 무삭제 완전체 코드
 */

export default function StockManagerUltimateV39_11() {
  const today = formatToday();
  const defaultStartDate = "";

  const [activeTab, setActiveTab] = useState("보유현황");
  const [editingId, setEditingId] = useState(null);
  const [cashEditingId, setCashEditingId] = useState(null);
  const [masterEditingId, setMasterEditingId] = useState(null);
  const [selectedIds, setSelectedIds] = useState([]);
  const [lastUpdate, setLastUpdate] = useState(new Date().toLocaleTimeString());
  const [errorMessage, setErrorMessage] = useState("");
  const [authLoading, setAuthLoading] = useState(true);
  const [authUser, setAuthUser] = useState(null);
  const [authUsers, setAuthUsers] = useState([]);
  const [isPageVisible, setIsPageVisible] = useState(true);
  const [portfolios, setPortfolios] = useState([
    { id: "default", name: "기본 포트폴리오", builtIn: true, userIds: [] },
  ]);
  const [activePortfolioId, setActivePortfolioId] = useState("default");
  const [bootstrapMode, setBootstrapMode] = useState(false);
  const [loginForm, setLoginForm] = useState({ username: "", password: "" });
  const [bootstrapForm, setBootstrapForm] = useState({
    username: "",
    displayName: "관리자",
    password: "",
  });
  const [createUserForm, setCreateUserForm] = useState({
    username: "",
    displayName: "",
    password: "",
    role: "user",
  });
  const [canBootstrap, setCanBootstrap] = useState(true);
  const isAdminUser = authUser?.role === "admin";

  const fileInputRef = useRef(null);
  const tabCashCsvRef = useRef(null);
  const tabTxCsvRef = useRef(null);
  const tabMasterCsvRef = useRef(null);
  const migratedTradeAmountPortfoliosRef = useRef(new Set());
  const lastSavedAppStateRef = useRef("");
  const appStateSaveTimerRef = useRef(null);
  const suppressRemoteSaveCountRef = useRef(0);

  // --- [조회 기간 필터 및 실동작 트리거 상태] ---
  const [startDate, setStartDate] = useState(defaultStartDate);
  const [endDate, setEndDate] = useState(today);
  const [appliedFilter, setAppliedFilter] = useState({
    start: defaultStartDate,
    end: today,
  });

  // --- [기준 가격 및 실시간 틱 데이터] ---
  const [liveTicks, setLiveTicks] = useState(INITIAL_LIVE_TICKS);
  const [indexChangePercents, setIndexChangePercents] = useState({
    kospi: 0,
    kosdaq: 0,
    dow: 0,
    nasdaq: 0,
    nasdaq100Futures: 0,
    sp500: 0,
    exchangeRate: 0,
    philadelphiaSemiconductor: 0,
    ewy: 0,
    us10y: 0,
    vix: 0,
    kospi200NightFutures: 0,
  });
  const [kospi200NightFuturesAsOf, setKospi200NightFuturesAsOf] = useState(null);
  const [kospi200NightFuturesSource, setKospi200NightFuturesSource] = useState(null);
  const [investorTrendData, setInvestorTrendData] = useState(null);
  const [investorTrendLoading, setInvestorTrendLoading] = useState(false);
  const [investorTrendError, setInvestorTrendError] = useState(false);
  const [kisInvestorTimeData, setKisInvestorTimeData] = useState(null);
  const [kisInvestorTimeLoading, setKisInvestorTimeLoading] = useState(false);
  const [kisInvestorTimeError, setKisInvestorTimeError] = useState("");

  const [liveStockPrices, setLiveStockPrices] = useState(defaultStockPrices);
  const [liveStockPreviousCloses, setLiveStockPreviousCloses] = useState({});
  const [preMarketPrices, setPreMarketPrices] = useState({});
  const [preMarketStatus, setPreMarketStatus] = useState({});
  const [afterHoursPrices, setAfterHoursPrices] = useState({});
  const [afterHoursStatus, setAfterHoursStatus] = useState({});
  const [dailyPriceSnapshots, setDailyPriceSnapshots] = useState({});
  const [dailyPriceHistoryMap, setDailyPriceHistoryMap] = useState({});
  const [dailyPriceDetailMap, setDailyPriceDetailMap] = useState({});
  const [priceGapPointsMap, setPriceGapPointsMap] = useState({});
  const [livePriceStatus, setLivePriceStatus] = useState({});
  const recordedGapKeysRef = useRef(new Set());
  const afterGapLastRecordedRef = useRef({});
  const priceGapRetryAfterRef = useRef(0);

  // --- [핵심 데이터 엔티티 상태 배열] ---
  const [transactions, setTransactions] = useState([]);
  const [cashFlows, setCashFlows] = useState([]);
  const [stockMaster, setStockMaster] = useState(INITIAL_STOCK_MASTER);
  const [watchlist, setWatchlist] = useState([]);
  const [cashAdjustment, setCashAdjustment] = useState(0);

  const [isLoaded, setIsLoaded] = useState(false);
  const [loadedPortfolioId, setLoadedPortfolioId] = useState(null);

  // --- [개별 입력 폼 상태 구조 정의] ---
  const [newTx, setNewTx] = useState(() => createInitialTx(today));
  const [newCash, setNewCash] = useState(() => createInitialCash(today));
  const [newStock, setNewStock] = useState(createInitialStock);
  const [newWatch, setNewWatch] = useState({ ticker: "", name: "", market: "KOSPI" });
  const [manualPriceForm, setManualPriceForm] = useState(
    createInitialManualPriceForm,
  );
  const [cashTotalInput, setCashTotalInput] = useState("");

  useEffect(() => {
    const updateVisibility = () => {
      setIsPageVisible(!document.hidden);
    };

    updateVisibility();
    document.addEventListener("visibilitychange", updateVisibility);
    window.addEventListener("focus", updateVisibility);
    window.addEventListener("blur", updateVisibility);

    return () => {
      document.removeEventListener("visibilitychange", updateVisibility);
      window.removeEventListener("focus", updateVisibility);
      window.removeEventListener("blur", updateVisibility);
    };
  }, []);

  const effectiveLivePrices = useMemo(() => {
    const next = { ...liveStockPrices };
    Object.keys(afterHoursPrices || {}).forEach((ticker) => {
      const source = afterHoursStatus?.[ticker]?.source;
      const isAfterSource =
        source === "post" ||
        source === "pre" ||
        source === "naver_after" ||
        source === "naver_world_after" ||
        source === "naver_world_pre";
      if (isAfterSource && Number.isFinite(Number(afterHoursPrices[ticker]))) {
        next[ticker] = Number(afterHoursPrices[ticker]);
      }
    });
    return next;
  }, [liveStockPrices, afterHoursPrices, afterHoursStatus]);

  const refreshDailyPrices = useCallback(async (targetStocks = []) => {
    const codes = targetStocks
      .map((stock) => String(stock?.티커 || "").trim())
      .filter(Boolean);
    const query = codes.length > 0 ? `&codes=${encodeURIComponent(codes.join(","))}` : "";

    // Load the compact per-ticker summary first so holding returns never wait for
    // the full historical dataset.
    const summaryResponse = await fetch(`/api/daily-prices?${query.slice(1)}`, {
      cache: "no-store",
    });
    if (summaryResponse.ok) {
      const summaries = await summaryResponse.json().catch(() => []);
      if (Array.isArray(summaries)) {
        const snapshotMap = {};
        summaries.forEach((snapshot) => {
          const code = String(snapshot?.code || "").trim();
          const latestPrice = Number(snapshot?.latestPrice);
          if (!code || !Number.isFinite(latestPrice)) return;
          snapshotMap[code] = {
            ...snapshot,
            latestPrice,
            latestRegularClose: Number(snapshot?.latestRegularClose ?? latestPrice),
            previousPrice:
              snapshot?.previousPrice === null || snapshot?.previousPrice === undefined
                ? null
                : Number(snapshot.previousPrice),
            previousRegularClose:
              snapshot?.previousRegularClose === null || snapshot?.previousRegularClose === undefined
                ? null
                : Number(snapshot.previousRegularClose),
          };
        });
        setDailyPriceSnapshots(snapshotMap);
      }
    }

    const response = await fetch(`/api/daily-prices?raw=1${query}`, { cache: "no-store" });
    if (!response.ok) {
      throw new Error("일별 종가 데이터를 불러오지 못했습니다.");
    }

    const rows = await response.json();
    if (!Array.isArray(rows)) {
      return;
    }

    const sortedRows = [...rows].sort((a, b) => {
      if (a.code !== b.code) return String(a.code).localeCompare(String(b.code));
      return String(b.date).localeCompare(String(a.date));
    });

    const snapshotMap = {};
    const historyMap = {};
    const detailMap = {};

    sortedRows.forEach((row) => {
      const code = row.code;
      const date = row.date;
      const price = Number(row.price);

      if (!code || !date || !Number.isFinite(price)) return;

      if (!historyMap[code]) {
        historyMap[code] = {};
      }
      historyMap[code][date] = price;
      if (!detailMap[code]) {
        detailMap[code] = {};
      }
      detailMap[code][date] = {
        price,
        regularClose: Number(row.regular_close ?? row.price),
        afterClose:
          row.after_close === null || row.after_close === undefined
            ? null
            : Number(row.after_close),
        preOpen:
          row.pre_open === null || row.pre_open === undefined
            ? null
            : Number(row.pre_open),
        regularOpen:
          row.regular_open === null || row.regular_open === undefined
            ? null
            : Number(row.regular_open),
        source: row.price_source || null,
      };

      if (!snapshotMap[code]) {
        snapshotMap[code] = {
          code,
          latestDate: date,
          latestPrice: price,
          latestRegularClose: Number(row.regular_close ?? row.price),
          latestAfterClose:
            row.after_close === null || row.after_close === undefined
              ? null
              : Number(row.after_close),
          latestPreOpen:
            row.pre_open === null || row.pre_open === undefined
              ? null
              : Number(row.pre_open),
          latestRegularOpen:
            row.regular_open === null || row.regular_open === undefined
              ? null
              : Number(row.regular_open),
          previousDate: null,
          previousPrice: null,
          previousRegularClose: null,
          previousAfterClose: null,
          oldestDate: date,
          rowCount: 1,
        };
      } else {
        snapshotMap[code].rowCount += 1;
        snapshotMap[code].oldestDate = date;
        if (!snapshotMap[code].previousDate) {
          snapshotMap[code].previousDate = date;
          snapshotMap[code].previousPrice = price;
          snapshotMap[code].previousRegularClose = Number(row.regular_close ?? row.price);
          snapshotMap[code].previousAfterClose =
            row.after_close === null || row.after_close === undefined
              ? null
              : Number(row.after_close);
        }
      }
    });

    setDailyPriceSnapshots(snapshotMap);
    setDailyPriceHistoryMap(historyMap);
    setDailyPriceDetailMap(detailMap);
  }, []);

  const mergeLocalTradeAmounts = useCallback((remoteTransactions, savedTxText) => {
    if (!Array.isArray(remoteTransactions) || !savedTxText) {
      return remoteTransactions;
    }

    try {
      const localTransactions = JSON.parse(savedTxText);
      if (!Array.isArray(localTransactions)) {
        return remoteTransactions;
      }
      const localById = new Map(localTransactions.map((tx) => [String(tx.id), tx]));

      return remoteTransactions.map((tx) => {
        const localTx = localById.get(String(tx.id));
        if (!localTx) {
          return tx;
        }
        const remoteHasFixedAmounts = Number(tx.거래환율) || Number(tx.원화계산총액);
        const localHasFixedAmounts = Number(localTx.거래환율) || Number(localTx.원화계산총액);
        if (remoteHasFixedAmounts || !localHasFixedAmounts) {
          return tx;
        }
        return {
          ...tx,
          거래환율: localTx.거래환율,
          원화계산총액: localTx.원화계산총액,
        };
      });
    } catch (_error) {
      return remoteTransactions;
    }
  }, []);

  // 지수 카드는 실제 API 응답을 주기적으로 반영
  useEffect(() => {
    if (!authUser || !isPageVisible) return;
    let cancelled = false;

    const fetchIndices = async () => {
      try {
        const response = await fetch("/api/indices", { cache: "no-store" });
        if (!response.ok) {
          return;
        }

        const items = await response.json();
        if (cancelled || !Array.isArray(items)) {
          return;
        }

        setLiveTicks((prev) => {
          const next = { ...prev };

          items.forEach((item) => {
            if (item?.key && typeof item.value === "number") {
              next[item.key] = item.value;
            }
          });

          return next;
        });

        setIndexChangePercents((prev) => {
          const next = { ...prev };

          items.forEach((item) => {
            if (item?.key && typeof item.changePercent === "number") {
              next[item.key] = item.changePercent;
            }
          });

          return next;
        });

        const nightFutures = items.find(
          (item) =>
            item?.key === "kospi200NightFutures" &&
            Number.isFinite(Number(item.value)) &&
            Number.isFinite(Number(item.changePercent)),
        );
        if (nightFutures) {
          const capturedAt = nightFutures.capturedAt || new Date().toISOString();
          localStorage.setItem(
            KOSPI200_NIGHT_FUTURES_CACHE_KEY,
            JSON.stringify({
              value: Number(nightFutures.value),
              changePercent: Number(nightFutures.changePercent),
              capturedAt,
            }),
          );
          setKospi200NightFuturesAsOf(capturedAt);
          setKospi200NightFuturesSource(nightFutures.source || null);
        }
        setLastUpdate(new Date().toLocaleTimeString());
      } catch (_error) {
        // Keep the previous values on transient fetch failures.
      }
    };

    fetchIndices();
    const timer = setInterval(fetchIndices, INDEX_REFRESH_MS);

    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [authUser, isPageVisible]);

  useEffect(() => {
    if (!authUser || !isPageVisible) return undefined;

    let socket = null;
    let reconnectTimer = null;
    let disposed = false;

    try {
      const savedQuote = JSON.parse(localStorage.getItem(KOSPI200_NIGHT_FUTURES_CACHE_KEY) || "null");
      const value = Number(savedQuote?.value);
      const changePercent = Number(savedQuote?.changePercent);
      if (Number.isFinite(value) && value > 0 && Number.isFinite(changePercent)) {
        setLiveTicks((previous) => ({ ...previous, kospi200NightFutures: value }));
        setIndexChangePercents((previous) => ({ ...previous, kospi200NightFutures: changePercent }));
        setKospi200NightFuturesAsOf(savedQuote.capturedAt || null);
      }
    } catch (_error) {
      localStorage.removeItem(KOSPI200_NIGHT_FUTURES_CACHE_KEY);
    }

    const closeSocket = () => {
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = null;
      if (socket) {
        socket.close();
        socket = null;
      }
    };

    const scheduleReconnect = () => {
      if (disposed || !isKoreanNightFuturesSession() || reconnectTimer) return;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connect();
      }, KIS_NIGHT_FUTURES_RECONNECT_MS);
    };

    const connect = async () => {
      if (disposed || socket || !isKoreanNightFuturesSession()) return;

      try {
        const response = await fetch("/api/kis/night-futures/approval", { method: "POST", cache: "no-store" });
        const approval = await response.json();
        if (!response.ok || !approval?.approvalKey || disposed) {
          scheduleReconnect();
          return;
        }

        socket = new WebSocket(approval.webSocketUrl);
        socket.onopen = () => {
          socket?.send(JSON.stringify({
            header: {
              approval_key: approval.approvalKey,
              custtype: "P",
              tr_type: "1",
              "content-type": "utf-8",
            },
            body: { input: { tr_id: "H0MFCNT0", tr_key: "101W9000" } },
          }));
        };
        socket.onmessage = (event) => {
          const message = String(event.data || "");
          if (!message.startsWith("0|H0MFCNT0|")) return;

          const fields = message.split("|");
          const data = fields.slice(3);
          const changePercent = Number(data[4]);
          const value = Number(data[5]);
          if (!Number.isFinite(value) || value <= 0 || !Number.isFinite(changePercent)) return;

          const capturedAt = new Date().toISOString();
          setLiveTicks((previous) => ({ ...previous, kospi200NightFutures: value }));
          setIndexChangePercents((previous) => ({ ...previous, kospi200NightFutures: changePercent }));
          setKospi200NightFuturesAsOf(capturedAt);
          setKospi200NightFuturesSource("한국투자증권");
          localStorage.setItem(
            KOSPI200_NIGHT_FUTURES_CACHE_KEY,
            JSON.stringify({ value, changePercent, capturedAt }),
          );
        };
        socket.onclose = () => {
          socket = null;
          scheduleReconnect();
        };
        socket.onerror = () => socket?.close();
      } catch (_error) {
        scheduleReconnect();
      }
    };

    const sessionTimer = setInterval(() => {
      if (isKoreanNightFuturesSession()) connect();
      else closeSocket();
    }, KIS_NIGHT_FUTURES_RECONNECT_MS);
    connect();

    return () => {
      disposed = true;
      clearInterval(sessionTimer);
      closeSocket();
    };
  }, [authUser, isPageVisible]);

  useEffect(() => {
    if (!authUser || !isPageVisible || activeTab !== "수급동향") return;
    let cancelled = false;

    const fetchInvestorTrends = async () => {
      setInvestorTrendLoading(true);
      try {
        const response = await fetch("/api/investor-trends", { cache: "no-store" });
        if (!response.ok) throw new Error("Investor trend request failed");
        const data = await response.json();
        if (!cancelled) {
          setInvestorTrendData(data);
          setInvestorTrendError(false);
        }
      } catch (_error) {
        if (!cancelled) setInvestorTrendError(true);
      } finally {
        if (!cancelled) setInvestorTrendLoading(false);
      }
    };

    fetchInvestorTrends();
    const timer = setInterval(fetchInvestorTrends, INVESTOR_TREND_REFRESH_MS);

    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [activeTab, authUser, isPageVisible]);

  useEffect(() => {
    if (!authUser || !isPageVisible || activeTab !== "수급동향") return;
    let cancelled = false;

    const fetchKisInvestorTime = async () => {
      setKisInvestorTimeLoading(true);
      try {
        const response = await fetch("/api/investor-trends/intraday?market=ALL", {
          cache: "no-store",
        });
        const payload = await response.json();
        if (!response.ok) {
          throw new Error(payload?.error || "한투 시장 수급 요청에 실패했습니다.");
        }
        if (!cancelled) {
          setKisInvestorTimeData(payload.markets || {});
          setKisInvestorTimeError("");
        }
      } catch (error) {
        if (!cancelled) setKisInvestorTimeError(error.message || "한투 수급 연결에 실패했습니다.");
      } finally {
        if (!cancelled) setKisInvestorTimeLoading(false);
      }
    };

    fetchKisInvestorTime();
    const timer = setInterval(fetchKisInvestorTime, KIS_INVESTOR_TIME_REFRESH_MS);

    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [activeTab, authUser, isPageVisible]);

  const EXCHANGE_RATE = liveTicks.exchangeRate;

  useEffect(() => {
    const migrationKey = activePortfolioId || "default";
    if (
      !authUser ||
      !isLoaded ||
      transactions.length === 0 ||
      !Number.isFinite(EXCHANGE_RATE) ||
      EXCHANGE_RATE <= 0 ||
      migratedTradeAmountPortfoliosRef.current.has(migrationKey)
    ) {
      return;
    }

    const needsTradeAmountMigration = transactions.some((tx) => {
      const masterMatch = stockMaster.find(
        (stock) => stock.티커 === tx.티커 || stock.종목명 === tx.종목명,
      );
      const market = masterMatch ? masterMatch.시장 : inferMarketFromTicker(tx.티커);
      return (
        isForeignMarket(market, tx.티커) &&
        (!Number(tx.거래환율) || !Number(tx.원화계산총액))
      );
    });

    if (!needsTradeAmountMigration) {
      migratedTradeAmountPortfoliosRef.current.add(migrationKey);
      return;
    }

    migratedTradeAmountPortfoliosRef.current.add(migrationKey);
    suppressRemoteSaveCountRef.current += 1;
    setTransactions((prev) =>
      prev.map((tx) => {
        const masterMatch = stockMaster.find(
          (stock) => stock.티커 === tx.티커 || stock.종목명 === tx.종목명,
        );
        const market = masterMatch ? masterMatch.시장 : inferMarketFromTicker(tx.티커);
        if (
          !isForeignMarket(market, tx.티커) ||
          (Number(tx.거래환율) && Number(tx.원화계산총액))
        ) {
          return tx;
        }

        return buildTransactionPayload({
          newTx: tx,
          editingId: tx.id,
          stockMaster,
          exchangeRate: EXCHANGE_RATE,
        });
      }),
    );
  }, [activePortfolioId, authUser, isLoaded, transactions, stockMaster, EXCHANGE_RATE]);

  const getChangeStr = (pct) =>
    pct >= 0 ? `▲ ${pct.toFixed(2)}%` : `▼ ${Math.abs(pct).toFixed(2)}%`;

  const getPortfolioStorageKey = useCallback(
    (baseKey) => `${baseKey}:${activePortfolioId || "default"}`,
    [activePortfolioId],
  );

  // [전제 5 보존] 로그인/포트폴리오 선택 후 로컬 스토리지 및 원격 상태 복구
  useEffect(() => {
    if (authLoading || !authUser || !activePortfolioId) return;
    let cancelled = false;

    const bootstrapState = async () => {
      setIsLoaded(false);
      setLoadedPortfolioId(null);
      setTransactions([]);
      setCashFlows([]);
      setStockMaster([]);
      setWatchlist([]);
      setCashAdjustment(0);

      const portfolioSuffix = activePortfolioId || "default";
      const savedTx =
        localStorage.getItem(`${STORAGE_KEYS.TX}:${portfolioSuffix}`) ||
        (portfolioSuffix === "default" ? localStorage.getItem(STORAGE_KEYS.TX) : null);
      const savedCash =
        localStorage.getItem(`${STORAGE_KEYS.CASH}:${portfolioSuffix}`) ||
        (portfolioSuffix === "default" ? localStorage.getItem(STORAGE_KEYS.CASH) : null);
      const savedMaster =
        localStorage.getItem(`${STORAGE_KEYS.MASTER}:${portfolioSuffix}`) ||
        (portfolioSuffix === "default" ? localStorage.getItem(STORAGE_KEYS.MASTER) : null);
      const savedWatchlist = localStorage.getItem(`${STORAGE_KEYS.WATCHLIST}:${portfolioSuffix}`);

      try {
        const response = await fetch(
          `/api/app-state?portfolioId=${encodeURIComponent(portfolioSuffix)}`,
          { cache: "no-store" },
        );

        if (response.ok) {
          const remoteState = await response.json();

          if (cancelled) {
            return;
          }

          if (Array.isArray(remoteState.transactions)) {
            setTransactions(mergeLocalTradeAmounts(remoteState.transactions, savedTx));
          } else if (savedTx) {
            setTransactions(JSON.parse(savedTx));
          }

          if (Array.isArray(remoteState.cashFlows)) {
            setCashFlows(remoteState.cashFlows);
          } else if (savedCash) {
            setCashFlows(JSON.parse(savedCash));
          }

          if (Array.isArray(remoteState.stockMaster) && remoteState.stockMaster.length > 0) {
            setStockMaster(remoteState.stockMaster);
          } else if (savedMaster) {
            setStockMaster(JSON.parse(savedMaster));
          }

          if (Array.isArray(remoteState.watchlist)) {
            setWatchlist(remoteState.watchlist);
          } else if (savedWatchlist) {
            setWatchlist(JSON.parse(savedWatchlist));
          }

          setCashAdjustment(Number(remoteState.cashAdjustment) || 0);

          suppressRemoteSaveCountRef.current += 1;
          setIsLoaded(true);
          setLoadedPortfolioId(portfolioSuffix);
          return;
        }
      } catch (_error) {
        // Fall back to local storage if remote state is unavailable.
      }

      if (cancelled) {
        return;
      }

      if (savedTx) setTransactions(JSON.parse(savedTx));
      if (savedCash) setCashFlows(JSON.parse(savedCash));
      if (savedMaster) setStockMaster(JSON.parse(savedMaster));
      if (savedWatchlist) setWatchlist(JSON.parse(savedWatchlist));
      setCashAdjustment(0);
      suppressRemoteSaveCountRef.current += 1;
      setIsLoaded(true);
      setLoadedPortfolioId(portfolioSuffix);
    };

    bootstrapState();

    return () => {
      cancelled = true;
    };
  }, [activePortfolioId, authLoading, authUser, mergeLocalTradeAmounts]);

  // [전제 5 보존] 상태 변경 시 포트폴리오별 스토리지 업데이트
  useEffect(() => {
    if (!isLoaded || !authUser || !activePortfolioId) return;
    if (loadedPortfolioId !== activePortfolioId) return;
    localStorage.setItem(getPortfolioStorageKey(STORAGE_KEYS.TX), JSON.stringify(transactions));
    localStorage.setItem(getPortfolioStorageKey(STORAGE_KEYS.CASH), JSON.stringify(cashFlows));
    localStorage.setItem(getPortfolioStorageKey(STORAGE_KEYS.MASTER), JSON.stringify(stockMaster));
    localStorage.setItem(getPortfolioStorageKey(STORAGE_KEYS.WATCHLIST), JSON.stringify(watchlist));
    localStorage.setItem(ACTIVE_PORTFOLIO_STORAGE_KEY, activePortfolioId);

    if (suppressRemoteSaveCountRef.current > 0) {
      suppressRemoteSaveCountRef.current -= 1;
      return;
    }

    const appStateBody = JSON.stringify({
      transactions,
      cashFlows,
      stockMaster,
      watchlist,
      cashAdjustment,
    });
    const appStateSaveKey = JSON.stringify({
      portfolioId: activePortfolioId,
      transactions,
      cashFlows,
      stockMaster,
      watchlist,
      cashAdjustment,
    });
    if (lastSavedAppStateRef.current === appStateSaveKey) return;

    if (appStateSaveTimerRef.current) {
      clearTimeout(appStateSaveTimerRef.current);
    }

    appStateSaveTimerRef.current = setTimeout(() => {
      fetch(`/api/app-state?portfolioId=${encodeURIComponent(activePortfolioId)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: appStateBody,
      }).catch(() => {
        // Keep local storage as a fallback even if remote save fails.
      });
      lastSavedAppStateRef.current = appStateSaveKey;
    }, 2000);

    return () => {
      if (appStateSaveTimerRef.current) {
        clearTimeout(appStateSaveTimerRef.current);
      }
    };
  }, [
    transactions,
    cashFlows,
    stockMaster,
    watchlist,
    cashAdjustment,
    isLoaded,
    loadedPortfolioId,
    authUser,
    activePortfolioId,
    getPortfolioStorageKey,
  ]);

  const formatNum = (n) => (n ? Math.round(Number(n)).toLocaleString() : "0");
  const formatFloat = (n) =>
    n
      ? Number(n).toLocaleString(undefined, {
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        })
      : "0.00";

  const fetchAuthMe = useCallback(async () => {
    try {
      const response = await fetch("/api/auth/me", { cache: "no-store" });
      const payload = await response.json();
      setAuthUser(payload?.user || null);
    } catch (_error) {
      setAuthUser(null);
    } finally {
      setAuthLoading(false);
    }
  }, []);

  const fetchBootstrapStatus = useCallback(async () => {
    try {
      const response = await fetch("/api/auth/bootstrap", { cache: "no-store" });
      const payload = await response.json();
      if (!response.ok) return;
      setCanBootstrap(Boolean(payload?.canBootstrap));
      if (!payload?.canBootstrap) {
        setBootstrapMode(false);
      }
    } catch (_error) {
      // keep default
    }
  }, []);

  const fetchAdminUsers = useCallback(async () => {
    if (authUser?.role !== "admin") {
      setAuthUsers([]);
      return;
    }
    try {
      const response = await fetch("/api/admin/users", { cache: "no-store" });
      const payload = await response.json();
      if (!response.ok) {
        throw new Error(payload.error || "사용자 목록 조회 실패");
      }
      setAuthUsers(Array.isArray(payload.users) ? payload.users : []);
    } catch (error) {
      alert(error.message || "사용자 목록 조회 실패");
    }
  }, [authUser?.role]);

  const fetchPortfolios = useCallback(async () => {
    if (!authUser) {
      setPortfolios([{ id: "default", name: "기본 포트폴리오", builtIn: true, userIds: [] }]);
      setActivePortfolioId("default");
      return;
    }

    try {
      const response = await fetch("/api/portfolios", { cache: "no-store" });
      const payload = await response.json();
      if (!response.ok) {
        throw new Error(payload.error || "포트폴리오 목록 조회 실패");
      }

      const nextPortfolios = Array.isArray(payload.portfolios) && payload.portfolios.length > 0
        ? payload.portfolios
        : [{ id: "default", name: "기본 포트폴리오", builtIn: true, userIds: [] }];

      setPortfolios(nextPortfolios);
      setActivePortfolioId((current) => {
        const saved = localStorage.getItem(ACTIVE_PORTFOLIO_STORAGE_KEY);
        const preferred = current || saved || "default";
        return nextPortfolios.some((portfolio) => portfolio.id === preferred)
          ? preferred
          : nextPortfolios[0].id;
      });
    } catch (error) {
      alert(error.message || "포트폴리오 목록 조회 실패");
    }
  }, [authUser]);

  useEffect(() => {
    fetchAuthMe();
  }, [fetchAuthMe]);

  useEffect(() => {
    fetchBootstrapStatus();
  }, [fetchBootstrapStatus]);

  useEffect(() => {
    fetchAdminUsers();
  }, [fetchAdminUsers]);

  useEffect(() => {
    fetchPortfolios();
  }, [fetchPortfolios]);

  useEffect(() => {
    if (!authLoading && !authUser) {
      setActiveTab("관리");
    }
  }, [authLoading, authUser]);

  const handleLogin = async () => {
    try {
      const response = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(loginForm),
      });
      const payload = await response.json();
      if (!response.ok) {
        throw new Error(payload.error || "로그인 실패");
      }
      setLoginForm({ username: "", password: "" });
      await fetchAuthMe();
      setActiveTab("보유현황");
      alert("로그인 성공");
    } catch (error) {
      alert(error.message || "로그인 실패");
    }
  };

  const handleLogout = async () => {
    await fetch("/api/auth/logout", { method: "POST" }).catch(() => {});
    setAuthUser(null);
    setAuthUsers([]);
    setPortfolios([{ id: "default", name: "기본 포트폴리오", builtIn: true, userIds: [] }]);
    setActivePortfolioId("default");
    setLoadedPortfolioId(null);
  };

  const handleBootstrapAdmin = async () => {
    try {
      const response = await fetch("/api/auth/bootstrap", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(bootstrapForm),
      });
      const payload = await response.json();
      if (!response.ok) {
        throw new Error(payload.error || "최초 관리자 생성 실패");
      }
      setBootstrapMode(false);
      await fetchBootstrapStatus();
      alert("최초 관리자 생성 완료. 로그인하세요.");
    } catch (error) {
      alert(error.message || "최초 관리자 생성 실패");
    }
  };

  const handleCreateUser = async () => {
    try {
      const response = await fetch("/api/admin/users", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: createUserForm.username,
          displayName: createUserForm.displayName,
          password: createUserForm.password,
          role: createUserForm.role,
          isActive: true,
        }),
      });
      const payload = await response.json();
      if (!response.ok) {
        throw new Error(payload.error || "사용자 추가 실패");
      }
      setCreateUserForm({ username: "", displayName: "", password: "", role: "user" });
      await fetchAdminUsers();
      alert("사용자 추가 완료");
    } catch (error) {
      alert(error.message || "사용자 추가 실패");
    }
  };

  const handleUpdateUser = async (user) => {
    const displayName = prompt("이름 수정", user.display_name || "");
    if (displayName === null) return;
    const role = prompt("권한(admin/user)", user.role || "user");
    if (role === null) return;
    const activeText = prompt("활성화 여부(true/false)", user.is_active ? "true" : "false");
    if (activeText === null) return;
    try {
      const response = await fetch(`/api/admin/users/${user.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: user.username,
          displayName,
          role: role === "admin" ? "admin" : "user",
          isActive: String(activeText).toLowerCase() === "true",
        }),
      });
      const payload = await response.json();
      if (!response.ok) {
        throw new Error(payload.error || "사용자 수정 실패");
      }
      await fetchAdminUsers();
    } catch (error) {
      alert(error.message || "사용자 수정 실패");
    }
  };

  const handleResetPassword = async (user) => {
    const nextPassword = prompt("새 비밀번호(8자 이상)");
    if (!nextPassword) return;
    try {
      const response = await fetch(`/api/admin/users/${user.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: user.username,
          resetPassword: true,
          newPassword: nextPassword,
        }),
      });
      const payload = await response.json();
      if (!response.ok) {
        throw new Error(payload.error || "비밀번호 초기화 실패");
      }
      await fetchAdminUsers();
      alert("비밀번호 초기화 완료");
    } catch (error) {
      alert(error.message || "비밀번호 초기화 실패");
    }
  };

  const handleUnlockAuth = async (user) => {
    if (!confirm(`${user.username} 계정의 로그인 차단을 해제하시겠습니까?`)) return;
    try {
      const response = await fetch(`/api/admin/users/${user.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: user.username, unlockAuth: true }),
      });
      const payload = await response.json();
      if (!response.ok) {
        throw new Error(payload.error || "차단 해제 실패");
      }
      await fetchAdminUsers();
      alert("로그인 차단 해제 완료");
    } catch (error) {
      alert(error.message || "차단 해제 실패");
    }
  };

  const handleDeleteUser = async (user) => {
    if (!confirm(`${user.username} 계정을 삭제하시겠습니까?`)) return;
    try {
      const response = await fetch(`/api/admin/users/${user.id}`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: user.username }),
      });
      const payload = await response.json();
      if (!response.ok) {
        throw new Error(payload.error || "사용자 삭제 실패");
      }
      await fetchAdminUsers();
    } catch (error) {
      alert(error.message || "사용자 삭제 실패");
    }
  };

  const handleCreatePortfolio = async () => {
    const name = prompt("새 포트폴리오 이름", "새 포트폴리오");
    if (!name || !name.trim()) return;

    try {
      const response = await fetch("/api/portfolios", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: name.trim() }),
      });
      const payload = await response.json();
      if (!response.ok) {
        throw new Error(payload.error || "포트폴리오 추가 실패");
      }

      const nextPortfolios = Array.isArray(payload.portfolios) ? payload.portfolios : [];
      if (nextPortfolios.length > 0) {
        setPortfolios(nextPortfolios);
      } else {
        await fetchPortfolios();
      }

      if (payload.portfolio?.id) {
        setActivePortfolioId(payload.portfolio.id);
        localStorage.setItem(ACTIVE_PORTFOLIO_STORAGE_KEY, payload.portfolio.id);
      }
      alert("포트폴리오 추가 완료");
    } catch (error) {
      alert(error.message || "포트폴리오 추가 실패");
    }
  };

  const handlePortfolioChange = (portfolioId) => {
    if (!portfolioId || portfolioId === activePortfolioId) return;
    setIsLoaded(false);
    setLoadedPortfolioId(null);
    setActivePortfolioId(portfolioId);
    localStorage.setItem(ACTIVE_PORTFOLIO_STORAGE_KEY, portfolioId);
    setSelectedIds([]);
    resetForms();
  };

  const handleUpdatePortfolioUsers = async (portfolioId, userIds) => {
    try {
      const response = await fetch("/api/portfolios", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: portfolioId, userIds }),
      });
      const payload = await response.json();
      if (!response.ok) {
        throw new Error(payload.error || "포트폴리오 사용자 지정 실패");
      }
      if (Array.isArray(payload.portfolios)) {
        setPortfolios(payload.portfolios);
      } else {
        await fetchPortfolios();
      }
    } catch (error) {
      alert(error.message || "포트폴리오 사용자 지정 실패");
    }
  };

  // 백업 파일 입출력 핸들러 (JSON)
  const handleDownloadBackup = () => {
    const backupData = {
      transactions,
      cashFlows,
      stockMaster,
      watchlist,
      cashAdjustment,
      exportedAt: new Date().toISOString(),
    };
    const dataStr =
      "data:text/json;charset=utf-8," +
      encodeURIComponent(JSON.stringify(backupData, null, 2));
    const downloadAnchor = document.createElement("a");
    downloadAnchor.setAttribute("href", dataStr);
    downloadAnchor.setAttribute(
      "download",
      `stock_manager_backup_${today}.json`,
    );
    document.body.appendChild(downloadAnchor);
    downloadAnchor.click();
    downloadAnchor.remove();
  };

  const handleUploadBackup = (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (event) => {
      try {
        const parsed = JSON.parse(event.target.result);
        if (!parsed.transactions || !parsed.cashFlows || !parsed.stockMaster) {
          throw new Error("필수 백업 데이터 포맷이 일치하지 않습니다.");
        }
        if (confirm("⚠️ 기존 내역을 전부 파기하고 백업본으로 복구합니까?")) {
          setTransactions(parsed.transactions);
          setCashFlows(parsed.cashFlows);
          setStockMaster(parsed.stockMaster);
          setWatchlist(Array.isArray(parsed.watchlist) ? parsed.watchlist : []);
          setCashAdjustment(Number(parsed.cashAdjustment) || 0);
          setErrorMessage("");
          alert("성공적으로 복구가 완료되었습니다.");
        }
      } catch (err) {
        setErrorMessage(`백업 복구 실패: ${err.message}`);
        alert(`[오류] ${err.message}`);
      }
    };
    reader.readAsText(file);
    e.target.value = "";
  };

  // 개별 탭 엑셀(CSV) 입출력 핸들러 그룹
  const handleDownloadCashCsv = () => {
    const { headers, rows } = buildCashCsvRows(cashFlows);
    downloadCsv(`입출금내역_${today}.csv`, headers, rows);
  };

  const handleUploadCashCsv = async (e) => {
    if (!isAdminUser) {
      alert("일반사용자는 업로드할 수 없습니다.");
      e.target.value = "";
      return;
    }
    const file = e.target.files[0];
    if (!file) return;
    try {
      const text = await readTextFile(file, "UTF-8");
      const list = parseCashFlowsCsv(text);
      if (
        list.length > 0 &&
        confirm(`총 ${list.length}건의 자본 흐름 데이터를 병합합니까?`)
      ) {
        setCashFlows((prev) => [...list, ...prev]);
      }
    } catch (err) {
      alert("입출금 파싱 에러: " + err.message);
    } finally {
      e.target.value = "";
    }
  };

  const handleDownloadTxCsv = () => {
    const { headers, rows } = buildTransactionsCsvRows(transactions);
    downloadCsv(`매매거래내역_${today}.csv`, headers, rows);
  };

  const handleUploadTxCsv = async (e) => {
    if (!isAdminUser) {
      alert("일반사용자는 업로드할 수 없습니다.");
      e.target.value = "";
      return;
    }
    const file = e.target.files[0];
    if (!file) return;
    try {
      const text = await readTextFile(file, "UTF-8");
      const { transactions: list, masterTokens } = parseTransactionsCsv(
        text,
        stockMaster,
      );
      if (
        list.length > 0 &&
        confirm(`총 ${list.length}건의 거래 내역을 파일 추가 반영합니까?`)
      ) {
        if (masterTokens.length > 0) {
          setStockMaster((prev) => [...prev, ...masterTokens]);
        }
        setTransactions((prev) => [...list, ...prev]);
      }
    } catch (err) {
      alert("거래내역 로드 실패: " + err.message);
    } finally {
      e.target.value = "";
    }
  };

  const handleDownloadMasterCsv = () => {
    const { headers, rows } = buildMasterCsvRows(stockMaster);
    downloadCsv(`종목마스터_${today}.csv`, headers, rows);
  };

  const handleUploadMasterCsv = async (e) => {
    if (!isAdminUser) {
      alert("일반사용자는 업로드할 수 없습니다.");
      e.target.value = "";
      return;
    }
    const file = e.target.files[0];
    if (!file) return;
    try {
      const text = await readTextFile(file, "UTF-8");
      const tokens = parseStockMasterCsv(text, stockMaster);
      if (
        tokens.length > 0 &&
        confirm(
          `신규 종목 마스터 데이터 ${tokens.length}개를 일괄 병합합니까?`,
        )
      ) {
        setStockMaster((prev) => [...prev, ...tokens]);
      }
    } catch (err) {
      alert("마스터 파일 파싱 오류: " + err.message);
    } finally {
      e.target.value = "";
    }
  };

  // ==========================================================
  // [자산 및 수익률 실시간 연산 파이프라인 프레임워크]
  // ==========================================================
  const stats = useMemo(
    () =>
      buildPortfolioStats({
        transactions,
        cashFlows,
        exchangeRate: EXCHANGE_RATE,
        // Holdings day return must use the same regular-session quote shown in Daily Prices.
        // After-hours quotes are displayed separately in afterMarketMetrics.
        liveStockPrices,
        dailyPriceHistoryMap,
        stockMaster,
        today,
        cashAdjustment,
      }),
    [
      transactions,
      cashFlows,
      EXCHANGE_RATE,
      liveStockPrices,
      dailyPriceHistoryMap,
      stockMaster,
      today,
      cashAdjustment,
    ],
  );

  const afterMarketMetrics = useMemo(() => {
    let closeEvaluation = 0;
    let afterEvaluation = 0;

    stats.holdingList.forEach((holding) => {
      const snapshot = dailyPriceSnapshots?.[holding.티커];
      const latestDate = snapshot?.latestDate || today;
        const referenceClose = snapshot?.latestPrice ?? holding.현재가;
      const qty = Number(holding.보유수량) || 0;
      const isForeign = isForeignMarket(holding.시장, holding.티커);
      const afterPriceRaw =
        afterHoursPrices[holding.티커] !== undefined
          ? Number(afterHoursPrices[holding.티커])
          : liveStockPrices[holding.티커] !== undefined
            ? Number(liveStockPrices[holding.티커])
            : Number(holding.현재가);
      const afterPrice = Number.isFinite(afterPriceRaw)
        ? afterPriceRaw
        : Number(holding.현재가);

      if (isForeign) {
        closeEvaluation += qty * Number(referenceClose) * EXCHANGE_RATE;
        afterEvaluation += qty * afterPrice * EXCHANGE_RATE;
      } else {
        closeEvaluation += qty * Number(referenceClose);
        afterEvaluation += qty * afterPrice;
      }
    });

    const closeAsset = closeEvaluation + Number(stats.cashBalance || 0);
    const afterAsset = afterEvaluation + Number(stats.cashBalance || 0);
    const closeProfitAmount = closeAsset - Number(stats.netInvestment || 0);
    const afterProfitAmount = afterAsset - Number(stats.netInvestment || 0);
    const closeProfitRate =
      Number(stats.netInvestment || 0) > 0
        ? (closeProfitAmount / Number(stats.netInvestment)) * 100
        : 0;
    const afterProfitRate =
      Number(stats.netInvestment || 0) > 0
        ? (afterProfitAmount / Number(stats.netInvestment)) * 100
        : 0;

    return {
      closeEvaluation: Math.round(closeEvaluation),
      closeAsset: Math.round(closeAsset),
      closeProfitAmount: Math.round(closeProfitAmount),
      closeProfitRate,
      afterEvaluation: Math.round(afterEvaluation),
      afterAsset: Math.round(afterAsset),
      afterProfitAmount: Math.round(afterProfitAmount),
      afterProfitRate,
      deltaAsset: Math.round(afterAsset - closeAsset),
      deltaProfitAmount: Math.round(afterProfitAmount - closeProfitAmount),
    };
  }, [stats, dailyPriceSnapshots, liveStockPrices, afterHoursPrices, today, EXCHANGE_RATE]);

  // ==========================================
  // [조회 버튼 클릭 시 실시간 작동하도록 버그 전면 해결 피벗 연산 체계]
  // ==========================================
  const pivotData = useMemo(
    () =>
      buildPivotData({
        allDates: stats.allDates,
        holdingList: stats.holdingList,
        transactions,
        stockMaster,
        liveStockPrices,
        dailyPriceHistoryMap,
        exchangeRate: EXCHANGE_RATE,
        appliedFilter,
        today,
      }),
    [
      stats.allDates,
      stats.holdingList,
      transactions,
      stockMaster,
      liveStockPrices,
      dailyPriceHistoryMap,
      EXCHANGE_RATE,
      appliedFilter,
      today,
    ],
  );

  const activeHoldingQuantities = useMemo(
    () => buildActiveHoldingQuantities(stats.holdingList),
    [stats.holdingList],
  );

  const activeHoldingTargetKey = useMemo(
    () =>
      stockMaster
        .filter((stock) => (activeHoldingQuantities[stock.종목명] || 0) > 0)
        .map((stock) => `${stock.티커}:${stock.종목명}:${activeHoldingQuantities[stock.종목명]}`)
        .sort()
        .join("|"),
    [stockMaster, activeHoldingQuantities],
  );

  const activeHoldingStocks = useMemo(
    () => stockMaster.filter((stock) => (activeHoldingQuantities[stock.종목명] || 0) > 0),
    [stockMaster, activeHoldingTargetKey],
  );
  const activeHoldingSyncList = useMemo(
    () => activeHoldingStocks.map((stock) => ({ 티커: stock.티커 })),
    [activeHoldingStocks],
  );
  const activeQuoteStocks = useMemo(() => {
    const byTicker = new Map();
    activeHoldingStocks.forEach((stock) => {
      byTicker.set(stock.티커, stock);
    });
    watchlist.forEach((stock) => {
      const ticker = String(stock?.ticker || "").trim().toUpperCase();
      if (!ticker || byTicker.has(ticker)) return;
      byTicker.set(ticker, {
        티커: ticker,
        종목명: stock.name || ticker,
        시장: stock.market || inferMarketFromTicker(ticker),
      });
    });
    return [...byTicker.values()];
  }, [activeHoldingStocks, watchlist]);
  const activeQuoteTargetKey = useMemo(
    () => activeQuoteStocks.map((stock) => stock.티커).sort().join("|"),
    [activeQuoteStocks],
  );

  useEffect(() => {
    if (!authUser || !isPageVisible || activeHoldingStocks.length === 0) return;
    refreshDailyPrices(activeHoldingStocks).catch(() => {
      // The compact summary may already be available even if historical data is delayed.
    });
  }, [authUser, isPageVisible, activeHoldingStocks, activeHoldingTargetKey, refreshDailyPrices]);

  const refreshPriceGapPoints = useCallback(async (targetStocks = activeHoldingStocks) => {
    const codes = targetStocks
      .map((stock) => String(stock.티커 || "").trim())
      .filter(Boolean);

    if (codes.length === 0) {
      setPriceGapPointsMap({});
      return;
    }

    const response = await fetch(
      `/api/price/gap?days=${PRICE_GAP_HISTORY_DAYS}&codes=${encodeURIComponent(codes.join(","))}`,
      { cache: "no-store" },
    );
    if (!response.ok) return;

    const payload = await response.json().catch(() => ({}));
    if (payload?.missingTable) {
      priceGapRetryAfterRef.current = Date.now() + PRICE_GAP_RETRY_MS;
      return;
    }
    priceGapRetryAfterRef.current = 0;
    setPriceGapPointsMap(buildPriceGapPointMap(payload?.points || []));
  }, [activeHoldingStocks]);

  const recordPriceGapPoints = useCallback(async (points = [], { refresh = false } = {}) => {
    if (Date.now() < priceGapRetryAfterRef.current) return false;
    if (points.length === 0) return false;

    const response = await fetch("/api/price/gap", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ points }),
      cache: "no-store",
    });

    if (!response.ok) return false;
    const payload = await response.json().catch(() => ({}));
    if (payload?.missingTable) {
      priceGapRetryAfterRef.current = Date.now() + PRICE_GAP_RETRY_MS;
      return false;
    }
    priceGapRetryAfterRef.current = 0;

    if (refresh) {
      await refreshPriceGapPoints(activeHoldingStocks);
    }
    return true;
  }, [activeHoldingStocks, refreshPriceGapPoints]);

  const buildRecordableGapPoints = useCallback((points = []) => {
    const now = Date.now();
    const accepted = [];
    const successMarks = [];

    points.forEach((point) => {
      const code = String(point?.code || "").trim();
      const date = String(point?.date || "").trim();
      const pointType = String(point?.pointType || "").trim();
      const price = toPositivePrice(point?.price);
      if (!code || !date || !pointType || price === null) return;

      const key = `${code}:${date}:${pointType}`;
      if (pointType === "regular_open" || pointType === "pre_open") {
        if (recordedGapKeysRef.current.has(key)) return;
        accepted.push({ ...point, code, date, pointType, price });
        successMarks.push(() => recordedGapKeysRef.current.add(key));
        return;
      }

      if (pointType === "after_close") {
        const last = afterGapLastRecordedRef.current[key];
        if (
          last &&
          now - last.recordedAt < PRICE_GAP_AFTER_RECORD_MS &&
          Number(last.price) === price
        ) {
          return;
        }
        accepted.push({ ...point, code, date, pointType, price });
        successMarks.push(() => {
          afterGapLastRecordedRef.current[key] = { price, recordedAt: now };
        });
        return;
      }

      if (pointType === "regular_close") {
        const closeKey = `${key}:${price}`;
        if (recordedGapKeysRef.current.has(closeKey)) return;
        accepted.push({ ...point, code, date, pointType, price });
        successMarks.push(() => recordedGapKeysRef.current.add(closeKey));
      }
    });

    return { points: accepted, markSuccess: () => successMarks.forEach((mark) => mark()) };
  }, []);

  useEffect(() => {
    if (!authUser || activeHoldingStocks.length === 0) {
      setPriceGapPointsMap({});
      return;
    }

    refreshPriceGapPoints(activeHoldingStocks).catch(() => {
      // Keep the chart usable if the optional price-gap table has not been created yet.
    });
  }, [authUser, activeHoldingStocks, refreshPriceGapPoints]);

  useEffect(() => {
    if (!authUser || !isPageVisible || activeHoldingStocks.length === 0) return;

    let cancelled = false;
    const syncDailyClose = async () => {
      const syncKey = `${DAILY_CLOSE_SYNC_KEY}:${activePortfolioId || "default"}`;
      const syncedDate = localStorage.getItem(syncKey);
      if (syncedDate === `final:${today}`) return;

      try {
        const response = await fetch("/api/price/daily", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            latestOnly: true,
            transactions,
            stockMaster,
            holdingList: activeHoldingSyncList,
          }),
        });
        const payload = await response.json().catch(() => ({}));
        if (cancelled) return;
        const finalizedDates = Array.isArray(payload?.finalizedDates) ? payload.finalizedDates : [];
        if (finalizedDates.includes(today)) {
          localStorage.setItem(syncKey, `final:${today}`);
        }
        await refreshDailyPrices(activeHoldingStocks);
        await refreshPriceGapPoints(activeHoldingStocks);
      } catch (_error) {
        // Try again on next visible session if this attempt fails.
      }
    };

    syncDailyClose();
    const timer = setInterval(syncDailyClose, DAILY_CLOSE_SYNC_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [
    activeHoldingStocks.length,
    activeHoldingStocks,
    activeHoldingTargetKey,
    activeHoldingSyncList,
    activePortfolioId,
    authUser,
    isPageVisible,
    refreshDailyPrices,
    refreshPriceGapPoints,
    stockMaster,
    today,
    transactions,
  ]);

  useEffect(() => {
    if (activeTab !== "입출금") {
      return;
    }
    setCashTotalInput(String(Math.round(stats.cashBalance || 0)));
  }, [stats.cashBalance, activeTab]);

  useEffect(() => {
    if (!authUser || !isPageVisible) return;
    let cancelled = false;

    const fetchLivePrices = async () => {
      const targetStocks = activeQuoteStocks;

      if (targetStocks.length === 0) {
        return;
      }

      const response = await fetch("/api/price/batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ codes: targetStocks.map((stock) => stock.티커) }),
        cache: "no-store",
      });

      if (!response.ok) {
        return;
      }

      const payload = await response.json().catch(() => ({}));
      const priceMap = new Map(
        (Array.isArray(payload?.prices) ? payload.prices : []).map((item) => [
          item.code,
          item,
        ]),
      );

      if (cancelled) {
        return;
      }

      setLiveStockPrices((prev) => {
        const next = { ...prev };

        targetStocks.forEach((stock) => {
          const item = priceMap.get(stock.티커);
          if (item?.ok && Number.isFinite(Number(item.price))) {
            next[stock.티커] = Number(item.price);
          }
        });

        return next;
      });
      setLiveStockPreviousCloses((prev) => {
        const next = { ...prev };
        targetStocks.forEach((stock) => {
          const previousClose = Number(priceMap.get(stock.티커)?.previousClose);
          if (Number.isFinite(previousClose) && previousClose > 0) {
            next[stock.티커] = previousClose;
          }
        });
        return next;
      });
      setLivePriceStatus(() => {
        const next = {};

        targetStocks.forEach((stock) => {
          const item = priceMap.get(stock.티커);

          if (item?.ok && Number.isFinite(Number(item.price))) {
            next[stock.티커] = {
              ok: true,
              message: `실시간 수신 (${item.sourceCode || stock.티커})`,
            };
            return;
          }

          next[stock.티커] = {
            ok: false,
            message: item?.error || "실시간 수신 실패",
          };
        });

        return next;
      });
      setPreMarketPrices(() => {
        const next = {};
        targetStocks.forEach((stock) => {
          const preOpen = toPositivePrice(priceMap.get(stock.티커)?.preOpen);
          if (preOpen !== null) next[stock.티커] = preOpen;
        });
        return next;
      });
      setPreMarketStatus(() => {
        const next = {};
        targetStocks.forEach((stock) => {
          const item = priceMap.get(stock.티커);
          const preOpen = toPositivePrice(item?.preOpen);
          next[stock.티커] = {
            active: item?.ok && preOpen !== null,
            message:
              item?.ok && preOpen !== null
                ? "사전장 예상체결가 수신"
                : "사전장 외 시간",
          };
        });
        return next;
      });
      setLastUpdate(new Date().toLocaleTimeString());

      const candidateGapPoints = [];
      targetStocks.forEach((stock) => {
        const item = priceMap.get(stock.티커);
        const preOpen = toPositivePrice(item?.preOpen);
        if (item?.ok && preOpen !== null) {
          candidateGapPoints.push({
            code: stock.티커,
            date: today,
            pointType: "pre_open",
            price: preOpen,
            source: item?.sourceCode
              ? `live_pre_open:${item.sourceCode}`
              : "live_pre_open",
          });
        }

        const regularOpen = toPositivePrice(item?.regularOpen);
        if (item?.ok && regularOpen !== null) {
          candidateGapPoints.push({
            code: stock.티커,
            date: today,
            pointType: "regular_open",
            price: regularOpen,
            source: item?.sourceCode ? `live_open:${item.sourceCode}` : "live_open",
          });
        }
      });

      const recordable = buildRecordableGapPoints(candidateGapPoints);
      if (recordable.points.length > 0) {
        const saved = await recordPriceGapPoints(recordable.points, { refresh: true });
        if (saved) recordable.markSuccess();
      }
    };

    fetchLivePrices();
    const timer = setInterval(fetchLivePrices, LIVE_PRICE_REFRESH_MS);

    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [
    authUser,
    isPageVisible,
    activeQuoteStocks,
    activeQuoteTargetKey,
    buildRecordableGapPoints,
    recordPriceGapPoints,
    today,
  ]);

  useEffect(() => {
    if (!authUser || !isPageVisible) return;
    let cancelled = false;

    const fetchAfterHours = async () => {
      const targetStocks = activeHoldingStocks;

      if (targetStocks.length === 0) {
        if (!cancelled) {
          setAfterHoursPrices({});
          setAfterHoursStatus({});
        }
        return;
      }

      const response = await fetch("/api/price/after/batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ codes: targetStocks.map((stock) => stock.티커) }),
        cache: "no-store",
      });
      if (!response.ok) {
        return;
      }

      const payload = await response.json().catch(() => ({}));
      const quoteMap = new Map(
        (Array.isArray(payload?.quotes) ? payload.quotes : []).map((item) => [
          item.code,
          item,
        ]),
      );

      if (cancelled) return;

      setAfterHoursPrices((prev) => {
        const next = { ...prev };
        targetStocks.forEach((stock) => {
          const item = quoteMap.get(stock.티커);
          if (
            item?.ok &&
            Number.isFinite(Number(item?.afterPrice))
          ) {
            next[stock.티커] = Number(item.afterPrice);
          }
        });
        return next;
      });

      setAfterHoursStatus(() => {
        const next = {};
        targetStocks.forEach((stock) => {
          const item = quoteMap.get(stock.티커);
          if (
            item?.ok &&
            Number.isFinite(Number(item?.afterPrice))
          ) {
            next[stock.티커] = {
              ok: true,
              source: item?.source || "after",
            };
          } else {
            next[stock.티커] = {
              ok: false,
              source: "none",
            };
          }
        });
        return next;
      });

      const candidateGapPoints = [];
      targetStocks.forEach((stock) => {
        const item = quoteMap.get(stock.티커);
        if (!item?.ok) return;

        const regularOpen = toPositivePrice(item?.regularOpen);
        if (regularOpen !== null) {
          candidateGapPoints.push({
            code: stock.티커,
            date: today,
            pointType: "regular_open",
            price: regularOpen,
            source: item?.source ? `after_regular_open:${item.source}` : "after_regular_open",
          });
        }

        const preOpen = toPositivePrice(item?.preOpen);
        const preOpenFallback =
          item?.source === "pre" ? toPositivePrice(item?.afterPrice) : null;
        if (preOpen !== null || preOpenFallback !== null) {
          candidateGapPoints.push({
            code: stock.티커,
            date: today,
            pointType: "pre_open",
            price: preOpen ?? preOpenFallback,
            source: item?.source ? `after_pre_open:${item.source}` : "after_pre_open",
          });
        }

        const isAfterMarketSource =
          item?.source === "post" || item?.source === "naver_after";
        const afterClose = toPositivePrice(item?.afterPrice);
        if (isAfterMarketSource && afterClose !== null) {
          candidateGapPoints.push({
            code: stock.티커,
            date: today,
            pointType: "after_close",
            price: afterClose,
            source: item?.source || "after_close",
          });
        }
      });

      const recordable = buildRecordableGapPoints(candidateGapPoints);
      if (recordable.points.length > 0) {
        const saved = await recordPriceGapPoints(recordable.points, { refresh: true });
        if (saved) recordable.markSuccess();
      }
    };

    fetchAfterHours();
    const timer = setInterval(fetchAfterHours, AFTER_HOURS_REFRESH_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [
    authUser,
    isPageVisible,
    activeHoldingStocks,
    activeHoldingTargetKey,
    buildRecordableGapPoints,
    recordPriceGapPoints,
    today,
  ]);

  const marketIndexItems = useMemo(
    () => [
      {
        n: "KOSPI 지수",
        v: liveTicks.kospi.toLocaleString(),
        d: getChangeStr(indexChangePercents.kospi),
        up: indexChangePercents.kospi >= 0,
      },
      {
        n: "KOSDAQ 지수",
        v: liveTicks.kosdaq.toLocaleString(),
        d: getChangeStr(indexChangePercents.kosdaq),
        up: indexChangePercents.kosdaq >= 0,
      },
      {
        n: "다우존스 지수",
        v: liveTicks.dow.toLocaleString(),
        d: getChangeStr(indexChangePercents.dow),
        up: indexChangePercents.dow >= 0,
      },
      {
        n: "나스닥 종합지수",
        v: liveTicks.nasdaq.toLocaleString(),
        d: getChangeStr(indexChangePercents.nasdaq),
        up: indexChangePercents.nasdaq >= 0,
      },
      {
        n: "S&P 500 지수",
        v: liveTicks.sp500.toLocaleString(),
        d: getChangeStr(indexChangePercents.sp500),
        up: indexChangePercents.sp500 >= 0,
      },
      {
        n: "필라델피아 반도체지수",
        v: formatMarketValue(liveTicks.philadelphiaSemiconductor),
        d: getChangeStr(indexChangePercents.philadelphiaSemiconductor),
        up: indexChangePercents.philadelphiaSemiconductor >= 0,
        available: hasMarketValue(liveTicks.philadelphiaSemiconductor),
      },
      {
        n: "미국 국채 10년물 금리",
        v: formatMarketValue(liveTicks.us10y, { maximumFractionDigits: 3, suffix: "%" }),
        d: getChangeStr(indexChangePercents.us10y),
        up: indexChangePercents.us10y >= 0,
        available: hasMarketValue(liveTicks.us10y),
      },
      {
        n: "코스피200 야간선물",
        v: formatMarketValue(liveTicks.kospi200NightFutures),
        d: getChangeStr(indexChangePercents.kospi200NightFutures),
        up: indexChangePercents.kospi200NightFutures >= 0,
        available: hasMarketValue(liveTicks.kospi200NightFutures),
        asOf: kospi200NightFuturesSource?.includes("지연")
          ? kospi200NightFuturesSource
          : kospi200NightFuturesAsOf
            ? `야간 ${formatKoreanQuoteTime(kospi200NightFuturesAsOf)} 기준`
            : null,
        unavailableLabel: isKoreanNightFuturesSession()
          ? "야간 시세 연결 중"
          : "야간장 종료",
      },
      {
        n: "나스닥100 선물",
        v: liveTicks.nasdaq100Futures.toLocaleString(),
        d: getChangeStr(indexChangePercents.nasdaq100Futures),
        up: indexChangePercents.nasdaq100Futures >= 0,
      },
      {
        n: "EWY (MSCI 한국 ETF)",
        v: formatMarketValue(liveTicks.ewy),
        d: getChangeStr(indexChangePercents.ewy),
        up: indexChangePercents.ewy >= 0,
        available: hasMarketValue(liveTicks.ewy),
      },
      {
        n: "VIX (공포지수)",
        v: formatMarketValue(liveTicks.vix),
        d: getChangeStr(indexChangePercents.vix),
        up: indexChangePercents.vix >= 0,
        available: hasMarketValue(liveTicks.vix),
      },
      {
        n: "원/달러 환율",
        v: liveTicks.exchangeRate.toLocaleString() + " 원",
        d: getChangeStr(indexChangePercents.exchangeRate),
        up: indexChangePercents.exchangeRate >= 0,
      },
    ],
    [liveTicks, indexChangePercents, kospi200NightFuturesAsOf, kospi200NightFuturesSource],
  );

  // [조회] 버튼 핸들러 연결
  const handleExecuteSearch = () => {
    setAppliedFilter({ start: startDate, end: endDate });
  };

  // [CRUD 인터랙션 데이터 제어 그룹]
  const triggerEditTx = (item) => {
    if (!isAdminUser) {
      alert("일반사용자는 수정할 수 없습니다.");
      return;
    }
    setEditingId(item.id);
    setNewTx(createEditableTransaction(item));
  };

  const triggerEditMaster = (item) => {
    if (!isAdminUser) {
      alert("일반사용자는 수정할 수 없습니다.");
      return;
    }
    setMasterEditingId(item.id);
    setNewStock(createEditableStock(item));
  };

  const handleApplyManualPrice = () => {
    if (!manualPriceForm.티커 || !manualPriceForm.가격) {
      alert("종목 및 단가를 재확인하세요.");
      return;
    }
    setLiveStockPrices((prev) => applyManualPrice(prev, manualPriceForm));
    setManualPriceForm({ ...manualPriceForm, 가격: "" });
  };

  const handleCollectDailyPriceHistory = async () => {
    if (!isAdminUser) {
      alert("일반사용자는 실행할 수 없습니다.");
      return;
    }
    try {
      const response = await fetch("/api/price/daily", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          transactions,
          stockMaster,
          holdingList: stats.holdingList,
        }),
      });

      const result = await response.json();

      if (!response.ok) {
        throw new Error(result.error || "종가 이력 수집에 실패했습니다.");
      }

      await refreshDailyPrices(activeHoldingStocks);
      await refreshPriceGapPoints(activeHoldingStocks);

      const messageText = result.message ? `\n사유: ${result.message}` : "";
      const targetText =
        typeof result.targets === "number" ? `\n수집 대상 종목 수: ${result.targets}` : "";
      const skippedText =
        Array.isArray(result.skipped) && result.skipped.length > 0
          ? `\n제외 종목: ${result.skipped.map((item) => `${item.code}(${item.reason})`).join(", ")}`
          : "";

      alert(
        `종가 이력 수집 완료\n저장 건수: ${result.updated || 0}${targetText}${messageText}${skippedText}`,
      );
    } catch (error) {
      alert(error.message || "종가 이력 수집에 실패했습니다.");
    }
  };

  const saveTx = () => {
    if (!isAdminUser) {
      alert("일반사용자는 저장할 수 없습니다.");
      return;
    }
    setErrorMessage("");
    if (!newTx.종목명) {
      setErrorMessage("종목 식별 인자가 누락되었습니다.");
      return;
    }
    const payload = buildTransactionPayload({
      newTx,
      editingId,
      stockMaster,
      exchangeRate: EXCHANGE_RATE,
    });
    setTransactions(upsertTransaction(transactions, editingId, payload));
    resetForms();
  };

  const saveCash = () => {
    if (!isAdminUser) {
      alert("일반사용자는 저장할 수 없습니다.");
      return;
    }
    const payload = buildCashPayload(newCash);
    if (!payload) return;
    const nextPayload = { ...payload, id: cashEditingId || payload.id };
    if (cashEditingId) {
      setCashFlows(
        cashFlows.map((item) => (item.id === cashEditingId ? nextPayload : item)),
      );
    } else {
      setCashFlows([nextPayload, ...cashFlows]);
    }
    resetForms();
  };

  const triggerEditCash = (item) => {
    if (!isAdminUser) {
      alert("일반사용자는 수정할 수 없습니다.");
      return;
    }
    setCashEditingId(item.id);
    setNewCash({
      날짜: item.날짜,
      구분: item.구분,
      금액: String(item.금액),
      메모: item.메모 || "",
    });
  };

  const applyCashTotalAdjustment = () => {
    if (!isAdminUser) {
      alert("일반사용자는 수정할 수 없습니다.");
      return;
    }
    const targetAmount = parseCleanNum(cashTotalInput);
    if (targetAmount < 0) {
      alert("현금 총액은 0 이상이어야 합니다.");
      return;
    }

    const currentAmount = Math.round(stats.cashBalance || 0);
    if (targetAmount === currentAmount) {
      alert("현재 현금 총액과 동일합니다.");
      return;
    }
    setCashAdjustment(targetAmount - Math.round(stats.baseCashBalance || 0));
    setCashEditingId(null);
    alert(`현금 총액을 ${formatNum(targetAmount)} 기준으로 반영했습니다.`);
  };

  const saveMaster = () => {
    if (!isAdminUser) {
      alert("일반사용자는 저장할 수 없습니다.");
      return;
    }
    if (!newStock.종목명) return;
    const normalizedTicker = String(newStock.티커 || "")
      .trim()
      .toUpperCase();
    const normalizedMarket = inferMarketFromTicker(normalizedTicker);
    const stockPayload = {
      ...newStock,
      티커: normalizedTicker,
      시장: normalizedTicker ? normalizedMarket : newStock.시장,
      섹터:
        newStock.섹터 && newStock.섹터.trim() !== ""
          ? newStock.섹터
          : normalizedTicker
            ? normalizedMarket === "KOSPI" || normalizedMarket === "KOSDAQ"
              ? "일반제조/서비스"
              : "해외주식"
            : "일반제조/서비스",
    };
    const result = buildStockSaveResult({
      stockMaster,
      transactions,
      newStock: stockPayload,
      masterEditingId,
    });
    setStockMaster(result.stockMaster);
    setTransactions(result.transactions);
    resetForms();
  };

  const handleStockNameChange = (name) => {
    if (!isAdminUser) {
      return;
    }
    const trimmedName = String(name || "").trim();
    const lookupPool = [...stockMaster, ...INITIAL_STOCK_MASTER];
    const matched = lookupPool.find((item) => item.종목명 === trimmedName);

    setNewStock((prev) => ({
      ...prev,
      종목명: name,
      티커: matched?.티커 || prev.티커,
      시장:
        matched?.시장 ||
        (prev.티커 ? inferMarketFromTicker(prev.티커) : prev.시장),
      섹터: matched?.섹터 || prev.섹터,
    }));
  };

  const handleStockTickerBlur = async () => {
    if (!isAdminUser) {
      return;
    }
    const normalizedTicker = String(newStock.티커 || "")
      .trim()
      .toUpperCase();
    if (!normalizedTicker) {
      return;
    }

    setNewStock((prev) => ({
      ...prev,
      티커: normalizedTicker,
      시장: inferMarketFromTicker(normalizedTicker),
    }));

    if (!/^\d{6}$/.test(normalizedTicker)) {
      return;
    }

    try {
      const response = await fetch(
        `/api/master/search?code=${encodeURIComponent(normalizedTicker)}`,
        { cache: "no-store" },
      );
      if (!response.ok) {
        return;
      }
      const payload = await response.json();
      if (!payload?.name) {
        return;
      }

      const matchedByName = stockMaster.find((item) => item.종목명 === payload.name);
      setNewStock((prev) => ({
        ...prev,
        종목명: payload.name,
        티커: normalizedTicker,
        시장: inferMarketFromTicker(normalizedTicker),
        섹터: matchedByName?.섹터 || prev.섹터,
      }));
    } catch (_error) {
      // Keep manual input if name auto lookup fails.
    }
  };

  const handleWatchTickerBlur = async () => {
    const ticker = String(newWatch.ticker || "").trim().toUpperCase();
    if (!ticker) return;

    const masterMatch = stockMaster.find((stock) => stock.티커 === ticker);
    const domesticTicker = /^\d{6}$/.test(ticker);
    const market = domesticTicker
      ? inferMarketFromTicker(ticker)
      : masterMatch?.시장 || newWatch.market || inferMarketFromTicker(ticker);

    setNewWatch((previous) => ({
      ...previous,
      ticker,
      market,
      name: masterMatch?.종목명 || previous.name,
    }));

    if (!domesticTicker) return;

    try {
      const response = await fetch(
        `/api/master/search?code=${encodeURIComponent(ticker)}`,
        { cache: "no-store" },
      );
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || !payload?.name) return;

      setNewWatch((previous) => ({
        ...previous,
        ticker,
        market: inferMarketFromTicker(ticker),
        name: payload.name,
      }));
    } catch (_error) {
      // Keep the manually entered name when lookup is unavailable.
    }
  };

  const handleWatchNameChange = (name) => {
    const trimmedName = String(name || "").trim();
    const masterMatch = stockMaster.find(
      (stock) => stock.종목명 === trimmedName,
    );

    setNewWatch((previous) => ({
      ...previous,
      name,
      ...(masterMatch
        ? {
            ticker: masterMatch.티커,
            market: masterMatch.시장 || inferMarketFromTicker(masterMatch.티커),
          }
        : {}),
    }));
  };

  const addWatchlistItem = () => {
    const enteredTicker = String(newWatch.ticker || "").trim().toUpperCase();
    if (!enteredTicker) {
      alert("추가할 종목의 티커를 입력해 주세요.");
      return;
    }
    const ticker = newWatch.market === "TSE" && !enteredTicker.startsWith("TSE:")
      ? `TSE:${enteredTicker.replace(/\.T$/, "")}`
      : enteredTicker;
    if (watchlist.some((stock) => stock.ticker === ticker)) {
      alert("이미 관심종목에 등록되어 있습니다.");
      return;
    }

    const masterMatch = stockMaster.find((stock) => stock.티커 === enteredTicker);
    setWatchlist((previous) => [
      ...previous,
      {
        id: globalThis.crypto?.randomUUID?.() || `${Date.now()}-${ticker}`,
        ticker,
        name: String(newWatch.name || masterMatch?.종목명 || ticker).trim(),
        market: masterMatch?.시장 || newWatch.market || inferMarketFromTicker(ticker),
      },
    ]);
    setNewWatch({ ticker: "", name: "", market: "KOSPI" });
  };

  const removeWatchlistItem = (id) => {
    if (!confirm("관심종목에서 삭제하시겠습니까?")) {
      return;
    }
    setWatchlist((previous) => previous.filter((stock) => stock.id !== id));
  };

  const moveWatchlistItem = (id, direction) => {
    setWatchlist((previous) => {
      const fromIndex = previous.findIndex((stock) => stock.id === id);
      const toIndex = fromIndex + direction;
      if (fromIndex < 0 || toIndex < 0 || toIndex >= previous.length) {
        return previous;
      }

      const next = [...previous];
      [next[fromIndex], next[toIndex]] = [next[toIndex], next[fromIndex]];
      return next;
    });
  };

  const deleteItem = (id) => {
    if (!isAdminUser) {
      alert("일반사용자는 삭제할 수 없습니다.");
      return;
    }
    if (!confirm("해당 레코드를 완전히 삭제 파기하시겠습니까?")) return;
    const result = removeItemByTab({
      activeTab,
      id,
      transactions,
      cashFlows,
      stockMaster,
    });
    setTransactions(result.transactions);
    setCashFlows(result.cashFlows);
    setStockMaster(result.stockMaster);
  };

  const toggleSelect = (id) => {
    setSelectedIds((prev) => toggleSelectedId(prev, id));
  };

  const handleSelectAllToggle = () => {
    const targets = getSelectableTargets({
      activeTab,
      transactions,
      cashFlows,
      stockMaster,
    });
    setSelectedIds((prev) => toggleAllSelectedIds(prev, targets));
  };

  const deleteSelected = () => {
    if (!isAdminUser) {
      alert("일반사용자는 삭제할 수 없습니다.");
      return;
    }
    if (
      !confirm(`선택한 ${selectedIds.length}개의 내역을 일괄 파기 삭제합니까?`)
    )
      return;
    const result = removeSelectedByTab({
      activeTab,
      selectedIds,
      transactions,
      cashFlows,
      stockMaster,
    });
    setTransactions(result.transactions);
    setCashFlows(result.cashFlows);
    setStockMaster(result.stockMaster);
    setSelectedIds([]);
  };

  const resetForms = () => {
    if (!isAdminUser && authUser) {
      return;
    }
    setEditingId(null);
    setCashEditingId(null);
    setMasterEditingId(null);
    setNewTx(createInitialTx(today));
    setNewCash(createInitialCash(today));
    setNewStock(createInitialStock());
    setManualPriceForm(createInitialManualPriceForm());
  };

  if (authLoading) {
    return (
      <div className="min-h-screen bg-[#f8fafc] px-3 py-6 sm:px-6 flex items-center justify-center">
        <div className="w-full max-w-[560px] rounded-2xl border border-slate-200 bg-white p-6 text-center">
          <p className="text-[14px] font-black text-slate-700">인증 상태 확인 중...</p>
        </div>
      </div>
    );
  }

  if (!authUser) {
    return (
      <div className="min-h-screen bg-[#f8fafc] px-3 py-6 sm:px-6 flex items-center justify-center">
        <div className="w-full max-w-[560px]">
          <div className="mb-4 text-center">
            <h1 className="text-[26px] font-black text-slate-900">My Stock App V3</h1>
            <p className="text-[12px] font-bold text-slate-500 mt-1">
              로그인 후 대시보드에 접근할 수 있습니다.
            </p>
          </div>
          <AuthManagementTab
            authUser={null}
            users={[]}
            authLoading={false}
            loginForm={loginForm}
            setLoginForm={setLoginForm}
            bootstrapMode={bootstrapMode}
            setBootstrapMode={setBootstrapMode}
            bootstrapForm={bootstrapForm}
            setBootstrapForm={setBootstrapForm}
            createForm={createUserForm}
            setCreateForm={setCreateUserForm}
            onLogin={handleLogin}
            onLogout={handleLogout}
            onBootstrap={handleBootstrapAdmin}
            onCreateUser={handleCreateUser}
            onRefreshUsers={fetchAdminUsers}
            onUpdateUser={handleUpdateUser}
            onDeleteUser={handleDeleteUser}
            onResetPassword={handleResetPassword}
            onUnlockAuth={handleUnlockAuth}
            canBootstrap={canBootstrap}
          />
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#f8fafc] px-3 py-3 sm:px-6 sm:py-6 xl:px-10 2xl:px-16 text-slate-900">
      <div className="max-w-[1480px] mx-auto">
        <AppHeader
          lastUpdate={lastUpdate}
          authUser={authUser}
          onLogout={handleLogout}
          portfolios={portfolios}
          activePortfolioId={activePortfolioId}
          onPortfolioChange={handlePortfolioChange}
          onCreatePortfolio={handleCreatePortfolio}
        />

        {errorMessage && (
          <div className="mb-4 p-4 rounded-xl bg-rose-50 border border-rose-300 text-rose-700 text-[12px] font-bold whitespace-pre-line">
            ⚠️ <b>[데이터 정밀 파싱 시스템 분석 메시지]</b> <br />
            {errorMessage}
          </div>
        )}

        {/* 지수 대시보드 컴포넌트 프레임 */}
        <MarketIndexGrid items={marketIndexItems} />

        {/* 자산 요약 대시보드 */}
        <AssetSummaryGrid stats={stats} formatNum={formatNum} afterMarketMetrics={afterMarketMetrics} />

        {/* 8개 탭 하우징 프레임 */}
        <div className="bg-white rounded-2xl sm:rounded-[32px] shadow-sm border border-slate-200 overflow-hidden min-h-[850px]">
          <TabNavigation
            activeTab={activeTab}
            onSelectTab={(tab) => {
              if (!authUser && tab !== "관리") {
                alert("로그인 후 이용 가능합니다.");
                setActiveTab("관리");
                return;
              }
              setActiveTab(tab);
              resetForms();
              setSelectedIds([]);
            }}
          />

          <div className="p-3 sm:p-8">
            {/* 탭 1. 보유현황 */}
            {activeTab === "보유요약" && (
              <HoldingsSummaryTab
                stats={stats}
                dailyPriceSnapshots={dailyPriceSnapshots}
                liveStockPreviousCloses={liveStockPreviousCloses}
                transactions={transactions}
                today={today}
                exchangeRate={EXCHANGE_RATE}
                formatNum={formatNum}
                formatFloat={formatFloat}
              />
            )}

            {activeTab === "보유현황" && (
              <HoldingsTab
                stats={stats}
                formatNum={formatNum}
                formatFloat={formatFloat}
                dailyPriceSnapshots={dailyPriceSnapshots}
                liveStockPreviousCloses={liveStockPreviousCloses}
                transactions={transactions}
                dailyPriceHistoryMap={dailyPriceHistoryMap}
                dailyPriceDetailMap={dailyPriceDetailMap}
                priceGapPointsMap={priceGapPointsMap}
                today={today}
                exchangeRate={EXCHANGE_RATE}
              />
            )}

            {activeTab === "관심종목" && (
              <WatchlistTab
                watchlist={watchlist}
                newWatch={newWatch}
                setNewWatch={setNewWatch}
                onAdd={addWatchlistItem}
                onRemove={removeWatchlistItem}
                onMove={moveWatchlistItem}
                onTickerBlur={handleWatchTickerBlur}
                onNameChange={handleWatchNameChange}
                stockMaster={stockMaster}
                liveStockPrices={effectiveLivePrices}
                liveStockPreviousCloses={liveStockPreviousCloses}
              />
            )}

            {activeTab === "수급동향" && (
              <InvestorTrendsTab
                data={investorTrendData}
                loading={investorTrendLoading}
                error={investorTrendError}
                intradayData={kisInvestorTimeData}
                intradayLoading={kisInvestorTimeLoading}
                intradayError={kisInvestorTimeError}
              />
            )}

            {/* 탭 2. 일별수익률 */}
            {activeTab === "일별수익률" && (
              <DailyReturnsTab
                dailyList={stats.dailyList}
                formatNum={formatNum}
                afterMarketMetrics={afterMarketMetrics}
              />
            )}

            {/* 탭 3. 보유종목일별 */}
            {activeTab === "보유종목일별" && (
              <PivotHistoryTab
                startDate={startDate}
                endDate={endDate}
                setStartDate={setStartDate}
                setEndDate={setEndDate}
                handleExecuteSearch={handleExecuteSearch}
                pivotData={pivotData}
                stats={stats}
                liveStockPrices={effectiveLivePrices}
                formatNum={formatNum}
                formatFloat={formatFloat}
              />
            )}

            {/* 탭 4. 월별수익률 */}
            {activeTab === "월별수익률" && (
              <MonthlyReturnsTab
                monthlyList={stats.monthlyList}
                formatNum={formatNum}
                afterMarketMetrics={afterMarketMetrics}
              />
            )}

            {/* 탭 5. 입출금 */}
            {activeTab === "입출금" && (
              <CashFlowsTab
                handleDownloadCashCsv={handleDownloadCashCsv}
                tabCashCsvRef={tabCashCsvRef}
                handleUploadCashCsv={handleUploadCashCsv}
                newCash={newCash}
                setNewCash={setNewCash}
                saveCash={saveCash}
                cashEditingId={cashEditingId}
                triggerEditCash={triggerEditCash}
                cashTotalInput={cashTotalInput}
                setCashTotalInput={setCashTotalInput}
                applyCashTotalAdjustment={applyCashTotalAdjustment}
                currentCashTotal={stats.cashBalance}
                deleteSelected={deleteSelected}
                cashFlows={cashFlows}
                selectedIds={selectedIds}
                handleSelectAllToggle={handleSelectAllToggle}
                toggleSelect={toggleSelect}
                deleteItem={deleteItem}
                formatNum={formatNum}
              />
            )}

            {/* 탭 6. 거래관리 */}
            {activeTab === "거래관리" && (
              <TransactionsTab
                handleDownloadTxCsv={handleDownloadTxCsv}
                tabTxCsvRef={tabTxCsvRef}
                handleUploadTxCsv={handleUploadTxCsv}
                editingId={editingId}
                resetForms={resetForms}
                newTx={newTx}
                setNewTx={setNewTx}
                stockMaster={stockMaster}
                saveTx={saveTx}
                deleteSelected={deleteSelected}
                transactions={transactions}
                selectedIds={selectedIds}
                handleSelectAllToggle={handleSelectAllToggle}
                toggleSelect={toggleSelect}
                formatNum={formatNum}
                formatFloat={formatFloat}
                exchangeRate={EXCHANGE_RATE}
                triggerEditTx={triggerEditTx}
                deleteItem={deleteItem}
              />
            )}

            {/* 탭 7. 종목마스터 */}
            {activeTab === "종목마스터" && (
              <StockMasterTab
                handleDownloadMasterCsv={handleDownloadMasterCsv}
                tabMasterCsvRef={tabMasterCsvRef}
                handleUploadMasterCsv={handleUploadMasterCsv}
                masterEditingId={masterEditingId}
                resetForms={resetForms}
                newStock={newStock}
                setNewStock={setNewStock}
                handleStockNameChange={handleStockNameChange}
                handleStockTickerBlur={handleStockTickerBlur}
                saveMaster={saveMaster}
                deleteSelected={deleteSelected}
                stockMaster={stockMaster}
                selectedIds={selectedIds}
                handleSelectAllToggle={handleSelectAllToggle}
                toggleSelect={toggleSelect}
                triggerEditMaster={triggerEditMaster}
                deleteItem={deleteItem}
              />
            )}

            {/* 탭 8. 일별종가 */}
            {activeTab === "일별종가" && (
              <DailyPricesTab
                manualPriceForm={manualPriceForm}
                setManualPriceForm={setManualPriceForm}
                stockMaster={stockMaster}
                handleApplyManualPrice={handleApplyManualPrice}
                handleCollectDailyPriceHistory={handleCollectDailyPriceHistory}
                activeHoldingQuantities={activeHoldingQuantities}
                liveStockPrices={liveStockPrices}
                preMarketPrices={preMarketPrices}
                preMarketStatus={preMarketStatus}
                afterHoursPrices={afterHoursPrices}
                afterHoursStatus={afterHoursStatus}
                dailyPriceSnapshots={dailyPriceSnapshots}
                livePriceStatus={livePriceStatus}
                defaultStockPrices={defaultStockPrices}
                today={today}
                formatNum={formatNum}
                formatFloat={formatFloat}
                afterMarketMetrics={afterMarketMetrics}
              />
            )}

            {activeTab === "관리" && (
              <div className="space-y-4">
                {isAdminUser && (
                  <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4 sm:p-6">
                    <h3 className="text-[14px] font-black text-slate-800 mb-3">데이터 백업/복구</h3>
                    <div className="flex flex-col sm:flex-row gap-2">
                      <button
                        onClick={handleDownloadBackup}
                        className="text-[12px] font-black bg-blue-50 text-blue-600 border border-blue-200 px-4 py-2 rounded-xl hover:bg-blue-100 transition-all"
                      >
                        전체 데이터 백업(JSON)
                      </button>
                      <button
                        onClick={() => fileInputRef.current.click()}
                        className="text-[12px] font-black bg-amber-50 text-amber-600 border border-amber-200 px-4 py-2 rounded-xl hover:bg-amber-100 transition-all"
                      >
                        전체 데이터 복구(JSON)
                      </button>
                      <input
                        type="file"
                        ref={fileInputRef}
                        onChange={handleUploadBackup}
                        accept=".json"
                        className="hidden"
                      />
                    </div>
                  </div>
                )}
                <AuthManagementTab
                  authUser={authUser}
                  users={authUsers}
                  authLoading={authLoading}
                  loginForm={loginForm}
                  setLoginForm={setLoginForm}
                  bootstrapMode={bootstrapMode}
                  setBootstrapMode={setBootstrapMode}
                  bootstrapForm={bootstrapForm}
                  setBootstrapForm={setBootstrapForm}
                  createForm={createUserForm}
                  setCreateForm={setCreateUserForm}
                  onLogin={handleLogin}
                  onLogout={handleLogout}
                  onBootstrap={handleBootstrapAdmin}
                  onCreateUser={handleCreateUser}
                  onRefreshUsers={fetchAdminUsers}
                  onUpdateUser={handleUpdateUser}
                  onDeleteUser={handleDeleteUser}
                  onResetPassword={handleResetPassword}
                  onUnlockAuth={handleUnlockAuth}
                  canBootstrap={canBootstrap}
                  portfolios={portfolios}
                  activePortfolioId={activePortfolioId}
                  onPortfolioChange={handlePortfolioChange}
                  onCreatePortfolio={handleCreatePortfolio}
                  onUpdatePortfolioUsers={handleUpdatePortfolioUsers}
                />
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
