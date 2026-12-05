import React, { useState, useEffect, useMemo, useCallback, useRef } from "react";
import { db } from "../firebase";
import {
  collection, query, orderBy, limit, onSnapshot,
  doc, getDoc, setDoc,
} from "firebase/firestore";
import {
  Loader2, TrendingUp, TrendingDown, DollarSign,
  BarChart2, List, Settings, Lock,
  Search, Eye, Shield, Key, Zap, Check, AlertCircle, Trash2
} from "lucide-react";
import Chart from "../Chart";

const INIT_CAP = 10_000_000; // 預設模擬起始資金上限（可於「帳號設定」自訂以配合交割戶餘額）

const DEFAULT_RISK_CONFIG = {
  total_capital: INIT_CAP,
  safety_reserve_pct: 10,
  max_single_order_twd: 500_000,
  max_daily_buy_twd: 1_500_000,
  max_per_symbol_twd: 1_000_000,
  allow_odd_lot: true,
  existing_position_mode: 'managed_with_exclusions',
  excluded_symbols: [],
  initial_holdings: [],
};

// 常用標的繁中名稱字典（提供直覺的股票對照）
const SYMBOL_NAMES = {
  '2330': '台積電', '2317': '鴻海',   '2308': '台達電', '2327': '國巨',
  '2360': '致茂',   '2368': '金像電', '2383': '台光電', '2449': '京元電',
  '3017': '奇鋐',   '3026': '禾伸堂', '3037': '欣興',   '3443': '創意',
  '3583': '辛耘',   '3661': '世芯-KY', '3711': '日月光', '5434': '崇越',
  '6139': '亞翔',   '6442': '光聖',   '6515': '穎崴',   '7610': '聯策',
  '8996': '高力',   '1519': '華城',   '3491': '昇達科', '6187': '萬潤',
  '6510': '精測',   '6223': '旺矽',   '3595': '智微',   '5289': '宜鼎',
  '8299': '群聯',   '5536': '聖暉*',  '6274': '台燿',   '3081': '聯亞',
  'NVDA': '輝達',   'VRT': 'Vertiv',  'CRDO': 'Credo',  'AEHR': 'Aehr Test',
  'POWL': 'Powell', 'FLEX': '偉創力', 'DRAM': 'Drayman','CIEN': 'Ciena',
  'AAOI': 'AOI',    'HUT': 'Hut 8',   'WULF': 'TeraWulf','BELFA': 'Bel Fuse',
  'VISN': 'Visionary','INSW': 'Intl Seaways','LQDA': 'Liquidat','MPTI': 'M-Pulse',
  'RHLD': 'Resolute','TNGX': 'Tango Ther',
};

// 訊號名稱友善轉換
const SIGNAL_LABELS = {
  STRUCT_ENTRY: { label: '結構進場', color: '#1d4ed8', isEntry: true },
  TREND_ENTRY:  { label: '趨勢進場', color: '#0891b2', isEntry: true },
  SCALE_IN_1:   { label: '第1次加碼', color: '#059669', isEntry: true },
  SCALE_IN_2:   { label: '第2次加碼', color: '#059669', isEntry: true },
  SCALE_IN_3:   { label: '第3次加碼', color: '#059669', isEntry: true },
  EXIT:         { label: '策略出場', color: '#dc2626', isEntry: false },
  TAKEOVER:     { label: '風控接管', color: '#7c3aed', isEntry: false },
};

export default function ClientDashboard({ user, t, isPaid }) {
  const [tab, setTab] = useState("portfolio");

  // Portfolio & Watchlist
  const [watchlist, setWatchlist] = useState([]);
  const [signals, setSignals]     = useState([]);
  const [simOrders, setSimOrders] = useState([]);
  const [portfolio, setPortfolio] = useState(null);

  // Chart
  const [selectedSym, setSelectedSym] = useState("2330"); // 預設台積電，不留空白
  const [marketFilter, setMarketFilter] = useState("ALL"); // ALL / TW / US
  const [searchSym, setSearchSym] = useState("");
  const [chartLoading, setChartLoading] = useState(false);

  // Orders tab filter
  const [orderFilter, setOrderFilter] = useState("ALL"); // ALL / TW / US / BUY / SELL

  // 真實 OHLC 快取（由後端 Python 寫入 Firestore price_data）
  const priceDataCache = useRef({});
  const [realOHLC, setRealOHLC] = useState(null);         // 當前選中標的的真實 OHLC
  const [ohlcLoading, setOhlcLoading] = useState(false);  // K 線載入中旗標

  // 用戶交易模式、風控上限（防違約交割）與個人 Shioaji 串接設定
  const [userConfig, setUserConfig] = useState({
    trading_mode: 'simulation',
    shioaji_api_key: '',
    shioaji_secret_key: '',
    person_id: '',
    ca_password: '',
    orders_cleared_at: null,
    risk_config: DEFAULT_RISK_CONFIG,
  });
  const [formData, setFormData] = useState({
    trading_mode: 'simulation',
    shioaji_api_key: '',
    shioaji_secret_key: '',
    person_id: '',
    ca_password: '',
  });
  const [riskForm, setRiskForm] = useState(DEFAULT_RISK_CONFIG);
  const [excludedInput, setExcludedInput] = useState('');
  const [newHolding, setNewHolding] = useState({ symbol: '', qty: '1', unit: '張', avg_price: '' });
  const [savingRisk, setSavingRisk] = useState(false);
  const [riskMsg, setRiskMsg] = useState('');
  const [savingConfig, setSavingConfig] = useState(false);
  const [configMsg, setConfigMsg] = useState('');
  const [showSecrets, setShowSecrets] = useState(false);

  // 監聽當前用戶的設定檔
  useEffect(() => {
    if (!user?.uid) return;
    const unsub = onSnapshot(doc(db, "users", user.uid), snap => {
      if (snap.exists()) {
        const d = snap.data();
        const mergedRisk = {
          ...DEFAULT_RISK_CONFIG,
          ...(d.risk_config || {}),
          excluded_symbols: Array.isArray(d.risk_config?.excluded_symbols) ? d.risk_config.excluded_symbols : [],
          initial_holdings: Array.isArray(d.risk_config?.initial_holdings) ? d.risk_config.initial_holdings : [],
        };
        const cfg = {
          trading_mode: d.trading_mode || 'simulation',
          shioaji_api_key: d.shioaji_api_key || '',
          shioaji_secret_key: d.shioaji_secret_key || '',
          person_id: d.person_id || '',
          ca_password: d.ca_password || '',
          orders_cleared_at: d.orders_cleared_at || null,
          risk_config: mergedRisk,
        };
        setUserConfig(cfg);
        setFormData(prev => ({
          ...prev,
          trading_mode: cfg.trading_mode,
          shioaji_api_key: cfg.shioaji_api_key,
          shioaji_secret_key: cfg.shioaji_secret_key,
          person_id: cfg.person_id,
          ca_password: cfg.ca_password,
        }));
        setRiskForm(mergedRisk);
        setExcludedInput((mergedRisk.excluded_symbols || []).join(', '));
      }
    }, err => console.warn("User doc snapshot error:", err));
    return unsub;
  }, [user?.uid]);

  // 儲存資金風控（防違約交割）與現有持股銜接設定
  const handleSaveRiskConfig = async (e) => {
    if (e) e.preventDefault();
    if (!user?.uid) return;
    setSavingRisk(true);
    setRiskMsg('');
    try {
      const excludedArr = excludedInput
        .split(/[,，\s\n]+/)
        .map(s => s.trim().toUpperCase())
        .filter(Boolean);
      const payload = {
        total_capital: Math.max(10_000, Number(riskForm.total_capital) || INIT_CAP),
        safety_reserve_pct: Math.min(90, Math.max(0, Number(riskForm.safety_reserve_pct) || 0)),
        max_single_order_twd: Math.max(1_000, Number(riskForm.max_single_order_twd) || 0),
        max_daily_buy_twd: Math.max(1_000, Number(riskForm.max_daily_buy_twd) || 0),
        max_per_symbol_twd: Math.max(1_000, Number(riskForm.max_per_symbol_twd) || 0),
        allow_odd_lot: Boolean(riskForm.allow_odd_lot),
        existing_position_mode: riskForm.existing_position_mode || 'managed_with_exclusions',
        excluded_symbols: [...new Set(excludedArr)],
        initial_holdings: (riskForm.initial_holdings || []).filter(h => h.symbol && Number(h.shares) > 0),
        automation_started_at: userConfig.orders_cleared_at || riskForm.automation_started_at || '',
        updated_at: new Date().toISOString(),
      };
      await setDoc(doc(db, "users", user.uid), {
        risk_config: payload,
        updated_at: new Date().toISOString(),
      }, { merge: true });
      setRiskMsg('✅ 風控上限與持股銜接設定已儲存！下次排程自動套用');
      setTimeout(() => setRiskMsg(''), 4500);
    } catch (err) {
      console.error(err);
      setRiskMsg('❌ 儲存失敗：' + err.message);
    } finally {
      setSavingRisk(false);
    }
  };

  const handleAddHolding = () => {
    const sym = newHolding.symbol.trim().toUpperCase();
    const qtyNum = Number(newHolding.qty);
    const avgNum = Number(newHolding.avg_price);
    if (!sym || isNaN(qtyNum) || qtyNum <= 0 || isNaN(avgNum) || avgNum <= 0) {
      alert('請完整輸入正確的標的代碼、持有數量與買進均價');
      return;
    }
    const mult = (sym.match(/^\d+$/) && newHolding.unit === '張') ? 1000 : 1;
    const shares = Math.round(qtyNum * mult);
    setRiskForm(prev => {
      const existing = [...(prev.initial_holdings || [])];
      const idx = existing.findIndex(x => x.symbol === sym);
      if (idx >= 0) {
        const old = existing[idx];
        const newTotalSh = Number(old.shares) + shares;
        const newAvg = (Number(old.shares) * Number(old.avg_price) + shares * avgNum) / newTotalSh;
        existing[idx] = { symbol: sym, shares: newTotalSh, avg_price: Number(newAvg.toFixed(2)) };
      } else {
        existing.push({ symbol: sym, shares, avg_price: avgNum });
      }
      return { ...prev, initial_holdings: existing };
    });
    setNewHolding({ symbol: '', qty: '1', unit: '張', avg_price: '' });
  };

  const handleRemoveHolding = (sym) => {
    setRiskForm(prev => ({
      ...prev,
      initial_holdings: (prev.initial_holdings || []).filter(h => h.symbol !== sym),
    }));
  };

  // 儲存個人的交易串接設定
  const handleSaveTradingConfig = async (e) => {
    if (e) e.preventDefault();
    if (!user?.uid) return;
    setSavingConfig(true);
    setConfigMsg('');
    try {
      await setDoc(doc(db, "users", user.uid), {
        trading_mode: formData.trading_mode,
        shioaji_api_key: formData.shioaji_api_key.trim(),
        shioaji_secret_key: formData.shioaji_secret_key.trim(),
        person_id: formData.person_id.trim().toUpperCase(),
        ca_password: formData.ca_password.trim(),
        updated_at: new Date().toISOString(),
      }, { merge: true });
      setConfigMsg('✅ 設定儲存成功！' + (formData.trading_mode === 'live' ? '已切換為【真實下單】模式' : '已切換為【模擬下單】模式'));
      setTimeout(() => setConfigMsg(''), 4000);
    } catch (err) {
      console.error(err);
      setConfigMsg('❌ 儲存失敗：' + err.message);
    } finally {
      setSavingConfig(false);
    }
  };

  // 清除個人模擬委託紀錄（重置對帳時間軸）
  const handleClearMyOrders = async () => {
    if (!user?.uid) return;
    if (window.confirm("確定要清空您畫面上目前的委託紀錄嗎？\n清空後歷史紀錄將歸零，系統在下個交易日產生新委託時會重新記錄。")) {
      try {
        const nowIso = new Date().toISOString();
        await setDoc(doc(db, "users", user.uid), {
          orders_cleared_at: nowIso,
        }, { merge: true });
        alert("✅ 委託紀錄已清除歸零！");
      } catch (err) {
        alert("清除失敗: " + err.message);
      }
    }
  };

  // 重置回預設模擬環境（清空個人憑證）
  const handleResetCredentials = async () => {
    if (!user?.uid) return;
    if (window.confirm("確定要清除您已綁定的 API 金鑰並切換回預設模擬模式嗎？")) {
      try {
        await setDoc(doc(db, "users", user.uid), {
          trading_mode: 'simulation',
          shioaji_api_key: '',
          shioaji_secret_key: '',
          person_id: '',
          ca_password: '',
        }, { merge: true });
        setFormData({
          trading_mode: 'simulation',
          shioaji_api_key: '',
          shioaji_secret_key: '',
          person_id: '',
          ca_password: '',
        });
        alert("✅ 已重置為預設模擬模式！");
      } catch (err) {
        alert("重置失敗: " + err.message);
      }
    }
  };

  // 依據用戶的 orders_cleared_at 排除被清空的舊委託
  const visibleOrders = useMemo(() => {
    if (!userConfig.orders_cleared_at) return simOrders;
    const clearedMs = new Date(userConfig.orders_cleared_at).getTime();
    return simOrders.filter(o => new Date(o.timestamp).getTime() > clearedMs);
  }, [simOrders, userConfig.orders_cleared_at]);

  // Watchlist listener (所有登入用戶可讀取 49 個標的)
  useEffect(() => {
    const unsub = onSnapshot(doc(db, "watchlist", "config"), snap => {
      if (snap.exists() && snap.data().symbols) {
        setWatchlist(snap.data().symbols);
      }
    }, err => console.warn("Watchlist snapshot error:", err));
    return unsub;
  }, []);

  // 付費用戶即時監聽 signals 與 sim_orders
  useEffect(() => {
    if (!isPaid) return;
    const qSig = query(collection(db, "signals"),   orderBy("timestamp", "desc"), limit(500));
    const qOrd = query(collection(db, "sim_orders"), orderBy("timestamp", "desc"), limit(500));

    const u1 = onSnapshot(qSig, snap => {
      setSignals(snap.docs.map(d => ({ id: d.id, ...d.data() })));
    }, err => console.warn("Signals error:", err));

    const u2 = onSnapshot(qOrd, snap => {
      setSimOrders(snap.docs.map(d => ({ id: d.id, ...d.data() })));
    }, err => console.warn("Sim orders error:", err));

    return () => { u1(); u2(); };
  }, [isPaid]);

  // 計算投資組合：結合防違約資金上限、現有銜接持股（initial_holdings）與實際委託（visibleOrders）
  useEffect(() => {
    const rc = userConfig.risk_config || DEFAULT_RISK_CONFIG;
    const budgetCap = Number(rc.total_capital) > 0 ? Number(rc.total_capital) : INIT_CAP;
    const reservePct = Math.min(90, Math.max(0, Number(rc.safety_reserve_pct) || 0));
    const reserveCash = budgetCap * (reservePct / 100);
    const deployableBudget = Math.max(0, budgetCap - reserveCash);
    const excludedSet = new Set((rc.excluded_symbols || []).map(s => String(s).toUpperCase()));
    const initHoldings = Array.isArray(rc.initial_holdings) ? rc.initial_holdings : [];

    // 1. 載入策略最新訊號價格與狀態（含判斷模型當前是否在倉）
    const latestPrice = {};
    for (const s of signals) {
      if (!s.symbol || !s.price) continue;
      if (!latestPrice[s.symbol] || new Date(s.timestamp) > new Date(latestPrice[s.symbol].timestamp)) {
        latestPrice[s.symbol] = s;
      }
    }

    let cash = budgetCap;
    let minCash = budgetCap;
    let initialCostTotal = 0;
    const positions = {};

    // 2. 預先匯入「現有銜接持股」（已交割在集保，不扣除今日交割備用現金預算）
    for (const h of initHoldings) {
      const sym = String(h.symbol || '').trim().toUpperCase();
      const shares = Number(h.shares || 0);
      const avgPrice = Number(h.avg_price || 0);
      if (!sym || shares <= 0 || avgPrice <= 0) continue;
      const cost = shares * avgPrice;
      initialCostTotal += cost;
      positions[sym] = positions[sym] || { shares: 0, totalCost: 0, lastPrice: avgPrice, isInitial: false };
      positions[sym].shares += shares;
      positions[sym].totalCost += cost;
      positions[sym].isInitial = true;
    }

    let realPnl = 0;
    let todayBuyTwd = 0;
    const todayTwDate = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' });

    // 3. 處理已送出的有效委託（嚴格排除 Failed 與 Blocked_Risk 風控擋單）
    const sortedOrders = [...visibleOrders].sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
    for (const o of sortedOrders) {
      const { symbol, type, price, qty } = o;
      if (!price || !qty) continue;

      const rawStatus = o.status || '';
      const isFailed = rawStatus.includes('Failed') || rawStatus.includes('failed') || rawStatus.includes('Blocked') || (!o.order_id && rawStatus !== '');
      if (isFailed) continue;

      const isTW = Boolean(symbol && symbol.match(/^\d+$/));
      const isOdd = o.unit === '股' || o.order_lot === 'IntradayOdd';
      const orderShares = o.shares != null ? Number(o.shares) : (Number(qty) * (isTW ? (isOdd ? 1 : 1000) : 1));
      if (!orderShares || orderShares <= 0) continue;

      const oTwDate = o.timestamp ? new Date(o.timestamp).toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' }) : '';

      if (type && (type.includes("ENTRY") || type.includes("SCALE") || type.includes("BUY"))) {
        const orderCost = price * orderShares;
        positions[symbol] = positions[symbol] || { shares: 0, totalCost: 0, lastPrice: price, isInitial: false };
        positions[symbol].shares += orderShares;
        positions[symbol].totalCost += orderCost;
        positions[symbol].lastPrice = price;
        cash -= orderCost;
        if (cash < minCash) minCash = cash;
        if (oTwDate === todayTwDate) todayBuyTwd += orderCost;
      } else if (type && (type.includes("EXIT") || type.includes("SELL"))) {
        const pos = positions[symbol];
        if (pos && pos.shares > 0) {
          const avgPerShare = pos.totalCost / pos.shares;
          const closeShares = Math.min(orderShares, pos.shares);
          realPnl += (price - avgPerShare) * closeShares;
          pos.shares -= closeShares;
          pos.totalCost -= avgPerShare * closeShares;
          pos.lastPrice = price;
          if (pos.shares <= 0) delete positions[symbol];
          cash += price * closeShares;
        }
      }
    }

    let unrealPnl = 0;
    let totalPositionValue = 0;

    const openPos = Object.entries(positions).map(([sym, pos]) => {
      const isTW = Boolean(sym.match(/^\d+$/));
      const mkt = latestPrice[sym]?.price || pos.lastPrice || (pos.totalCost / pos.shares);
      const avg = pos.shares > 0 ? (pos.totalCost / pos.shares) : 0;
      const pnl = (mkt - avg) * pos.shares;
      const val = mkt * pos.shares;
      unrealPnl += pnl;
      totalPositionValue += val;

      const lots = Math.floor(pos.shares / 1000);
      const remShares = Math.round(pos.shares % 1000);
      let qtyDisplay = `${pos.shares.toLocaleString('zh-TW', { maximumFractionDigits: 2 })} 股`;
      if (isTW) {
        if (lots > 0 && remShares === 0) qtyDisplay = `${lots} 張`;
        else if (lots > 0 && remShares > 0) qtyDisplay = `${lots} 張 + ${remShares} 股`;
        else qtyDisplay = `${remShares} 股（零股）`;
      }

      const lastSig = latestPrice[sym]?.type || '';
      const modelInPos = lastSig && !lastSig.includes('EXIT');

      return {
        symbol: sym,
        name: SYMBOL_NAMES[sym] || (isTW ? '台股' : '美股'),
        shares: pos.shares,
        qtyDisplay,
        avg,
        mkt,
        pnl,
        val,
        ret: avg > 0 ? ((mkt - avg) / avg) * 100 : 0,
        isInitial: pos.isInitial,
        isExcluded: excludedSet.has(sym),
        modelStatus: lastSig ? (modelInPos ? '模型持有中' : '模型空手/已出場') : '監控中',
      };
    });

    const totalPnl = realPnl + unrealPnl;
    const totalEquity = cash + totalPositionValue;
    const startBase = budgetCap + initialCostTotal;
    const peakCapitalBase = Math.max(startBase, startBase + Math.max(0, -minCash));
    const isOverBudgetLegacy = minCash < 0;
    const netSystemSpent = Math.max(0, budgetCap - cash);
    const safeRemainingCash = Math.max(0, deployableBudget - netSystemSpent);

    setPortfolio({
      initCap: budgetCap,
      initialCostTotal,
      startBase,
      peakCapitalBase,
      isOverBudgetLegacy,
      reserveCash,
      reservePct,
      deployableBudget,
      safeRemainingCash,
      todayBuyTwd,
      maxDailyBuyTwd: Number(rc.max_daily_buy_twd) || 0,
      cash,
      totalEquity,
      positionValue: totalPositionValue,
      pnl: totalPnl,
      unrealPnl,
      realPnl,
      ret: peakCapitalBase > 0 ? (totalPnl / peakCapitalBase) * 100 : 0,
      openPos,
    });
  }, [visibleOrders, signals, userConfig.risk_config]);

  // 所有 49 個標的清單（台股 + 美股），並按市場排序
  const allSymbols = useMemo(() => {
    const list = watchlist.length > 0 ? watchlist : [
      '3491', '3026', '2327', '8996', '3583', '6187', '3711', '6515', '7610', '6510',
      '5434', '6223', '3595', '5289', '8299', '3661', '3443', '2449', '1519', '6139',
      '5536', '2308', '2330', '2360', '6442', '6274', '3081', '3017', '2368', '2383', '3037',
      'AAOI', 'NVDA', 'RHLD', 'TNGX', 'LQDA', 'MPTI', 'CRDO', 'VRT', 'FLEX', 'DRAM',
      'BELFA', 'VISN', 'INSW', 'CIEN', 'HUT', 'POWL', 'WULF', 'AEHR'
    ];
    return [...new Set(list)];
  }, [watchlist]);

  // 當前選中標的的所有訊號與委託
  const currentSymSignals = useMemo(() => {
    if (!selectedSym) return [];
    return signals
      .filter(s => s.symbol === selectedSym)
      .sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
  }, [signals, selectedSym]);

  const currentSymOrders = useMemo(() => {
    if (!selectedSym) return [];
    return visibleOrders
      .filter(o => o.symbol === selectedSym)
      .sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
  }, [visibleOrders, selectedSym]);

  // 生成 K 線資料與進出場 Markers（傳入真實 OHLC 優先使用）
  const { chartData, markers, isRealData } = useMemo(() => {
    return generateCandlesAndMarkers(selectedSym, currentSymSignals, currentSymOrders, realOHLC);
  }, [selectedSym, currentSymSignals, currentSymOrders, realOHLC]);

  // 載入 Firestore price_data（真實 OHLC 日線，由後端 Python 寫入）
  const loadPriceData = useCallback(async (sym) => {
    if (!sym) return;
    if (priceDataCache.current[sym] !== undefined) {
      setRealOHLC(priceDataCache.current[sym]);
      return;
    }
    setOhlcLoading(true);
    try {
      const snap = await getDoc(doc(db, 'price_data', sym));
      if (snap.exists()) {
        const data = snap.data();
        const ohlc = (data.ohlc || []).filter(c =>
          c && c.time && c.open != null && c.high != null && c.low != null && c.close != null
        ).sort((a, b) => a.time - b.time);
        priceDataCache.current[sym] = ohlc.length >= 5 ? ohlc : null;
      } else {
        priceDataCache.current[sym] = null;
      }
      setRealOHLC(priceDataCache.current[sym]);
    } catch (e) {
      console.warn('price_data fetch error:', e);
      priceDataCache.current[sym] = null;
      setRealOHLC(null);
    } finally {
      setOhlcLoading(false);
    }
  }, []);

  // 當選中標的改變時，自動載入真實 OHLC
  useEffect(() => {
    if (selectedSym) {
      loadPriceData(selectedSym);
    }
  }, [selectedSym, loadPriceData]);

  // 切換選中標的
  const selectSymbol = (sym) => {
    setChartLoading(true);
    setRealOHLC(null); // 先清除舊 OHLC
    setSelectedSym(sym);
    setTimeout(() => setChartLoading(false), 50);
  };

  // 格式化輔助函式
  const fmt = n => (n != null && !isNaN(n)) ? Math.round(n).toLocaleString("zh-TW") : "0";
  const fmtDec = (n, d = 2) => (n != null && !isNaN(n)) ? Number(n).toFixed(d) : "-";
  const fmtPct = n => (n != null && !isNaN(n)) ? `${n >= 0 ? "+" : ""}${Number(n).toFixed(2)}%` : "0.00%";

  return (
    <div className="dashboard-wrapper">
      {/* 頂部 Tab 切換列 */}
      <div className="dashboard-tabs">
        {[
          { key: "portfolio", icon: <DollarSign size={16}/>, label: "投資組合對帳" },
          { key: "chart",     icon: <BarChart2  size={16}/>, label: "K線訊號對照" },
          { key: "orders",    icon: <List       size={16}/>, label: `委託紀錄 (${visibleOrders.length})` },
          { key: "settings",  icon: <Settings   size={16}/>, label: "帳號設定" },
        ].map(tb => (
          <button key={tb.key} className={tab === tb.key ? "tab active" : "tab"} onClick={() => setTab(tb.key)}>
            {tb.icon} {tb.label}
          </button>
        ))}
      </div>

      <div className="tab-content">

        {/* ══════════════════════════════════════════════════════════
            TAB 1: 投資組合對帳
        ══════════════════════════════════════════════════════════ */}
        {tab === "portfolio" && (
          !isPaid ? <Locked /> : portfolio ? (
            <>
              {/* 舊紀錄超限提醒橫幅（未設防違約上限前的早期模擬單） */}
              {portfolio.isOverBudgetLegacy && (
                <div style={{
                  display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "0.75rem",
                  background: "rgba(245,158,11,0.1)", border: "1px solid rgba(245,158,11,0.35)",
                  borderRadius: "0.75rem", padding: "0.85rem 1.15rem", marginBottom: "1rem", fontSize: "0.82rem"
                }}>
                  <div style={{ display: "flex", alignItems: "center", gap: "0.5rem", lineHeight: 1.5 }}>
                    <AlertCircle size={18} color="#f59e0b" style={{ flexShrink: 0 }} />
                    <span>
                      <strong>偵測到早期的無上限模擬委託紀錄：</strong>
                      累積買進峰值曾達 <strong>NT$ {fmt(portfolio.peakCapitalBase)}</strong>（超出目前設定上限 NT$ {fmt(portfolio.startBase)}），已自動改以<strong>峰值實際投入本金</strong>為分母校正總報酬率。建議清除舊紀錄以新上限重新對帳。
                    </span>
                  </div>
                  <button
                    className="btn btn-outline"
                    style={{ padding: "0.3rem 0.75rem", fontSize: "0.78rem", borderRadius: "0.5rem", borderColor: "#f59e0b", color: "#d97706", whiteSpace: "nowrap" }}
                    onClick={handleClearMyOrders}
                  >
                    <Trash2 size={13} style={{ marginRight: 4 }} /> 清除舊模擬紀錄重新起算
                  </button>
                </div>
              )}

              {/* 資產總覽數據卡 */}
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(220px, 1fr))", gap: "1rem", marginBottom: "1rem" }}>
                <StatCard
                  label="總資產 (Total Equity)"
                  value={`NT$ ${fmt(portfolio.totalEquity)}`}
                  sub={portfolio.initialCostTotal > 0 ? `現金預算 NT$ ${fmt(portfolio.initCap)} + 銜接持股 NT$ ${fmt(portfolio.initialCostTotal)}` : `交割現金上限 NT$ ${fmt(portfolio.initCap)}`}
                  color="var(--accent)"
                  icon={<DollarSign size={20}/>}
                />
                <StatCard
                  label="累積損益 (Total PnL)"
                  value={`${portfolio.pnl >= 0 ? "+" : "-"}NT$ ${fmt(Math.abs(portfolio.pnl))}`}
                  sub={`報酬率 ${fmtPct(portfolio.ret)}${portfolio.isOverBudgetLegacy ? '（以峰值投入基準計）' : ''}`}
                  color={portfolio.pnl >= 0 ? "#ef4444" : "#22c55e"}
                  icon={portfolio.pnl >= 0 ? <TrendingUp size={20}/> : <TrendingDown size={20}/>}
                />
                <StatCard
                  label="可用交割現金"
                  value={`NT$ ${fmt(portfolio.cash)}`}
                  sub={`含 ${portfolio.reservePct}% 安全保留金 NT$ ${fmt(portfolio.reserveCash)}`}
                  color="#94a3b8"
                  icon={<DollarSign size={20}/>}
                />
                <StatCard
                  label="持倉標的數"
                  value={`${portfolio.openPos.length} 個`}
                  sub={`持倉市值 NT$ ${fmt(portfolio.positionValue)}`}
                  color="#a78bfa"
                  icon={<BarChart2 size={20}/>}
                />
              </div>

              {/* 防違約交割額度監控列 */}
              <div style={{
                background: "var(--card-bg)", border: "1px solid var(--border)", borderRadius: "0.75rem",
                padding: "0.85rem 1.25rem", marginBottom: "1.5rem",
                display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "0.75rem"
              }}>
                <div style={{ display: "flex", alignItems: "center", gap: "0.6rem", flexWrap: "wrap", fontSize: "0.83rem" }}>
                  <Shield size={16} color="#22c55e" />
                  <strong>防違約交割安全水位：</strong>
                  <span>可動用買進額度 <strong style={{ color: portfolio.safeRemainingCash > 0 ? "#22c55e" : "#ef4444" }}>NT$ {fmt(portfolio.safeRemainingCash)}</strong></span>
                  <span style={{ color: "var(--text-muted)" }}>·</span>
                  <span>今日已買進 <strong>NT$ {fmt(portfolio.todayBuyTwd)}</strong>{portfolio.maxDailyBuyTwd > 0 ? ` / 日上限 NT$ ${fmt(portfolio.maxDailyBuyTwd)}` : ''}</span>
                  <span style={{ color: "var(--text-muted)" }}>·</span>
                  <span>{(userConfig.risk_config?.allow_odd_lot ?? true) ? '✅ 零股自動補齊已開啟' : '🚫 僅限整張（超限擋單）'}</span>
                </div>
                <button
                  className="btn btn-outline"
                  style={{ padding: "0.3rem 0.75rem", fontSize: "0.78rem", borderRadius: "0.5rem" }}
                  onClick={() => setTab("settings")}
                >
                  <Settings size={13} style={{ marginRight: 4 }} /> 調整資金上限 / 銜接持股
                </button>
              </div>

              {/* 目前持倉明細表 */}
              <div style={{ background: "var(--card-bg)", border: "1px solid var(--border)", borderRadius: "0.875rem", padding: "1.25rem", marginBottom: "1.5rem" }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "1rem" }}>
                  <h3 style={{ fontSize: "1rem", fontWeight: 700, margin: 0, display: "flex", alignItems: "center", gap: "0.5rem" }}>
                    💼 目前持倉明細 ({portfolio.openPos.length})
                  </h3>
                  <span style={{ fontSize: "0.8rem", color: "var(--text-muted)" }}>點擊任一標的立即跳轉 K 線對照圖</span>
                </div>

                {portfolio.openPos.length === 0 ? (
                  <div className="empty-state" style={{ padding: "2.5rem 1rem", textAlign: "center" }}>
                    <p style={{ margin: 0, color: "var(--text-muted)" }}>目前無持倉，模型正在監控 {allSymbols.length} 個標的尋找最佳進場點（若已有現有持股，可至「帳號設定」匯入銜接）</p>
                  </div>
                ) : (
                  <div className="orders-table">
                    <table>
                      <thead>
                        <tr>
                          <th>標的</th>
                          <th>來源 / 狀態</th>
                          <th>持倉量</th>
                          <th>均價</th>
                          <th>現價</th>
                          <th>持倉市值</th>
                          <th>未實現損益</th>
                          <th>報酬率</th>
                          <th>操作</th>
                        </tr>
                      </thead>
                      <tbody>
                        {portfolio.openPos.map(p => (
                          <tr key={p.symbol} style={{ cursor: "pointer" }} onClick={() => { selectSymbol(p.symbol); setTab("chart"); }}>
                            <td>
                              <strong style={{ color: "var(--accent)", fontSize: "0.95rem" }}>{p.symbol}</strong>
                              <span style={{ marginLeft: "0.4rem", fontSize: "0.8rem", color: "var(--text-muted)" }}>{p.name}</span>
                            </td>
                            <td>
                              <div style={{ display: "flex", gap: "0.3rem", flexWrap: "wrap" }}>
                                {p.isInitial && (
                                  <span style={{ fontSize: "0.72rem", padding: "0.12rem 0.4rem", borderRadius: "0.3rem", background: "rgba(59,130,246,0.12)", color: "#3b82f6", fontWeight: 600 }}>
                                    📌 銜接持股
                                  </span>
                                )}
                                {p.isExcluded && (
                                  <span style={{ fontSize: "0.72rem", padding: "0.12rem 0.4rem", borderRadius: "0.3rem", background: "rgba(245,158,11,0.15)", color: "#f59e0b", fontWeight: 600 }}>
                                    🛡️ 排除保護
                                  </span>
                                )}
                                <span style={{ fontSize: "0.72rem", padding: "0.12rem 0.4rem", borderRadius: "0.3rem", background: "rgba(128,128,128,0.1)" }}>
                                  {p.modelStatus}
                                </span>
                              </div>
                            </td>
                            <td>{p.qtyDisplay}</td>
                            <td>NT$ {fmtDec(p.avg)}</td>
                            <td><strong>NT$ {fmtDec(p.mkt)}</strong></td>
                            <td>NT$ {fmt(p.val)}</td>
                            <td style={{ color: p.pnl >= 0 ? "#ef4444" : "#22c55e", fontWeight: 700 }}>
                              {p.pnl >= 0 ? "+" : ""}{fmt(p.pnl)}
                            </td>
                            <td style={{ color: p.ret >= 0 ? "#ef4444" : "#22c55e", fontWeight: 700 }}>
                              {fmtPct(p.ret)}
                            </td>
                            <td>
                              <button
                                className="btn btn-outline"
                                style={{ padding: "0.25rem 0.6rem", fontSize: "0.75rem", borderRadius: "1rem" }}
                                onClick={(e) => { e.stopPropagation(); selectSymbol(p.symbol); setTab("chart"); }}
                              >
                                <Eye size={12} style={{ marginRight: 3 }}/> K線圖
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </>
          ) : (
            <div style={{ textAlign: "center", padding: "4rem" }}><Loader2 size={36} className="animate-spin" /></div>
          )
        )}

        {/* ══════════════════════════════════════════════════════════
            TAB 2: K線訊號對照（個別標的即時圖表）
        ══════════════════════════════════════════════════════════ */}
        {tab === "chart" && (
          !isPaid ? <Locked /> : (
            <>
              {/* 49 標的快速選取導航列 */}
              <div style={{
                background: "var(--card-bg)", border: "1px solid var(--border)",
                borderRadius: "0.875rem", padding: "1rem", marginBottom: "1.25rem"
              }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "0.75rem", marginBottom: "0.75rem" }}>
                  <div style={{ display: "flex", gap: "0.5rem", alignItems: "center" }}>
                    <span style={{ fontSize: "0.85rem", fontWeight: 600, color: "var(--text-muted)" }}>篩選標的：</span>
                    {["ALL", "TW", "US"].map(m => {
                      const twCnt = allSymbols.filter(s => /^\d+$/.test(s)).length;
                      const usCnt = allSymbols.length - twCnt;
                      return (
                        <button
                          key={m}
                          className={`btn ${marketFilter === m ? "btn-black" : "btn-outline"}`}
                          style={{ padding: "0.25rem 0.75rem", fontSize: "0.78rem", borderRadius: "1rem" }}
                          onClick={() => setMarketFilter(m)}
                        >
                          {m === "ALL" ? `全部 (${allSymbols.length})` : m === "TW" ? `台股 (${twCnt})` : `美股 (${usCnt})`}
                        </button>
                      );
                    })}
                  </div>

                  {/* 搜尋標的 */}
                  <div style={{ position: "relative", minWidth: 180 }}>
                    <Search size={14} style={{ position: "absolute", left: "0.6rem", top: "50%", transform: "translateY(-50%)", color: "var(--text-muted)" }}/>
                    <input
                      type="text"
                      placeholder="搜尋代碼或名稱..."
                      value={searchSym}
                      onChange={e => setSearchSym(e.target.value.toUpperCase())}
                      style={{
                        padding: "0.35rem 0.6rem 0.35rem 1.8rem",
                        fontSize: "0.8rem", borderRadius: "1rem",
                        border: "1px solid var(--border)", background: "transparent",
                        color: "inherit", width: "100%"
                      }}
                    />
                  </div>
                </div>

                {/* 標的 Pill 按鈕清單 */}
                <div style={{
                  display: "flex", flexWrap: "wrap", gap: "0.4rem",
                  maxHeight: 140, overflowY: "auto", paddingRight: "0.25rem"
                }}>
                  {allSymbols
                    .filter(sym => {
                      if (marketFilter === "TW" && !sym.match(/^\d+$/)) return false;
                      if (marketFilter === "US" && sym.match(/^\d+$/)) return false;
                      if (searchSym) {
                        const name = SYMBOL_NAMES[sym] || '';
                        return sym.includes(searchSym) || name.includes(searchSym);
                      }
                      return true;
                    })
                    .map(sym => {
                      const isSelected = selectedSym === sym;
                      const hasSig = signals.some(s => s.symbol === sym);
                      const hasOrder = simOrders.some(o => o.symbol === sym);
                      return (
                        <button
                          key={sym}
                          onClick={() => selectSymbol(sym)}
                          style={{
                            padding: "0.3rem 0.65rem",
                            borderRadius: "0.5rem",
                            border: isSelected ? "2px solid var(--accent)" : "1px solid var(--border)",
                            background: isSelected ? "var(--accent)" : "rgba(255,255,255,0.03)",
                            color: isSelected ? "#fff" : "inherit",
                            fontSize: "0.8rem",
                            fontWeight: isSelected ? 700 : 500,
                            cursor: "pointer",
                            display: "flex", alignItems: "center", gap: "0.35rem",
                            transition: "all 0.15s ease",
                          }}
                        >
                          <span>{sym}</span>
                          {SYMBOL_NAMES[sym] && (
                            <span style={{ fontSize: "0.72rem", opacity: isSelected ? 0.9 : 0.6 }}>
                              {SYMBOL_NAMES[sym]}
                            </span>
                          )}
                          {(hasSig || hasOrder) && (
                            <span style={{
                              width: 6, height: 6, borderRadius: "50%",
                              background: isSelected ? "#fff" : "#ef4444"
                            }}/>
                          )}
                        </button>
                      );
                    })}
                </div>
              </div>

              {/* K 線圖表區塊 */}
              <div style={{
                background: "var(--card-bg)", border: "1px solid var(--border)",
                borderRadius: "0.875rem", padding: "1.25rem", marginBottom: "1.5rem"
              }}>
                {chartLoading || ohlcLoading ? (
                  <div style={{ textAlign: "center", padding: "4rem" }}>
                    <Loader2 size={32} className="animate-spin" />
                    <p style={{ marginTop: "0.75rem", fontSize: "0.85rem", color: "var(--text-muted)" }}>
                      {ohlcLoading ? "載入真實行情資料中..." : "切換標的中..."}
                    </p>
                  </div>
                ) : !isRealData && (!chartData || chartData.length < 5) ? (
                  /* 無真實 OHLC 且無訊號時間軸可用：顯示明確的「暫無行情」說明，不顯示假 K 線 */
                  <div style={{
                    textAlign: "center", padding: "3.5rem 2rem",
                    background: "rgba(239,68,68,0.04)", borderRadius: "0.75rem",
                    border: "1px dashed rgba(239,68,68,0.25)"
                  }}>
                    <div style={{ fontSize: "2.5rem", marginBottom: "0.75rem" }}>📉</div>
                    <h3 style={{ margin: "0 0 0.5rem", fontSize: "1rem", fontWeight: 700 }}>
                      {selectedSym} {SYMBOL_NAMES[selectedSym] || ''} · 暫無行情資料
                    </h3>
                    <p style={{ margin: "0 0 0.75rem", color: "var(--text-muted)", fontSize: "0.85rem", maxWidth: 420, marginInline: "auto" }}>
                      此標的目前在 Firestore 中尚無真實 K 線快取。可能原因：
                    </p>
                    <ul style={{ display: "inline-block", textAlign: "left", color: "var(--text-muted)", fontSize: "0.82rem", lineHeight: 1.8 }}>
                      <li>yfinance 查無此標的的行情資料（如上櫃標的 ticker 格式問題）</li>
                      <li>後端排程尚未執行（每日 13:35 台股 / 23:00 美股 自動更新）</li>
                      <li>標的可能暫停交易或已下市</li>
                    </ul>
                    <p style={{ margin: "0.75rem 0 0", color: "var(--text-muted)", fontSize: "0.78rem" }}>
                      ⏳ 下次後端排程執行後將自動同步，或請聯繫管理員確認標的狀態。
                    </p>
                  </div>
                ) : (
                  <>
                    {/* 資料來源標示 */}
                    <div style={{ marginBottom: "0.5rem", display: "flex", alignItems: "center", gap: "0.5rem" }}>
                      {isRealData ? (
                        <span style={{
                          fontSize: "0.75rem", padding: "0.2rem 0.6rem", borderRadius: 999,
                          background: "rgba(34,197,94,0.15)", color: "#22c55e", fontWeight: 700
                        }}>
                          ✅ 真實行情 (Yahoo Finance 日線，由後端每日更新)
                        </span>
                      ) : (
                        <span style={{
                          fontSize: "0.75rem", padding: "0.2rem 0.6rem", borderRadius: 999,
                          background: "rgba(239,68,68,0.12)", color: "#f59e0b", fontWeight: 700
                        }}>
                          ⚠️ 此標的尚無真實行情快取（後端下次排程執行後自動更新），目前顯示訊號時間軸輔助圖
                        </span>
                      )}
                    </div>

                    <Chart
                      data={chartData}
                      markers={markers}
                      symbol={selectedSym}
                      title={`${selectedSym} ${SYMBOL_NAMES[selectedSym] || ''} · LVIS V2 策略 K 線對照`}
                      subtitle={`${selectedSym.match(/^\d+$/) ? '台股' : '美股'} · ${isRealData ? '真實歷史日K · ' : ''}包含策略進出場點位、加碼點與停損標記`}
                    />

                    {/* 圖例說明 */}
                    <div style={{
                      display: "flex", gap: "1.25rem", marginTop: "0.5rem",
                      fontSize: "0.8rem", color: "var(--text-muted)", flexWrap: "wrap",
                      padding: "0.5rem 0.75rem", background: "rgba(128,128,128,0.05)", borderRadius: "0.5rem"
                    }}>
                      <span>📈 台灣習慣：<strong style={{ color: "#ef4444" }}>紅漲</strong> / <strong style={{ color: "#22c55e" }}>綠跌</strong></span>
                      <span>▲ <strong style={{ color: "#ef4444" }}>進場 / 加碼買進</strong>（標記於 K 棒下方）</span>
                      <span>▼ <strong style={{ color: "#3b82f6" }}>停損 / 獲利出場</strong>（標記於 K 棒上方）</span>
                      <span>💡 <strong>說明</strong>：圖中箭頭代表 LVIS V2 演算法即時偵測之策略進出場點位；實際券商下單執行結果請點選「委託紀錄」對照單號與狀態。</span>
                      <span>🔍 支援滾輪放大縮小、按住拖曳歷史時間軸</span>
                    </div>
                  </>
                )}
              </div>

              {/* 個別標的進出場對照表 */}
              <div style={{
                background: "var(--card-bg)", border: "1px solid var(--border)",
                borderRadius: "0.875rem", padding: "1.25rem"
              }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "1rem" }}>
                  <h3 style={{ fontSize: "0.95rem", fontWeight: 700, margin: 0 }}>
                    📋 {selectedSym} {SYMBOL_NAMES[selectedSym] || ''} · 個別進出場歷史明細對照 ({currentSymSignals.length} 筆訊號 / {currentSymOrders.length} 筆委託)
                  </h3>
                </div>

                {currentSymSignals.length === 0 && currentSymOrders.length === 0 ? (
                  <div className="empty-state" style={{ padding: "2rem", textAlign: "center" }}>
                    <p style={{ margin: 0, color: "var(--text-muted)", fontSize: "0.85rem" }}>
                      📡 此標的目前處於監控觀察階段，模型等待 EMA 均線排列與量能結構突破觸發，尚未產生實盤進出場紀錄。
                    </p>
                  </div>
                ) : (
                  <div className="orders-table">
                    <table>
                      <thead>
                        <tr>
                          <th>時間</th>
                          <th>動作訊號</th>
                          <th>價格</th>
                          <th>停損價</th>
                          <th>下單單號</th>
                          <th>狀態</th>
                          <th>策略說明</th>
                        </tr>
                      </thead>
                      <tbody>
                        {[...currentSymSignals].reverse().map((s, idx) => {
                          const sigInfo = SIGNAL_LABELS[s.type] || { label: s.type, color: '#888', isEntry: s.type?.includes('ENTRY') };
                          const matchingOrder = currentSymOrders.find(o =>
                            Math.abs(new Date(o.timestamp) - new Date(s.timestamp)) < 60000 ||
                            o.signal === s.type
                          );
                          return (
                            <tr key={s.id || idx}>
                              <td style={{ fontSize: "0.78rem" }}>{new Date(s.timestamp).toLocaleString("zh-TW")}</td>
                              <td>
                                <span style={{
                                  background: sigInfo.isEntry ? "rgba(239,68,68,0.12)" : "rgba(59,130,246,0.12)",
                                  color: sigInfo.isEntry ? "#ef4444" : "#3b82f6",
                                  padding: "0.2rem 0.6rem", borderRadius: 999,
                                  fontSize: "0.78rem", fontWeight: 700
                                }}>
                                  {sigInfo.isEntry ? '▲' : '▼'} {sigInfo.label} ({s.type})
                                </span>
                              </td>
                              <td><strong>NT$ {fmtDec(s.price)}</strong></td>
                              <td style={{ color: "#ef4444" }}>NT$ {fmtDec(s.stop_loss)}</td>
                              <td>
                                <code style={{ fontSize: "0.78rem" }}>
                                  {matchingOrder?.order_id || '自動委託已送出'}
                                </code>
                              </td>
                              <td>
                                <span className="badge badge-success">
                                  ✓ {matchingOrder?.status?.replace('OrderStatus.', '') || '已執行'}
                                </span>
                              </td>
                              <td style={{ fontSize: "0.78rem", color: "var(--text-muted)" }}>{s.comment || '量能突破入場'}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </>
          )
        )}

        {/* ══════════════════════════════════════════════════════════
            TAB 3: 委託紀錄（即時 Shioaji 自動模擬/真實委託對帳）
        ══════════════════════════════════════════════════════════ */}
        {tab === "orders" && (
          !isPaid ? <Locked /> : (
            <div style={{ background: "var(--card-bg)", border: "1px solid var(--border)", borderRadius: "0.875rem", padding: "1.25rem" }}>
              
              {/* 頂部下單模式與切換橫幅 */}
              <div style={{
                display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap',
                gap: '0.75rem', padding: '0.85rem 1.1rem', borderRadius: '0.75rem',
                background: userConfig.trading_mode === 'live' ? 'rgba(239, 68, 68, 0.08)' : 'rgba(34, 197, 94, 0.08)',
                border: userConfig.trading_mode === 'live' ? '1px solid rgba(239, 68, 68, 0.25)' : '1px solid rgba(34, 197, 94, 0.25)',
                marginBottom: '1.25rem',
              }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.65rem' }}>
                  <span style={{ fontSize: '1.25rem' }}>{userConfig.trading_mode === 'live' ? '🔴' : '🟢'}</span>
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                      <strong style={{ fontSize: '0.95rem', color: userConfig.trading_mode === 'live' ? '#ef4444' : '#22c55e' }}>
                        {userConfig.trading_mode === 'live' ? '真實下單串接模式 (Live Trading)' : '模擬自動下單模式 (Simulation)'}
                      </strong>
                      <span style={{
                        fontSize: '0.72rem', padding: '0.15rem 0.5rem', borderRadius: '0.3rem',
                        background: userConfig.trading_mode === 'live' ? 'rgba(239, 68, 68, 0.15)' : 'rgba(34, 197, 94, 0.15)',
                        color: userConfig.trading_mode === 'live' ? '#ef4444' : '#22c55e', fontWeight: 600
                      }}>
                        {userConfig.trading_mode === 'live' ? '實盤' : '模擬'}
                      </span>
                    </div>
                    <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginTop: '0.15rem' }}>
                      {userConfig.trading_mode === 'live'
                        ? (userConfig.shioaji_api_key ? '已綁定個人 API 金鑰，由排程自動發送至永豐金實盤' : '尚未完整設定 API 金鑰，請點擊右側設定進行個人串接')
                        : '由永豐金 Shioaji 模擬撮合環境每日自動執行，全透明追蹤，不動用真實資金'}
                    </div>
                  </div>
                </div>
                <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                  <button
                    className="btn btn-outline"
                    style={{ padding: '0.35rem 0.8rem', fontSize: '0.78rem', borderRadius: '0.5rem', display: 'flex', alignItems: 'center', gap: '0.3rem' }}
                    onClick={() => setTab('settings')}
                  >
                    <Settings size={14} /> 串接真實帳號 / 切換模式
                  </button>
                  <button
                    className="btn btn-outline"
                    style={{ padding: '0.35rem 0.8rem', fontSize: '0.78rem', borderRadius: '0.5rem', color: '#94a3b8', display: 'flex', alignItems: 'center', gap: '0.3rem' }}
                    onClick={handleClearMyOrders}
                    title="清空此畫面目前的歷史模擬紀錄"
                  >
                    <Trash2 size={14} /> 清除我的模擬紀錄
                  </button>
                </div>
              </div>

              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "0.75rem", marginBottom: "0.75rem" }}>
                <div>
                  <h3 style={{ fontSize: "1.05rem", fontWeight: 700, margin: 0 }}>
                    📋 委託紀錄明細 ({visibleOrders.length} 筆)
                  </h3>
                  <p style={{ margin: "0.25rem 0 0", fontSize: "0.82rem", color: "var(--text-muted)" }}>
                    {userConfig.trading_mode === 'live' ? '永豐金真實帳戶實盤委託紀錄' : '永豐金 Shioaji 模擬撮合環境委託紀錄，全透明可對照驗證'}
                  </p>
                </div>

                {/* 篩選標籤 */}
                <div style={{ display: "flex", gap: "0.4rem" }}>
                  {[
                    { key: "ALL", label: "全部" },
                    { key: "TW",  label: "台股" },
                    { key: "US",  label: "美股" },
                    { key: "BUY", label: "買進" },
                    { key: "SELL",label: "賣出" },
                  ].map(f => (
                    <button
                      key={f.key}
                      className={`btn ${orderFilter === f.key ? "btn-black" : "btn-outline"}`}
                      style={{ padding: "0.25rem 0.7rem", fontSize: "0.78rem", borderRadius: "1rem" }}
                      onClick={() => setOrderFilter(f.key)}
                    >
                      {f.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* 狀態說明 */}
              <div style={{
                fontSize: "0.78rem", padding: "0.6rem 0.9rem", borderRadius: "0.5rem",
                background: "rgba(59,130,246,0.07)", border: "1px solid rgba(59,130,246,0.2)",
                color: "var(--text-muted)", marginBottom: "1rem", lineHeight: 1.7
              }}>
                📌 委託狀態說明：
                &nbsp;<strong style={{ color: "#22c55e" }}>✅ PendingSubmit / Submitted</strong> = 委託已成功送出（Shioaji 撮合系統受理中）；
                &nbsp;<strong style={{ color: "#f59e0b" }}>🛡️ 風控擋單</strong> = 超出設定資金或單筆/單日買進上限，主動攔截以防違約交割；
                &nbsp;<strong style={{ color: "#ef4444" }}>❌ Failed</strong> = 委託失敗（通常因非交易時間、無庫存賣出或漲跌停限制）。
                <br />
                ℹ️ 美股標的受限於永豐金 Shioaji API 僅支援台灣市場，系統每日 05:15 僅於「K線訊號對照」同步美股 LVIS V2 策略訊號，不產生美股委託單；台股上櫃 (.TWO) 標的於模擬模式下亦僅同步訊號。
              </div>

              {visibleOrders.length === 0 ? (
                <div className="empty-state" style={{ padding: "3rem", textAlign: "center" }}>
                  <p style={{ margin: 0, color: "var(--text-muted)" }}>
                    尚無委託紀錄（已重置或等待排程執行）。
                    週一～五 13:25 台股最新 K 棒出現新訊號時，系統將自動依策略執行委託（05:15 同步美股訊號）。
                  </p>
                </div>
              ) : (
                <div className="orders-table">
                  <table>
                    <thead>
                      <tr>
                        <th>委託時間</th>
                        <th>標的</th>
                        <th>市場</th>
                        <th>方向</th>
                        <th>委託價格</th>
                        <th>張數/股數</th>
                        <th>委託單號 (Order ID)</th>
                        <th>觸發訊號</th>
                        <th>委託狀態</th>
                        <th>操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {visibleOrders
                        .filter(o => {
                          if (orderFilter === "TW" && !o.symbol?.match(/^\d+$/)) return false;
                          if (orderFilter === "US" && o.symbol?.match(/^\d+$/)) return false;
                          if (orderFilter === "BUY" && !o.type?.includes("BUY")) return false;
                          if (orderFilter === "SELL" && !o.type?.includes("SELL")) return false;
                          return true;
                        })
                        .slice(0, 100)
                        .map((o, idx) => {
                          const isBuy = o.type?.includes("BUY");
                          // 判斷真實委託狀態
                          const rawStatus = o.status || '';
                          const isBlocked = rawStatus.includes('Blocked');
                          const isFailed = !isBlocked && (rawStatus.includes('Failed') || rawStatus.includes('failed') || (!o.order_id && rawStatus !== ''));
                          const isAccepted = rawStatus.includes('PendingSubmit') || rawStatus.includes('Submitted') || rawStatus.includes('Filled');
                          const hasOrderId = o.order_id && o.order_id.length > 0;
                          const unitLabel = o.unit || (o.order_lot === 'IntradayOdd' ? '股' : (o.market === 'TW' || o.symbol?.match(/^\d+$/) ? '張' : '股'));
                          return (
                            <tr key={o.id || idx}>
                              <td style={{ fontSize: "0.78rem" }}>{new Date(o.timestamp).toLocaleString("zh-TW")}</td>
                              <td>
                                <strong>{o.symbol}</strong>
                                <span style={{ marginLeft: "0.35rem", fontSize: "0.78rem", color: "var(--text-muted)" }}>
                                  {SYMBOL_NAMES[o.symbol] || ''}
                                </span>
                              </td>
                              <td>
                                <span style={{ fontSize: "0.75rem", padding: "0.15rem 0.4rem", borderRadius: "0.3rem", background: "rgba(128,128,128,0.1)" }}>
                                  {o.market || (o.symbol?.match(/^\d+$/) ? 'TW' : 'US')}
                                </span>
                              </td>
                              <td>
                                <span style={{
                                  background: isBuy ? 'rgba(239,68,68,0.12)' : 'rgba(34,197,94,0.12)',
                                  color: isBuy ? '#ef4444' : '#22c55e',
                                  padding: "0.2rem 0.5rem", borderRadius: 999, fontSize: "0.78rem", fontWeight: 700
                                }}>
                                  {isBuy ? '▲ 買進' : '▼ 賣出'}
                                </span>
                              </td>
                              <td>NT$ {fmtDec(o.price)}</td>
                              <td>
                                {o.qty} {unitLabel}
                                {o.order_lot === 'IntradayOdd' && (
                                  <span style={{ marginLeft: 4, fontSize: "0.68rem", color: "#3b82f6" }}>零股</span>
                                )}
                              </td>
                              <td>
                                <code style={{ fontSize: "0.78rem" }}>
                                  {hasOrderId ? o.order_id : <span style={{ color: "var(--text-muted)" }}>無單號</span>}
                                </code>
                              </td>
                              <td><span style={{ fontSize: "0.75rem", color: "var(--accent)" }}>{o.signal || '-'}</span></td>
                              <td>
                                {isBlocked ? (
                                  <div>
                                    <span style={{
                                      display: "inline-flex", alignItems: "center", gap: "0.25rem",
                                      padding: "0.2rem 0.6rem", borderRadius: 999, fontSize: "0.75rem",
                                      background: "rgba(245,158,11,0.15)", color: "#f59e0b", fontWeight: 700
                                    }} title={o.block_reason || '風控擋單，避免違約交割'}>
                                      🛡️ 風控擋單
                                    </span>
                                    {o.block_reason && (
                                      <div style={{ fontSize: "0.7rem", color: "var(--text-muted)", marginTop: 2, maxWidth: 220 }}>
                                        {o.block_reason}
                                      </div>
                                    )}
                                  </div>
                                ) : isFailed ? (
                                  <span style={{
                                    display: "inline-flex", alignItems: "center", gap: "0.25rem",
                                    padding: "0.2rem 0.6rem", borderRadius: 999, fontSize: "0.75rem",
                                    background: "rgba(239,68,68,0.12)", color: "#ef4444", fontWeight: 700
                                  }} title="委託失敗：通常因非交易時間、無庫存賣出、價格超出漲跌停限制">
                                    ❌ 委託失敗
                                  </span>
                                ) : isAccepted ? (
                                  <span style={{
                                    display: "inline-flex", alignItems: "center", gap: "0.25rem",
                                    padding: "0.2rem 0.6rem", borderRadius: 999, fontSize: "0.75rem",
                                    background: "rgba(34,197,94,0.12)", color: "#22c55e", fontWeight: 700
                                  }} title="委託已成功送出，Shioaji 模擬環境受理中">
                                    ✅ {rawStatus.includes('Filled') ? '已成交' : '委託送出'}
                                  </span>
                                ) : (
                                  <span style={{
                                    padding: "0.2rem 0.6rem", borderRadius: 999, fontSize: "0.75rem",
                                    background: "rgba(148,163,184,0.12)", color: "#94a3b8", fontWeight: 600
                                  }}>
                                    {rawStatus.replace('OrderStatus.', '') || '未知'}
                                  </span>
                                )}
                              </td>
                              <td>
                                <button
                                  className="btn btn-outline"
                                  style={{ padding: "0.2rem 0.5rem", fontSize: "0.72rem", borderRadius: "1rem" }}
                                  onClick={() => { selectSymbol(o.symbol); setTab("chart"); }}
                                >
                                  對照K線
                                </button>
                              </td>
                            </tr>
                          );
                        })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )
        )}

        {/* ══════════════════════════════════════════════════════════
            TAB 4: 帳號設定
        ══════════════════════════════════════════════════════════ */}
        {tab === "settings" && (
          <div style={{ maxWidth: 680 }}>
            {/* 1. 基本訂閱權限卡 */}
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "1rem", flexWrap: "wrap", gap: "0.5rem" }}>
              <h3 style={{ margin: 0, fontSize: "1.1rem" }}>👤 帳戶訂閱與權限</h3>
              <span style={{
                fontSize: "0.72rem", padding: "0.2rem 0.6rem", borderRadius: 999,
                background: "rgba(59,130,246,0.1)", color: "var(--accent)", fontWeight: 600
              }}>
                UI v2.4 · 含資金上限與零股風控
              </span>
            </div>
            <div style={{ background: "var(--card-bg)", border: "1px solid var(--border)", borderRadius: "0.875rem", padding: "1.5rem", marginBottom: "1.5rem" }}>
              <div style={{ display: "flex", alignItems: "center", gap: "1rem", marginBottom: "1.25rem" }}>
                {user.photoURL ? (
                  <img src={user.photoURL} alt="" style={{ width: 48, height: 48, borderRadius: "50%" }}/>
                ) : (
                  <div style={{ width: 48, height: 48, borderRadius: "50%", background: "var(--accent)", color: "#fff", display: "flex", alignItems: "center", justifyContent: "center", fontWeight: 700 }}>
                    {user.email?.[0]?.toUpperCase()}
                  </div>
                )}
                <div>
                  <h4 style={{ margin: 0, fontSize: "1rem" }}>{user.displayName || user.email}</h4>
                  <p style={{ margin: "0.2rem 0 0", fontSize: "0.82rem", color: "var(--text-muted)" }}>UID: {user.uid}</p>
                </div>
              </div>

              <div style={{ borderTop: "1px solid var(--border)", paddingTop: "1rem" }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "0.75rem" }}>
                  <span style={{ fontSize: "0.88rem", fontWeight: 500 }}>服務訂閱狀態：</span>
                  <span style={{
                    background: isPaid ? "rgba(34,197,94,0.15)" : "rgba(239,68,68,0.12)",
                    color: isPaid ? "#22c55e" : "#ef4444",
                    padding: "0.25rem 0.8rem", borderRadius: 999, fontSize: "0.82rem", fontWeight: 700,
                  }}>
                    {isPaid ? "✅ 尊榮會員（自動下單啟用中）" : "⏸ 尚未開通付費"}
                  </span>
                </div>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "0.75rem" }}>
                  <span style={{ fontSize: "0.88rem", fontWeight: 500 }}>當前運作模式：</span>
                  <span style={{
                    fontSize: "0.85rem", fontWeight: 700,
                    color: userConfig.trading_mode === 'live' ? "#ef4444" : "#22c55e"
                  }}>
                    {userConfig.trading_mode === 'live' ? "🔴 永豐金證券 Shioaji API (真實下單串接)" : "🟢 永豐金證券 Shioaji API (模擬模式)"}
                  </span>
                </div>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "0.75rem" }}>
                  <span style={{ fontSize: "0.88rem", fontWeight: 500 }}>監控模型：</span>
                  <span style={{ fontSize: "0.85rem", color: "var(--text)" }}>LVIS V2（49 檔台美股全標的）</span>
                </div>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <span style={{ fontSize: "0.88rem", fontWeight: 500 }}>自動排程時間：</span>
                  <span style={{ fontSize: "0.85rem", color: "var(--text-muted)" }}>週一～五 13:25（台股下單） / 05:15（美股訊號同步）</span>
                </div>
              </div>
            </div>

            {/* 2. 資產金額上限（防違約交割）與現有持股銜接設定（置頂優先顯示） */}
            <h3 style={{ marginBottom: "1rem", fontSize: "1.1rem", display: "flex", alignItems: "center", gap: "0.5rem" }}>
              <Shield size={20} color="#22c55e" /> 資金上限（防違約交割）與現有持股銜接
            </h3>

            <div style={{ background: "var(--card-bg)", border: "1px solid var(--border)", borderRadius: "0.875rem", padding: "1.5rem", marginBottom: "1.75rem" }}>
              <form onSubmit={handleSaveRiskConfig}>
                {/* 資金上限與防違約參數 */}
                <div style={{ marginBottom: "1.5rem" }}>
                  <label style={{ display: "block", fontSize: "0.88rem", fontWeight: 700, marginBottom: "0.5rem" }}>
                    💰 交割帳戶可動用總資金上限 (NT$) — 快速設定：
                  </label>
                  <div style={{ display: "flex", gap: "0.45rem", flexWrap: "wrap", marginBottom: "0.75rem" }}>
                    {[500_000, 1_000_000, 2_000_000, 3_000_000, 5_000_000, 10_000_000].map(preset => (
                      <button
                        key={preset}
                        type="button"
                        className={`btn ${Number(riskForm.total_capital) === preset ? 'btn-black' : 'btn-outline'}`}
                        style={{ padding: "0.25rem 0.65rem", fontSize: "0.78rem", borderRadius: "1rem" }}
                        onClick={() => setRiskForm(p => ({ ...p, total_capital: preset }))}
                      >
                        {(preset / 10_000).toLocaleString()} 萬
                      </button>
                    ))}
                  </div>
                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "0.85rem" }}>
                    <div>
                      <label style={{ display: "block", fontSize: "0.78rem", color: "var(--text-muted)", marginBottom: "0.25rem" }}>
                        總投入資金上限 (NT$)
                      </label>
                      <input
                        type="number" min="10000" step="10000"
                        value={riskForm.total_capital}
                        onChange={e => setRiskForm(p => ({ ...p, total_capital: Number(e.target.value) }))}
                        style={{ width: "100%", padding: "0.45rem 0.7rem", borderRadius: "0.5rem", border: "1px solid var(--border)", background: "var(--card-bg)", color: "inherit", fontFamily: "monospace" }}
                      />
                    </div>
                    <div>
                      <label style={{ display: "block", fontSize: "0.78rem", color: "var(--text-muted)", marginBottom: "0.25rem" }}>
                        安全保留現金緩衝 (%) — 防 T+2 差額違約
                      </label>
                      <input
                        type="number" min="0" max="90" step="1"
                        value={riskForm.safety_reserve_pct}
                        onChange={e => setRiskForm(p => ({ ...p, safety_reserve_pct: Number(e.target.value) }))}
                        style={{ width: "100%", padding: "0.45rem 0.7rem", borderRadius: "0.5rem", border: "1px solid var(--border)", background: "var(--card-bg)", color: "inherit", fontFamily: "monospace" }}
                      />
                    </div>
                    <div>
                      <label style={{ display: "block", fontSize: "0.78rem", color: "var(--text-muted)", marginBottom: "0.25rem" }}>
                        單筆買進金額上限 (NT$)
                      </label>
                      <input
                        type="number" min="1000" step="10000"
                        value={riskForm.max_single_order_twd}
                        onChange={e => setRiskForm(p => ({ ...p, max_single_order_twd: Number(e.target.value) }))}
                        style={{ width: "100%", padding: "0.45rem 0.7rem", borderRadius: "0.5rem", border: "1px solid var(--border)", background: "var(--card-bg)", color: "inherit", fontFamily: "monospace" }}
                      />
                    </div>
                    <div>
                      <label style={{ display: "block", fontSize: "0.78rem", color: "var(--text-muted)", marginBottom: "0.25rem" }}>
                        單日買進總額上限 (NT$)
                      </label>
                      <input
                        type="number" min="1000" step="10000"
                        value={riskForm.max_daily_buy_twd}
                        onChange={e => setRiskForm(p => ({ ...p, max_daily_buy_twd: Number(e.target.value) }))}
                        style={{ width: "100%", padding: "0.45rem 0.7rem", borderRadius: "0.5rem", border: "1px solid var(--border)", background: "var(--card-bg)", color: "inherit", fontFamily: "monospace" }}
                      />
                    </div>
                  </div>

                  <label style={{ display: "flex", alignItems: "center", gap: "0.5rem", marginTop: "0.85rem", fontSize: "0.84rem", cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      checked={Boolean(riskForm.allow_odd_lot)}
                      onChange={e => setRiskForm(p => ({ ...p, allow_odd_lot: e.target.checked }))}
                    />
                    <span>
                      <strong>高價股超過單筆/剩餘上限時，自動縮減為「盤中零股 (IntradayOdd, 1~999股)」下單</strong>
                      <span style={{ color: "var(--text-muted)", marginLeft: 4 }}>（取消勾選則僅買整張，額度不足時直接擋單）</span>
                    </span>
                  </label>
                </div>

                {/* 現有持股銜接模式 */}
                <div style={{ borderTop: "1px solid var(--border)", paddingTop: "1.25rem", marginBottom: "1.25rem" }}>
                  <label style={{ display: "block", fontSize: "0.88rem", fontWeight: 700, marginBottom: "0.6rem" }}>
                    📦 現有持股銜接模式（開啟自動化前若已持有股票）
                  </label>
                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "0.75rem", marginBottom: "1rem" }}>
                    <div
                      onClick={() => setRiskForm(p => ({ ...p, existing_position_mode: 'managed_with_exclusions' }))}
                      style={{
                        padding: "0.85rem", borderRadius: "0.65rem", cursor: "pointer",
                        border: riskForm.existing_position_mode === 'managed_with_exclusions' ? "2px solid var(--accent)" : "1px solid var(--border)",
                        background: riskForm.existing_position_mode === 'managed_with_exclusions' ? "rgba(59,130,246,0.06)" : "transparent",
                      }}
                    >
                      <strong style={{ fontSize: "0.88rem" }}>✅ 接管既有持股賣出訊號（推薦）</strong>
                      <p style={{ margin: "0.25rem 0 0", fontSize: "0.76rem", color: "var(--text-muted)", lineHeight: 1.45 }}>
                        遇模型出場 (EXIT) 訊號時自動協助賣出既有持倉（排除清單內標的除外），無庫存絕不空賣。
                      </p>
                    </div>
                    <div
                      onClick={() => setRiskForm(p => ({ ...p, existing_position_mode: 'system_only' }))}
                      style={{
                        padding: "0.85rem", borderRadius: "0.65rem", cursor: "pointer",
                        border: riskForm.existing_position_mode === 'system_only' ? "2px solid var(--accent)" : "1px solid var(--border)",
                        background: riskForm.existing_position_mode === 'system_only' ? "rgba(59,130,246,0.06)" : "transparent",
                      }}
                    >
                      <strong style={{ fontSize: "0.88rem" }}>🔒 僅管理系統新單（不動舊庫存）</strong>
                      <p style={{ margin: "0.25rem 0 0", fontSize: "0.76rem", color: "var(--text-muted)", lineHeight: 1.45 }}>
                        自動化僅賣出「啟動後本系統自己買進的股數」，您先前手動買的庫存完全不介入。
                      </p>
                    </div>
                  </div>

                  {/* 排除清單（長線存股保護） */}
                  <div style={{ marginBottom: "1rem" }}>
                    <label style={{ display: "block", fontSize: "0.8rem", fontWeight: 600, marginBottom: "0.3rem" }}>
                      🛡️ 長線保護排除清單（不讓模型自動賣出或加碼，以逗號分隔，例如：2330, 0050）
                    </label>
                    <input
                      type="text"
                      placeholder="例如：2330, 2308"
                      value={excludedInput}
                      onChange={e => setExcludedInput(e.target.value)}
                      style={{ width: "100%", padding: "0.45rem 0.7rem", borderRadius: "0.5rem", border: "1px solid var(--border)", background: "var(--card-bg)", color: "inherit", fontFamily: "monospace", fontSize: "0.85rem" }}
                    />
                  </div>

                  {/* 匯入現有銜接持股明細 */}
                  <div style={{ padding: "1rem", borderRadius: "0.65rem", background: "rgba(128,128,128,0.04)", border: "1px solid var(--border)" }}>
                    <div style={{ fontSize: "0.84rem", fontWeight: 700, marginBottom: "0.5rem" }}>
                      手動登記「現有銜接持股」（納入投資組合對帳與模擬接管）
                    </div>
                    <div style={{ display: "flex", gap: "0.45rem", flexWrap: "wrap", alignItems: "center", marginBottom: "0.75rem" }}>
                      <input
                        type="text" placeholder="代碼 (如 2330)"
                        value={newHolding.symbol}
                        onChange={e => setNewHolding(p => ({ ...p, symbol: e.target.value.toUpperCase() }))}
                        style={{ width: 110, padding: "0.4rem 0.55rem", borderRadius: "0.4rem", border: "1px solid var(--border)", background: "var(--card-bg)", color: "inherit", fontSize: "0.82rem" }}
                      />
                      <input
                        type="number" min="0.01" step="any" placeholder="數量"
                        value={newHolding.qty}
                        onChange={e => setNewHolding(p => ({ ...p, qty: e.target.value }))}
                        style={{ width: 85, padding: "0.4rem 0.55rem", borderRadius: "0.4rem", border: "1px solid var(--border)", background: "var(--card-bg)", color: "inherit", fontSize: "0.82rem" }}
                      />
                      <select
                        value={newHolding.unit}
                        onChange={e => setNewHolding(p => ({ ...p, unit: e.target.value }))}
                        style={{ padding: "0.4rem 0.5rem", borderRadius: "0.4rem", border: "1px solid var(--border)", background: "var(--card-bg)", color: "inherit", fontSize: "0.82rem" }}
                      >
                        <option value="張">張 (1000股)</option>
                        <option value="股">股 (零股/美股)</option>
                      </select>
                      <input
                        type="number" min="0.01" step="any" placeholder="買進均價"
                        value={newHolding.avg_price}
                        onChange={e => setNewHolding(p => ({ ...p, avg_price: e.target.value }))}
                        style={{ width: 110, padding: "0.4rem 0.55rem", borderRadius: "0.4rem", border: "1px solid var(--border)", background: "var(--card-bg)", color: "inherit", fontSize: "0.82rem" }}
                      />
                      <button type="button" className="btn btn-outline" onClick={handleAddHolding} style={{ padding: "0.4rem 0.75rem", fontSize: "0.8rem", borderRadius: "0.4rem" }}>
                        ＋ 加入持股
                      </button>
                    </div>

                    {(riskForm.initial_holdings || []).length === 0 ? (
                      <p style={{ margin: 0, fontSize: "0.78rem", color: "var(--text-muted)" }}>
                        尚未登記現有銜接持股（實盤模式下後端亦會透過永豐金 Shioaji API 自動讀取真實庫存）。
                      </p>
                    ) : (
                      <div style={{ display: "flex", flexWrap: "wrap", gap: "0.45rem" }}>
                        {(riskForm.initial_holdings || []).map(h => (
                          <span key={h.symbol} style={{
                            display: "inline-flex", alignItems: "center", gap: "0.4rem",
                            padding: "0.3rem 0.65rem", borderRadius: "0.5rem", fontSize: "0.78rem",
                            background: "rgba(59,130,246,0.1)", border: "1px solid rgba(59,130,246,0.25)"
                          }}>
                            <strong>{h.symbol}</strong> {Number(h.shares).toLocaleString()} 股 @ NT$ {h.avg_price}
                            <button
                              type="button"
                              onClick={() => handleRemoveHolding(h.symbol)}
                              style={{ background: "none", border: "none", color: "#ef4444", cursor: "pointer", padding: 0, fontWeight: 700 }}
                              title="移除此筆銜接持股"
                            >
                              ✕
                            </button>
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                </div>

                {riskMsg && (
                  <div style={{
                    padding: "0.6rem 0.9rem", borderRadius: "0.5rem", fontSize: "0.82rem",
                    background: riskMsg.startsWith('✅') ? "rgba(34,197,94,0.12)" : "rgba(239,68,68,0.12)",
                    color: riskMsg.startsWith('✅') ? "#22c55e" : "#ef4444",
                    marginBottom: "1rem", fontWeight: 600
                  }}>
                    {riskMsg}
                  </div>
                )}

                <button
                  type="submit"
                  className="btn btn-black"
                  disabled={savingRisk}
                  style={{ padding: "0.55rem 1.3rem", fontSize: "0.88rem", borderRadius: "0.5rem" }}
                >
                  {savingRisk ? "儲存中..." : "🛡️ 儲存資金上限與持股銜接設定"}
                </button>
              </form>
            </div>

            {/* 3. 永豐金證券 Shioaji API 串接與下單模式切換 */}
            <h3 style={{ marginBottom: "1rem", fontSize: "1.1rem", display: "flex", alignItems: "center", gap: "0.5rem" }}>
              <Zap size={20} color="var(--accent)" /> 永豐金證券 Shioaji API 交易模式與個人串接
            </h3>

            <div style={{ background: "var(--card-bg)", border: "1px solid var(--border)", borderRadius: "0.875rem", padding: "1.5rem" }}>
              <form onSubmit={handleSaveTradingConfig}>
                {/* 模式切換 */}
                <div style={{ marginBottom: "1.5rem" }}>
                  <label style={{ display: "block", fontSize: "0.88rem", fontWeight: 600, marginBottom: "0.6rem" }}>
                    選擇自動下單模式：
                  </label>
                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "0.75rem" }}>
                    <div
                      onClick={() => setFormData(p => ({ ...p, trading_mode: 'simulation' }))}
                      style={{
                        padding: "1rem", borderRadius: "0.75rem", cursor: "pointer",
                        border: formData.trading_mode === 'simulation' ? "2px solid #22c55e" : "1px solid var(--border)",
                        background: formData.trading_mode === 'simulation' ? "rgba(34,197,94,0.08)" : "transparent",
                        transition: "all 0.15s ease",
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: "0.5rem", marginBottom: "0.3rem" }}>
                        <span style={{ fontSize: "1.1rem" }}>🟢</span>
                        <strong style={{ fontSize: "0.95rem", color: "#22c55e" }}>模擬交易模式</strong>
                      </div>
                      <p style={{ margin: 0, fontSize: "0.78rem", color: "var(--text-muted)", lineHeight: 1.5 }}>
                        使用永豐金模擬撮合環境，零資金風險。可隨時清除紀錄並觀察模型自動產生的模擬單。
                      </p>
                    </div>

                    <div
                      onClick={() => setFormData(p => ({ ...p, trading_mode: 'live' }))}
                      style={{
                        padding: "1rem", borderRadius: "0.75rem", cursor: "pointer",
                        border: formData.trading_mode === 'live' ? "2px solid #ef4444" : "1px solid var(--border)",
                        background: formData.trading_mode === 'live' ? "rgba(239,68,68,0.08)" : "transparent",
                        transition: "all 0.15s ease",
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: "0.5rem", marginBottom: "0.3rem" }}>
                        <span style={{ fontSize: "1.1rem" }}>🔴</span>
                        <strong style={{ fontSize: "0.95rem", color: "#ef4444" }}>真實下單串接</strong>
                      </div>
                      <p style={{ margin: 0, fontSize: "0.78rem", color: "var(--text-muted)", lineHeight: 1.5 }}>
                        綁定您個人的永豐金 API 金鑰，每日排程自動將策略訊號轉化為實盤委託送出！
                      </p>
                    </div>
                  </div>
                </div>

                {/* 憑證填寫區塊 */}
                <div style={{
                  padding: "1.25rem", borderRadius: "0.75rem",
                  background: "rgba(128,128,128,0.04)", border: "1px solid var(--border)",
                  marginBottom: "1.25rem"
                }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "1rem" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: "0.4rem" }}>
                      <Key size={16} />
                      <strong style={{ fontSize: "0.9rem" }}>個人 Shioaji 憑證設定</strong>
                    </div>
                    <button
                      type="button"
                      className="btn btn-outline"
                      style={{ padding: "0.2rem 0.6rem", fontSize: "0.75rem", borderRadius: "0.4rem" }}
                      onClick={() => setShowSecrets(p => !p)}
                    >
                      {showSecrets ? "隱藏敏感資訊" : "顯示金鑰內容"}
                    </button>
                  </div>

                  {/* API Key */}
                  <div style={{ marginBottom: "0.85rem" }}>
                    <label style={{ display: "block", fontSize: "0.8rem", fontWeight: 600, marginBottom: "0.3rem" }}>
                      Shioaji API Key：
                    </label>
                    <input
                      type={showSecrets ? "text" : "password"}
                      placeholder="請輸入永豐金 API Key"
                      value={formData.shioaji_api_key}
                      onChange={e => setFormData(p => ({ ...p, shioaji_api_key: e.target.value }))}
                      style={{
                        width: "100%", padding: "0.5rem 0.75rem", borderRadius: "0.5rem",
                        border: "1px solid var(--border)", background: "var(--card-bg)", color: "inherit",
                        fontSize: "0.85rem", fontFamily: "monospace"
                      }}
                    />
                  </div>

                  {/* Secret Key */}
                  <div style={{ marginBottom: "0.85rem" }}>
                    <label style={{ display: "block", fontSize: "0.8rem", fontWeight: 600, marginBottom: "0.3rem" }}>
                      Shioaji Secret Key：
                    </label>
                    <input
                      type={showSecrets ? "text" : "password"}
                      placeholder="請輸入永豐金 Secret Key"
                      value={formData.shioaji_secret_key}
                      onChange={e => setFormData(p => ({ ...p, shioaji_secret_key: e.target.value }))}
                      style={{
                        width: "100%", padding: "0.5rem 0.75rem", borderRadius: "0.5rem",
                        border: "1px solid var(--border)", background: "var(--card-bg)", color: "inherit",
                        fontSize: "0.85rem", fontFamily: "monospace"
                      }}
                    />
                  </div>

                  {/* 身分證字號 */}
                  <div style={{ marginBottom: "0.85rem" }}>
                    <label style={{ display: "block", fontSize: "0.8rem", fontWeight: 600, marginBottom: "0.3rem" }}>
                      開戶身分證字號 (Person ID)：
                    </label>
                    <input
                      type={showSecrets ? "text" : "password"}
                      placeholder="例如：A123456789 (啟動下單憑證時使用)"
                      value={formData.person_id}
                      onChange={e => setFormData(p => ({ ...p, person_id: e.target.value }))}
                      style={{
                        width: "100%", padding: "0.5rem 0.75rem", borderRadius: "0.5rem",
                        border: "1px solid var(--border)", background: "var(--card-bg)", color: "inherit",
                        fontSize: "0.85rem", fontFamily: "monospace"
                      }}
                    />
                  </div>

                  {/* CA 憑證密碼 */}
                  <div>
                    <label style={{ display: "block", fontSize: "0.8rem", fontWeight: 600, marginBottom: "0.3rem" }}>
                      CA 憑證密碼 (CA Password)：
                    </label>
                    <input
                      type={showSecrets ? "text" : "password"}
                      placeholder="永豐金 CA 憑證保護密碼"
                      value={formData.ca_password}
                      onChange={e => setFormData(p => ({ ...p, ca_password: e.target.value }))}
                      style={{
                        width: "100%", padding: "0.5rem 0.75rem", borderRadius: "0.5rem",
                        border: "1px solid var(--border)", background: "var(--card-bg)", color: "inherit",
                        fontSize: "0.85rem", fontFamily: "monospace"
                      }}
                    />
                  </div>
                </div>

                {/* 狀態訊息提示 */}
                {configMsg && (
                  <div style={{
                    padding: "0.6rem 0.9rem", borderRadius: "0.5rem", fontSize: "0.82rem",
                    background: configMsg.startsWith('✅') ? "rgba(34,197,94,0.12)" : "rgba(239,68,68,0.12)",
                    color: configMsg.startsWith('✅') ? "#22c55e" : "#ef4444",
                    marginBottom: "1rem", fontWeight: 600
                  }}>
                    {configMsg}
                  </div>
                )}

                {/* 按鈕群 */}
                <div style={{ display: "flex", gap: "0.75rem", flexWrap: "wrap", alignItems: "center" }}>
                  <button
                    type="submit"
                    className="btn btn-black"
                    disabled={savingConfig}
                    style={{ padding: "0.5rem 1.25rem", fontSize: "0.88rem", borderRadius: "0.5rem" }}
                  >
                    {savingConfig ? "儲存中..." : "💾 儲存並套用串接設定"}
                  </button>
                  <button
                    type="button"
                    className="btn btn-outline"
                    onClick={handleResetCredentials}
                    style={{ padding: "0.5rem 1rem", fontSize: "0.82rem", borderRadius: "0.5rem", color: "#ef4444", borderColor: "#ef4444" }}
                  >
                    🔄 清除個人金鑰並重置為模擬
                  </button>
                </div>
              </form>

              {/* 串接說明 */}
              <div style={{
                marginTop: "1.5rem", paddingTop: "1rem", borderTop: "1px solid var(--border)",
                fontSize: "0.78rem", color: "var(--text-muted)", lineHeight: 1.7
              }}>
                <div style={{ display: "flex", alignItems: "center", gap: "0.35rem", marginBottom: "0.35rem", fontWeight: 600, color: "var(--text)" }}>
                  <Shield size={14} color="#22c55e" /> 串接指南與安全保證：
                </div>
                <ul style={{ margin: 0, paddingLeft: "1.2rem" }}>
                  <li><strong>如何取得 API 金鑰：</strong> 請至永豐金證券官網申請 Python API 權限（<a href="https://sinotrade.github.io/" target="_blank" rel="noreferrer" style={{ color: "var(--accent)", textDecoration: "underline" }}>官方說明連結</a>）。</li>
                  <li><strong>CA 憑證認證：</strong> 下載的 <code>Sinopac.pfx</code> 憑證檔請交由系統管理員配置於後端安全執行環境（<code>server/.env</code>），前端網頁不儲存亦不傳輸 <code>.pfx</code> 憑證本體。</li>
                  <li><strong>隨時切換：</strong> 您可以隨時在此切換「模擬」或「真實下單」，若暫時想停止自動下單，切換為模擬模式即可，不會動用真實資金。</li>
                </ul>
              </div>
            </div>
          </div>
        )}

      </div>
    </div>
  );
}

// ── 輔助元件：數據小卡
function StatCard({ label, value, sub, icon, color }) {
  return (
    <div style={{ background: "var(--card-bg)", border: "1px solid var(--border)", borderRadius: "0.875rem", padding: "1.25rem" }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "0.75rem" }}>
        <span style={{ fontSize: "0.82rem", color: "var(--text-muted)", fontWeight: 500 }}>{label}</span>
        <span style={{ color, opacity: 0.9 }}>{icon}</span>
      </div>
      <div style={{ fontSize: "1.35rem", fontWeight: 800, marginBottom: "0.25rem", letterSpacing: "-0.02em" }}>{value}</div>
      {sub && <div style={{ fontSize: "0.78rem", color: "var(--text-muted)" }}>{sub}</div>}
    </div>
  );
}

// ── 輔助元件：未開通鎖定卡
function Locked() {
  return (
    <div style={{ textAlign: "center", padding: "4rem 2rem", background: "var(--card-bg)", borderRadius: "1rem", border: "1px solid var(--border)" }}>
      <Lock size={44} style={{ margin: "0 auto 1.25rem", opacity: 0.4 }} />
      <h3 style={{ marginBottom: "0.5rem", fontSize: "1.2rem" }}>需要訂閱開通才能使用</h3>
      <p style={{ color: "var(--text-muted)", maxWidth: 360, margin: "0 auto 1.5rem", fontSize: "0.9rem" }}>
        您的帳號尚未開通自動下單權限。請聯繫管理員為您開啟權限後即可查閱所有 K 線圖與投資組合。
      </p>
    </div>
  );
}

/**
 * 生成 K 線資料與進出場 Markers
 * - 優先使用後端寫入 Firestore 的真實 OHLC 日線（realOHLC）
 * - 若無真實 OHLC，fallback 為根據訊號錨點合成（並標明為模擬資料）
 */
function generateCandlesAndMarkers(symbol, symSignals = [], symOrders = [], realOHLC = null) {

  // ── 建立 Markers（來自 Firestore 真實訊號，不管 K 線來源）
  const priceAnchors = [];

  for (const s of symSignals) {
    const rawDate = s.bar_date || s.timestamp;
    if (s.price && rawDate) {
      priceAnchors.push({
        price: Number(s.price),
        time: Math.floor(new Date(rawDate).getTime() / 1000),
        type: s.type,
        comment: s.comment,
        isEntry: s.type?.includes('ENTRY') || s.type?.includes('SCALE') || s.type?.includes('TAKEOVER'),
        source: 'signal',
      });
    }
  }

  // 注意：委託錨點通常時間戳相同或相近，只用 signals 的 Markers 以免重複
  priceAnchors.sort((a, b) => a.time - b.time);

  // ── 路徑 A：有真實 OHLC（後端 Python 由 yfinance 寫入 Firestore）
  if (realOHLC && realOHLC.length >= 5) {
    // 直接用真實 K 線資料
    const chartData = realOHLC.map(c => ({
      time: c.time,
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close,
    }));

    // 把 Firestore 訊號錨點對齊到最近的真實 K 棒
    const markers = [];
    const DAY_SEC = 86400;
    for (const anchor of priceAnchors) {
      // 找最近的 K 棒（允許 ±3 天容差，訊號時間戳可能在週末或夜間）
      let nearest = null;
      let minDiff = Infinity;
      for (const c of chartData) {
        const diff = Math.abs(c.time - anchor.time);
        if (diff < minDiff && diff <= DAY_SEC * 3) {
          minDiff = diff;
          nearest = c;
        }
      }
      const markerTime = nearest ? nearest.time : anchor.time;
      if (!markers.some(m => m.time === markerTime && m.text.startsWith(anchor.type))) {
        markers.push({
          time: markerTime,
          position: anchor.isEntry ? 'belowBar' : 'aboveBar',
          color: anchor.isEntry ? '#ef4444' : '#3b82f6',
          shape: anchor.isEntry ? 'arrowUp' : 'arrowDown',
          text: `${anchor.type} @${anchor.price.toFixed(2)}`,
        });
      }
    }
    markers.sort((a, b) => a.time - b.time);
    return { chartData, markers, isRealData: true };
  }

  // ── 路徑 B：無真實 OHLC，fallback 合成（依訊號錨點插值）
  let basePrice = 100;
  if (priceAnchors.length > 0) {
    basePrice = priceAnchors[0].price;
  } else if (symbol.match(/^\d+$/)) {
    basePrice = symbol === '2330' ? 1040 : symbol === '2317' ? 215 : 150;
  } else {
    basePrice = symbol === 'NVDA' ? 185 : symbol === 'VRT' ? 220 : 65;
  }

  const DAY_SEC = 86400;
  const nowSec = Math.floor(Date.now() / 1000);
  const totalBars = 60;
  const endSec = nowSec;
  const startSec = endSec - totalBars * DAY_SEC;

  const chartData = [];
  const markers = [];
  let currPrice = basePrice * 0.96;
  const vol = Math.max(0.5, basePrice * 0.018);

  for (let i = 0; i < totalBars; i++) {
    const t = startSec + i * DAY_SEC;

    let targetPrice = currPrice;
    const anchor = priceAnchors.find(a => Math.abs(a.time - t) <= DAY_SEC * 1.5);

    if (anchor) {
      targetPrice = anchor.price;
    } else {
      const futureAnchor = priceAnchors.find(a => a.time > t);
      if (futureAnchor) {
        const remainingBars = Math.max(1, Math.floor((futureAnchor.time - t) / DAY_SEC));
        targetPrice = currPrice + (futureAnchor.price - currPrice) / remainingBars;
      }
    }

    const noise = (Math.sin(i * 0.5) * 0.4 + (Math.random() - 0.48)) * vol;
    const closeP = +(targetPrice + noise).toFixed(2);
    const openP  = +(currPrice + (Math.random() - 0.5) * vol * 0.35).toFixed(2);
    const highP  = +(Math.max(openP, closeP) + Math.random() * vol * 0.6).toFixed(2);
    const lowP   = +(Math.min(openP, closeP) - Math.random() * vol * 0.6).toFixed(2);

    chartData.push({ time: t, open: openP, high: highP, low: lowP, close: closeP });

    if (anchor && !markers.some(m => m.time === t)) {
      markers.push({
        time: t,
        position: anchor.isEntry ? 'belowBar' : 'aboveBar',
        color: anchor.isEntry ? '#ef4444' : '#3b82f6',
        shape: anchor.isEntry ? 'arrowUp' : 'arrowDown',
        text: `${anchor.type} @${anchor.price.toFixed(2)}`,
      });
    }

    currPrice = closeP;
  }

  markers.sort((a, b) => a.time - b.time);
  return { chartData, markers, isRealData: false };
}
