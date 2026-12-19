#!/usr/bin/env node
// AI-Spinach Pro 双色球每日预测引擎（无外部依赖，Node >= 18）
//
// 用法：node scripts/predict.mjs [--force]
//   --force  即使目标期号已有预测也重新生成（默认幂等：同目标期号不重复生成）
//
// 流程：多源抓取真实开奖 -> 校验新鲜度/连续性/跨源一致性 -> 回填已开奖预测
//       -> walk-forward 回测比较权重方案（平滑选优，防过拟合）
//       -> 生成下一期 2 注 -> 写入 data/archive.json（前端个人选号档案读取）
// 抓不到真实数据时直接报错退出，绝不用模拟数据冒充。
//
// 说明：双色球开奖为独立随机事件，任何统计方法都不能改变真实中奖概率。
// 本脚本只做有依据的选号与诚实的回测记录，不承诺命中。

import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ARCHIVE_PATH = join(ROOT, "data", "archive.json");
const CACHE_PATH = join(ROOT, "data", "history-ssq.json");
const FORCE = process.argv.includes("--force");
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const METHOD_VERSION = "stat-ensemble-v2";
const CROSS_CACHE_PATH = join(ROOT, "data", "history-cross.json");

// ---------------- 工具 ----------------
const pad = (n) => String(n).padStart(2, "0");
const issueNum = (e) => parseInt(String(e).replace(/\D/g, ""), 10) || 0;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

// 确定性伪随机（mulberry32）：同一期号+方法版本生成结果可复现
function seededRng(seedStr) {
  let h = 2166136261;
  for (const ch of seedStr) { h ^= ch.codePointAt(0); h = Math.imul(h, 16777619); }
  let a = h >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function fetchText(url, headers = {}, ms = 15000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    const res = await fetch(url, { headers: { "User-Agent": UA, ...headers }, signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally { clearTimeout(timer); }
}

function validRow(red, blue) {
  return (
    Array.isArray(red) && red.length === 6 && new Set(red).size === 6 &&
    red.every((n) => Number.isInteger(n) && n >= 1 && n <= 33) &&
    Array.isArray(blue) && blue.length === 1 &&
    Number.isInteger(blue[0]) && blue[0] >= 1 && blue[0] <= 16
  );
}

// ---------------- 数据源 ----------------
// 1) 中国福利彩票官网（官方，WAF 可能拦截，失败自动降级）
async function fetchCwl(limit) {
  const url = `https://www.cwl.gov.cn/cwl_admin/front/cwlkj/search/kjxx/findDrawNotice?name=ssq&issueCount=${limit}`;
  const text = await fetchText(url, { Referer: "https://www.cwl.gov.cn/ygkj/wqkjgg/ssq/" });
  const json = JSON.parse(text); // 被 WAF 拦截时是 HTML，parse 会抛错 -> 降级
  const list = json?.result;
  if (!Array.isArray(list) || !list.length) throw new Error("cwl 无数据");
  const rows = [];
  for (const it of list) {
    const red = String(it.red || "").split(",").map((s) => parseInt(s, 10));
    const blue = String(it.blue || "").split(",").map((s) => parseInt(s, 10));
    if (!validRow(red, blue)) continue;
    rows.push({ expect: String(it.code), date: String(it.date || "").slice(0, 10), red: red.sort((a, b) => a - b), blue });
  }
  if (!rows.length) throw new Error("cwl 数据格式异常");
  return { source: "cwl-official", rows };
}

// 2) huiniao JSON 接口
async function fetchHuiniao(limit) {
  const url = `https://api.huiniao.top/interface/home/lotteryHistory?type=ssq&limit=${limit}`;
  const json = JSON.parse(await fetchText(url));
  const list = json?.data?.data?.list;
  if (!Array.isArray(list) || !list.length) throw new Error("huiniao 无数据");
  const rows = [];
  for (const it of list) {
    const all = [it.one, it.two, it.three, it.four, it.five, it.six, it.seven].map((s) => parseInt(s, 10));
    const red = all.slice(0, 6).sort((a, b) => a - b);
    const blue = all.slice(6, 7);
    if (!validRow(red, blue)) continue;
    rows.push({ expect: String(it.code), date: it.day || "", red, blue });
  }
  if (!rows.length) throw new Error("huiniao 数据格式异常");
  const last = json?.data?.last || {};
  return { source: "huiniao", rows, nextExpect: last.next_code ? String(last.next_code) : "", nextDate: (last.next_open_time || "").slice(0, 10) };
}

// 3) 2xc.com 开奖表格（直连失败走翻译代理）
function parse2xc(html) {
  const rows = [];
  const trRe = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  let m;
  while ((m = trRe.exec(html)) !== null) {
    const cells = [];
    const tdRe = /<td[^>]*>([\s\S]*?)<\/td>/gi;
    let c;
    while ((c = tdRe.exec(m[1])) !== null) {
      cells.push(c[1].replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim());
    }
    if (cells.length < 3 || !/^\d{4}-\d{2}-\d{2}$/.test(cells[0])) continue;
    const nums = cells[2].split(/\s+/).map((s) => parseInt(s, 10)).filter(Number.isInteger);
    const red = nums.slice(0, 6).sort((a, b) => a - b);
    const blue = nums.slice(6, 7);
    if (!validRow(red, blue)) continue;
    rows.push({ expect: cells[1], date: cells[0], red, blue });
  }
  return rows;
}

async function fetch2xc(limit) {
  let rows = [];
  let useProxy = false;
  for (let page = 1; page <= 12 && rows.length < limit; page++) {
    const path = `/caipiao/ssq${page > 1 ? `?page=${page}` : ""}`;
    const url = useProxy
      ? `https://www-2xc-com.translate.goog${path}${path.includes("?") ? "&" : "?"}_x_tr_sl=auto&_x_tr_tl=zh-CN&_x_tr_hl=zh-CN`
      : `https://www.2xc.com${path}`;
    let pageRows;
    try {
      pageRows = parse2xc(await fetchText(url));
    } catch (e) {
      if (!useProxy) { useProxy = true; pageRows = parse2xc(await fetchText(`https://www-2xc-com.translate.goog${path}${path.includes("?") ? "&" : "?"}_x_tr_sl=auto&_x_tr_tl=zh-CN&_x_tr_hl=zh-CN`)); }
      else throw e;
    }
    if (!pageRows.length) break;
    rows = rows.concat(pageRows);
  }
  if (!rows.length) throw new Error("2xc 无数据");
  return { source: "2xc", rows };
}

// 合并多源：按期号去重，跨源冲突以多数一致为准并记录；校验新鲜度与连续性
async function fetchHistory(limit = 300) {
  const attempts = await Promise.allSettled([fetchCwl(limit), fetchHuiniao(limit), fetch2xc(limit)]);
  const ok = attempts.filter((a) => a.status === "fulfilled").map((a) => a.value);
  const failed = attempts
    .map((a, i) => (a.status === "rejected" ? `${["cwl", "huiniao", "2xc"][i]}: ${a.reason?.message || a.reason}` : null))
    .filter(Boolean);
  if (!ok.length) throw new Error(`所有真实数据源均失败（${failed.join("; ")}），拒绝用模拟数据生成预测`);

  const byExpect = new Map(); // expect -> Map(key -> {row, votes, sources})
  for (const { source, rows } of ok) {
    for (const r of rows) {
      const key = `${r.red.join(",")}|${r.blue.join(",")}`;
      if (!byExpect.has(r.expect)) byExpect.set(r.expect, new Map());
      const m = byExpect.get(r.expect);
      if (!m.has(key)) m.set(key, { row: r, votes: 0, sources: [] });
      const e = m.get(key);
      e.votes += source === "cwl-official" ? 2 : 1; // 官方源权重更高
      e.sources.push(source);
      if (!e.row.date && r.date) e.row.date = r.date;
    }
  }
  const conflicts = [];
  const merged = [];
  for (const [expect, m] of byExpect) {
    const cands = [...m.values()].sort((a, b) => b.votes - a.votes);
    if (cands.length > 1) conflicts.push({ expect, variants: cands.map((c) => ({ red: c.row.red, blue: c.row.blue, sources: c.sources })) });
    merged.push(cands[0].row);
  }
  merged.sort((a, b) => issueNum(a.expect) - issueNum(b.expect));
  const rows = merged.slice(-limit);
  if (rows.length < 150) throw new Error(`真实历史数据不足：仅 ${rows.length} 期（需要 >=150）`);

  // 连续性：同年内期号应逐期 +1（跨年允许重置）
  const gaps = [];
  for (let i = 1; i < rows.length; i++) {
    const prev = rows[i - 1].expect, cur = rows[i].expect;
    if (prev.slice(0, 4) === cur.slice(0, 4) && issueNum(cur) !== issueNum(prev) + 1) gaps.push(`${prev}->${cur}`);
  }
  const latest = rows[rows.length - 1];
  const ageDays = latest.date ? (Date.now() - new Date(latest.date + "T21:15:00+08:00").getTime()) / 86400000 : Infinity;
  if (ageDays > 7) throw new Error(`数据不新鲜：最新一期 ${latest.expect}（${latest.date}）距今 ${ageDays.toFixed(1)} 天，拒绝生成预测`);
  // 最近 120 期必须连续，否则回测不可信
  const recentGaps = gaps.filter((g) => issueNum(g.split("->")[1]) > issueNum(latest.expect) - 120);
  if (recentGaps.length) throw new Error(`最近 120 期存在期号缺口：${recentGaps.join(", ")}`);

  const nextExpect = ok.find((o) => o.nextExpect)?.nextExpect || String(issueNum(latest.expect) + 1);
  const nextDate = ok.find((o) => o.nextDate)?.nextDate || nextDrawDate(latest.date);
  return {
    rows, latest, nextExpect, nextDate,
    sources: ok.map((o) => o.source), failedSources: failed, conflicts,
  };
}

// 双色球周二/四/日 21:15（北京时间）开奖
function nextDrawDate(afterDateStr) {
  const d = new Date(afterDateStr + "T12:00:00+08:00");
  for (let i = 1; i <= 7; i++) {
    const t = new Date(d.getTime() + i * 86400000);
    const dow = new Date(t.toLocaleString("en-US", { timeZone: "Asia/Shanghai" })).getDay();
    if ([0, 2, 4].includes(dow)) return t.toISOString().slice(0, 10);
  }
  return "";
}


// ---------------- 跨彩种同号（大乐透前区 + 七乐彩基本号） ----------------
// liang 的假设：大乐透/七乐彩与双色球同号有借鉴作用。引擎将其作为一个特征，
// 权重完全由 walk-forward 回测决定（方案含正/负/零三种），无信号时自动收缩至接近零。
// 2026-12-19 实测近300期：重叠均值与随机期望几乎一致（大乐透0.843 vs 0.857，七乐彩1.263 vs 1.273）。
const CROSS_TYPES = [
  { type: "dlt", label: "大乐透前区", take: 5, pool: 35 },
  { type: "qlc", label: "七乐彩基本号", take: 7, pool: 30 },
];

async function fetchCrossOne({ type, take, pool }, limit = 300) {
  // huiniao 主源
  const json = JSON.parse(await fetchText(`https://api.huiniao.top/interface/home/lotteryHistory?type=${type}&limit=${limit}`));
  const list = json?.data?.data?.list;
  if (!Array.isArray(list) || !list.length) throw new Error(`${type} huiniao 无数据`);
  const rows = [];
  for (const it of list) {
    const nums = [it.one, it.two, it.three, it.four, it.five, it.six, it.seven]
      .map((x) => parseInt(x, 10)).filter(Number.isInteger).slice(0, take);
    if (nums.length !== take || new Set(nums).size !== take) continue;
    if (!nums.every((n) => n >= 1 && n <= pool)) continue;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(it.day || "")) continue;
    rows.push({ expect: String(it.code), date: it.day, nums: nums.sort((a, b) => a - b) });
  }
  if (rows.length < 100) throw new Error(`${type} 数据不足 ${rows.length}`);
  rows.sort((a, b) => a.date.localeCompare(b.date));
  return rows;
}

// 抓取跨彩种历史；失败时用本地缓存，再失败则返回空（特征置零，不阻断双色球预测）
async function fetchCrossHistory() {
  const out = {};
  let cached = null;
  if (existsSync(CROSS_CACHE_PATH)) { try { cached = JSON.parse(readFileSync(CROSS_CACHE_PATH, "utf8")); } catch {} }
  for (const cfg of CROSS_TYPES) {
    try {
      out[cfg.type] = { ...cfg, rows: await fetchCrossOne(cfg), source: "huiniao" };
    } catch (e) {
      if (cached?.[cfg.type]?.rows?.length >= 100) {
        out[cfg.type] = { ...cfg, rows: cached[cfg.type].rows, source: "cache" };
        console.warn(`跨彩种 ${cfg.label} 抓取失败（${e.message}），使用本地缓存 ${cached[cfg.type].rows.length} 期`);
      } else {
        out[cfg.type] = { ...cfg, rows: [], source: "unavailable" };
        console.warn(`跨彩种 ${cfg.label} 不可用（${e.message}），本次同号特征置零`);
      }
    }
  }
  const toCache = { updatedAt: new Date().toISOString() };
  for (const cfg of CROSS_TYPES) toCache[cfg.type] = { rows: out[cfg.type].rows };
  writeFileSync(CROSS_CACHE_PATH, JSON.stringify(toCache, null, 2));
  return out;
}

// 同号特征：目标日期之前的大乐透/七乐彩开奖中，各号码的衰减出现次数相对随机期望的 z 分数
// 只用 date < beforeDate 的开奖，杜绝未来信息泄漏（回测与实盘同口径）
function crossFeatures(cross, beforeDate) {
  const feats = new Array(34).fill(0);
  if (!cross || !beforeDate) return feats;
  const target = new Date(beforeDate + "T12:00:00+08:00").getTime();
  const obs = new Float64Array(34), exp = new Float64Array(34), varr = new Float64Array(34);
  for (const cfg of CROSS_TYPES) {
    const rows = cross[cfg.type]?.rows || [];
    for (const r of rows) {
      if (r.date >= beforeDate) continue;
      const daysAgo = (target - new Date(r.date + "T12:00:00+08:00").getTime()) / 86400000;
      if (daysAgo > 60) continue;
      const w = Math.exp(-daysAgo / 10); // 10 天半衰量级：最近一两期权重最高
      for (let n = 1; n <= 33; n++) {
        const p = n <= cfg.pool ? cfg.take / cfg.pool : 0;
        exp[n] += w * p;
        varr[n] += w * w * p * (1 - p);
        if (r.nums.includes(n)) obs[n] += w;
      }
    }
  }
  for (let n = 1; n <= 33; n++) {
    const sd = Math.sqrt(varr[n]) || 1;
    feats[n] = clamp((obs[n] - exp[n]) / sd, -2, 2);
  }
  return feats;
}

// 最近一期大乐透/七乐彩号码（用于依据文案标注同号参考）
function latestCrossNums(cross, beforeDate) {
  const out = {};
  for (const cfg of CROSS_TYPES) {
    const rows = (cross?.[cfg.type]?.rows || []).filter((r) => r.date < beforeDate);
    const last = rows[rows.length - 1];
    out[cfg.type] = last ? { date: last.date, nums: last.nums } : null;
  }
  return out;
}

// 跨彩种重叠实测统计（写入档案，长期监控该假设）
function crossOverlapStats(cross, ssqRows) {
  const stats = {};
  for (const cfg of CROSS_TYPES) {
    const rows = cross?.[cfg.type]?.rows || [];
    if (!rows.length) { stats[cfg.type] = null; continue; }
    let sum = 0, n = 0;
    for (const r of ssqRows) {
      const prev = rows.filter((x) => x.date < r.date).pop();
      if (!prev) continue;
      sum += prev.nums.filter((x) => r.red.includes(x)).length;
      n++;
    }
    const expected = Math.min(33, cfg.pool) * (6 / 33) * (cfg.take / cfg.pool);
    stats[cfg.type] = { label: cfg.label, periods: n, overlapMean: n ? +(sum / n).toFixed(3) : null, randomExpected: +expected.toFixed(3) };
  }
  return stats;
}

// ---------------- 特征与打分 ----------------
// 权重方案：freq=多窗口频率, omission=遗漏, heat=近期热度(指数衰减), cooccur=共现, cross=跨彩种同号(大乐透/七乐彩)
const SCHEMES = [
  { name: "balanced",    w: { freq: 1.0, omission: 0.6, heat: 0.8, cooccur: 0.5, cross: 0.0 } },
  { name: "hot-trend",   w: { freq: 0.8, omission: -0.4, heat: 1.6, cooccur: 0.5, cross: 0.0 } },
  { name: "cold-rebound",w: { freq: -0.6, omission: 1.6, heat: -0.6, cooccur: 0.3, cross: 0.0 } },
  { name: "freq-only",   w: { freq: 1.6, omission: 0.0, heat: 0.4, cooccur: 0.0, cross: 0.0 } },
  { name: "omission-only",w:{ freq: 0.0, omission: 1.8, heat: 0.0, cooccur: 0.2, cross: 0.0 } },
  { name: "mild",        w: { freq: 0.4, omission: 0.3, heat: 0.3, cooccur: 0.2, cross: 0.0 } },
  // 跨彩种同号：正权重=跟同号，负权重=避同号，零=不用；由回测决定方向与大小
  { name: "cross-follow", w: { freq: 1.0, omission: 0.6, heat: 0.8, cooccur: 0.5, cross: 0.8 } },
  { name: "cross-avoid",  w: { freq: 1.0, omission: 0.6, heat: 0.8, cooccur: 0.5, cross: -0.8 } },
  { name: "cross-only",   w: { freq: 0.0, omission: 0.0, heat: 0.0, cooccur: 0.0, cross: 1.6 } },
];
const DEFAULT_W = SCHEMES[0].w;

// 对 1..max 的每个号码算特征（history 按期号升序，只用传入的历史）
function numberFeatures(history, pick, max, perDraw) {
  const n = history.length;
  const windows = [20, 50, 100];
  const feats = [];
  for (let num = 1; num <= max; num++) {
    let lastSeen = -1, heat = 0;
    const counts = windows.map(() => 0);
    let total = 0;
    for (let i = 0; i < n; i++) {
      if (pick(history[i]).includes(num)) {
        lastSeen = i; total++;
        heat += Math.exp(-(n - 1 - i) / 12);
        windows.forEach((w, wi) => { if (i >= n - w) counts[wi]++; });
      }
    }
    const p = perDraw / max;
    // 频率 z 分数（多窗口加权，短窗口权重略高）
    let freqZ = 0;
    windows.forEach((w, wi) => {
      const ww = Math.min(w, n);
      const exp = ww * p, sd = Math.sqrt(ww * p * (1 - p)) || 1;
      freqZ += [0.45, 0.35, 0.2][wi] * ((counts[wi] - exp) / sd);
    });
    const omission = lastSeen === -1 ? n : n - 1 - lastSeen;
    const expOmission = 1 / p;
    feats.push({
      num, total, omission,
      freq: clamp(freqZ, -2.5, 2.5),
      // 遗漏偏离：log 尺度，避免极端遗漏主导
      omissionScore: clamp(Math.log1p(omission) - Math.log1p(expOmission), -1.5, 1.5),
      heat: clamp((heat - 12 * p) / 2, -2, 2),
      recent20: counts[0], recent50: counts[1],
    });
  }
  return feats;
}

// 红球共现：近 100 期两两同出次数相对期望的偏离
function cooccurMatrix(history) {
  const slice = history.slice(-100);
  const m = Array.from({ length: 34 }, () => new Float64Array(34));
  for (const d of slice) for (const a of d.red) for (const b of d.red) if (a !== b) m[a][b]++;
  const exp = slice.length * (6 / 33) * (5 / 32);
  const sd = Math.sqrt(slice.length * 0.0284 * 0.9716) || 1;
  for (let a = 1; a <= 33; a++) for (let b = 1; b <= 33; b++) m[a][b] = clamp((m[a][b] - exp) / sd, -2, 2);
  return m;
}

function scoreNumbers(feats, w) {
  return feats.map((f) => ({
    ...f,
    score: w.freq * f.freq + w.omission * f.omissionScore + w.heat * f.heat + (w.cross || 0) * (f.cross || 0),
  }));
}

// 组合分布约束与惩罚（区间/奇偶/大小/和值/跨度/连号）
function comboPenalty(red) {
  const zones = [0, 0, 0];
  red.forEach((n) => zones[n <= 11 ? 0 : n <= 22 ? 1 : 2]++);
  const odd = red.filter((n) => n % 2).length;
  const small = red.filter((n) => n <= 16).length;
  const sum = red.reduce((a, b) => a + b, 0);
  const span = red[5] - red[0];
  let consec = 0;
  for (let i = 1; i < 6; i++) if (red[i] === red[i - 1] + 1) consec++;
  let pen = 0;
  zones.forEach((z) => { if (z === 0 || z >= 4) pen += 1.2; });
  pen += Math.abs(odd - 3) * 0.9 + Math.abs(small - 3) * 0.9;
  if (odd === 0 || odd === 6 || small === 0 || small === 6) pen += 2;
  pen += Math.max(0, Math.abs(sum - 102) - 28) * 0.02;
  if (span < 16) pen += 0.8;
  if (consec >= 3) pen += 0.8;
  return pen;
}

function comboScore(red, scoreByNum, co, w) {
  let s = red.reduce((a, n) => a + scoreByNum[n], 0);
  let coSum = 0, pairs = 0;
  for (let i = 0; i < 6; i++) for (let j = i + 1; j < 6; j++) { coSum += co[red[i]][red[j]]; pairs++; }
  s += w.cooccur * (coSum / pairs) * 2;
  return s - comboPenalty(red);
}

// 加权无放回抽样生成候选组合，取最优；第二注要求与第一注重叠 <=3
function generateBets(history, w, seedStr, candidates = 20000, crossFeat = null, crossLatest = null) {
  const rng = seededRng(seedStr);
  const redRaw = numberFeatures(history, (d) => d.red, 33, 6);
  if (crossFeat) redRaw.forEach((f) => (f.cross = crossFeat[f.num] || 0));
  const redFeats = scoreNumbers(redRaw, w);
  const blueFeats = scoreNumbers(numberFeatures(history, (d) => d.blue, 16, 1), w);
  const scoreByNum = [];
  redFeats.forEach((f) => (scoreByNum[f.num] = f.score));
  const co = cooccurMatrix(history);

  const weights = redFeats.map((f) => Math.exp(clamp(f.score, -3, 3) * 0.55));
  const drawCombo = () => {
    const pool = redFeats.map((f, i) => ({ num: f.num, w: weights[i] }));
    const picked = [];
    while (picked.length < 6) {
      const total = pool.reduce((a, p) => a + p.w, 0);
      let r = rng() * total, idx = 0;
      while (idx < pool.length - 1 && (r -= pool[idx].w) > 0) idx++;
      picked.push(pool.splice(idx, 1)[0].num);
    }
    return picked.sort((a, b) => a - b);
  };

  const seen = new Set();
  const scored = [];
  for (let i = 0; i < candidates; i++) {
    const red = drawCombo();
    const key = red.join(",");
    if (seen.has(key)) continue;
    seen.add(key);
    scored.push({ red, score: comboScore(red, scoreByNum, co, w) });
  }
  scored.sort((a, b) => b.score - a.score);
  const first = scored[0];
  const second = scored.find((c) => c.red.filter((n) => first.red.includes(n)).length <= 3) || scored[1];

  const bluesRanked = [...blueFeats].sort((a, b) => b.score - a.score);
  const blue1 = bluesRanked[0].num;
  // 第二注蓝球取排名靠前但与第一注不同者（带一点种子扰动避免长期锁死同一蓝号）
  const bluePool = bluesRanked.slice(0, 5).filter((f) => f.num !== blue1);
  const blue2 = bluePool[Math.floor(rng() * Math.min(3, bluePool.length))].num;

  const basis = (red, blue) => {
    const hot = red.filter((n) => redFeats[n - 1].recent20 >= 6);
    const cold = red.filter((n) => redFeats[n - 1].omission >= 14);
    const parts = [];
    if (hot.length) parts.push(`热号 ${hot.map(pad).join("/")}`);
    if (cold.length) parts.push(`遗漏回补 ${cold.map(pad).join("/")}`);
    const zones = [0, 0, 0];
    red.forEach((n) => zones[n <= 11 ? 0 : n <= 22 ? 1 : 2]++);
    parts.push(`区间 ${zones.join("-")}，和值 ${red.reduce((a, b) => a + b, 0)}，奇偶 ${red.filter((n) => n % 2).length}:${6 - red.filter((n) => n % 2).length}`);
    if (crossLatest) {
      const tags = [];
      for (const cfg of CROSS_TYPES) {
        const last = crossLatest[cfg.type];
        if (!last) continue;
        const same = red.filter((n) => last.nums.includes(n));
        if (same.length) tags.push(`${cfg.label}同号 ${same.map(pad).join("/")}`);
      }
      if (tags.length) parts.push(tags.join("，"));
    }
    const bf = blueFeats[blue - 1];
    parts.push(`蓝 ${pad(blue)}（近50期出现 ${bf.recent50} 次，当前遗漏 ${bf.omission} 期）`);
    return parts.join("；");
  };

  return {
    bets: [
      { red: first.red, blue: [blue1], basis: basis(first.red, blue1) },
      { red: second.red, blue: [blue2], basis: basis(second.red, blue2) },
    ],
    redTop: [...redFeats].sort((a, b) => b.score - a.score).slice(0, 10).map((f) => ({ num: f.num, score: +f.score.toFixed(2), recent20: f.recent20, omission: f.omission, cross: +(f.cross || 0).toFixed(2) })),
    blueTop: bluesRanked.slice(0, 6).map((f) => ({ num: f.num, score: +f.score.toFixed(2), recent50: f.recent50, omission: f.omission })),
  };
}

// ---------------- Walk-forward 回测 ----------------
// 逐期只用该期之前的数据生成 2 注，与实际开奖比对；同时给出随机基线（解析期望+模拟）
const RANDOM_EXPECT = {
  redHitsPerBet: (6 * 6) / 33,          // 1.0909
  blueHitRatePerBet: 1 / 16,             // 6.25%
  ge4RedPerBet: (15 * 351 + 6 * 27 + 1) / 1107568, // ≈0.49%
  anyBlueTwoBets: 2 / 16,                // 两注蓝号不同时 12.5%
};

function evaluateBets(bets, actual) {
  return bets.map((b) => ({
    red: b.red.filter((n) => actual.red.includes(n)).length,
    blue: b.blue.filter((n) => actual.blue.includes(n)).length,
  }));
}

function backtest(history, periods = 100, cross = null) {
  const start = Math.max(60, history.length - periods);
  const results = SCHEMES.map((s) => ({
    name: s.name, weights: s.w, periods: 0, bets: 0,
    redHits: 0, blueHits: 0, ge4: 0, anyBlue: 0, bestRedSum: 0,
  }));
  // 随机基线模拟：同期每期模拟 200 组随机 2 注取平均
  const rng = seededRng("random-baseline-" + history[history.length - 1].expect);
  const rand = { periods: 0, redHitsPerBet: 0, blueHitRate: 0, ge4Rate: 0, anyBlueRate: 0 };

  for (let i = start; i < history.length; i++) {
    const hist = history.slice(0, i);
    const actual = history[i];
    const crossFeat = cross ? crossFeatures(cross, actual.date) : null;
    SCHEMES.forEach((s, si) => {
      const { bets } = generateBets(hist, s.w, `bt-${s.name}-${actual.expect}`, 2500, crossFeat);
      const hits = evaluateBets(bets, actual);
      const r = results[si];
      r.periods++; r.bets += 2;
      r.redHits += hits[0].red + hits[1].red;
      r.blueHits += hits[0].blue + hits[1].blue;
      r.ge4 += hits.filter((h) => h.red >= 4).length;
      r.anyBlue += hits.some((h) => h.blue > 0) ? 1 : 0;
      r.bestRedSum += Math.max(hits[0].red, hits[1].red);
    });
    let simRed = 0, simBlue = 0, simGe4 = 0, simAnyBlue = 0;
    const SIMS = 200;
    for (let k = 0; k < SIMS; k++) {
      const blues = new Set();
      let anyBlue = false;
      for (let b = 0; b < 2; b++) {
        const s = new Set();
        while (s.size < 6) s.add(1 + Math.floor(rng() * 33));
        const rh = [...s].filter((n) => actual.red.includes(n)).length;
        simRed += rh; if (rh >= 4) simGe4++;
        let blue; do { blue = 1 + Math.floor(rng() * 16); } while (blues.has(blue));
        blues.add(blue);
        if (actual.blue.includes(blue)) { simBlue++; anyBlue = true; }
      }
      if (anyBlue) simAnyBlue++;
    }
    rand.periods++;
    rand.redHitsPerBet += simRed / (SIMS * 2);
    rand.blueHitRate += simBlue / (SIMS * 2);
    rand.ge4Rate += simGe4 / (SIMS * 2);
    rand.anyBlueRate += simAnyBlue / SIMS;
  }
  for (const k of ["redHitsPerBet", "blueHitRate", "ge4Rate", "anyBlueRate"]) rand[k] /= rand.periods;

  const schemes = results.map((r) => ({
    name: r.name, weights: r.weights, periods: r.periods,
    redHitsPerBet: +(r.redHits / r.bets).toFixed(3),
    blueHitRate: +(r.blueHits / r.bets).toFixed(3),
    ge4Count: r.ge4, anyBlueRate: +(r.anyBlue / r.periods).toFixed(3),
    avgBestRed: +(r.bestRedSum / r.periods).toFixed(3),
  }));

  // 平滑选优：以综合分 softmax 加权平均各方案权重，再与默认权重 50/50 收缩，
  // 避免"只挑回测最高"导致的过拟合。综合分以红球命中为主、蓝球为辅，均相对随机期望标准化。
  const metric = schemes.map((s) =>
    (s.redHitsPerBet - RANDOM_EXPECT.redHitsPerBet) / 0.1 +
    (s.blueHitRate - RANDOM_EXPECT.blueHitRatePerBet) / 0.03 * 0.5
  );
  const maxM = Math.max(...metric);
  const soft = metric.map((m) => Math.exp((m - maxM) / 2)); // 温度 2，分布更平
  const softSum = soft.reduce((a, b) => a + b, 0);
  const blended = { freq: 0, omission: 0, heat: 0, cooccur: 0, cross: 0 };
  SCHEMES.forEach((s, i) => {
    for (const k of Object.keys(blended)) blended[k] += (soft[i] / softSum) * s.w[k];
  });
  const chosen = {};
  for (const k of Object.keys(blended)) chosen[k] = +(0.5 * DEFAULT_W[k] + 0.5 * blended[k]).toFixed(3);

  return {
    periods: schemes[0]?.periods || 0,
    fromExpect: history[start]?.expect, toExpect: history[history.length - 1]?.expect,
    schemes,
    randomBaseline: {
      simulated: { redHitsPerBet: +rand.redHitsPerBet.toFixed(3), blueHitRate: +rand.blueHitRate.toFixed(3), ge4Rate: +rand.ge4Rate.toFixed(4), anyBlueRate: +rand.anyBlueRate.toFixed(3) },
      analytic: { redHitsPerBet: +RANDOM_EXPECT.redHitsPerBet.toFixed(3), blueHitRate: +RANDOM_EXPECT.blueHitRatePerBet.toFixed(3), ge4Rate: +RANDOM_EXPECT.ge4RedPerBet.toFixed(4), anyBlueRate: +RANDOM_EXPECT.anyBlueTwoBets.toFixed(3) },
    },
    chosenWeights: chosen,
    note: "回测为 walk-forward（逐期仅用此前数据）；权重经 softmax 平滑并向默认权重收缩 50% 以抑制过拟合。回测优于随机不代表未来有效，开奖为独立随机事件。",
  };
}

// ---------------- 档案读写与统计 ----------------
function loadArchive() {
  if (existsSync(ARCHIVE_PATH)) {
    try { return JSON.parse(readFileSync(ARCHIVE_PATH, "utf8")); } catch { /* 损坏则重建 */ }
  }
  return { version: 1, lottery: "ssq", predictions: [] };
}

function computeStats(predictions) {
  const drawn = predictions.filter((p) => p.status === "drawn");
  const bets = drawn.flatMap((p) => p.hits || []);
  const n = bets.length;
  return {
    drawnPeriods: drawn.length,
    totalBets: n,
    avgRedHitsPerBet: n ? +(bets.reduce((a, h) => a + h.red, 0) / n).toFixed(3) : null,
    ge4RedCount: bets.filter((h) => h.red >= 4).length,
    blueHitRate: n ? +(bets.reduce((a, h) => a + h.blue, 0) / n).toFixed(3) : null,
    anyBluePeriods: drawn.filter((p) => (p.hits || []).some((h) => h.blue > 0)).length,
    randomExpect: {
      redHitsPerBet: +RANDOM_EXPECT.redHitsPerBet.toFixed(3),
      blueHitRate: +RANDOM_EXPECT.blueHitRatePerBet.toFixed(3),
      ge4RedPerBet: +RANDOM_EXPECT.ge4RedPerBet.toFixed(4),
      anyBlueTwoBets: +RANDOM_EXPECT.anyBlueTwoBets.toFixed(3),
    },
  };
}

// ---------------- 主流程 ----------------
async function main() {
  const { rows, latest, nextExpect, nextDate, sources, failedSources, conflicts } = await fetchHistory(300);
  console.log(`数据源: ${sources.join(", ")}${failedSources.length ? `（失败: ${failedSources.join("; ")}）` : ""}`);
  if (conflicts.length) console.warn(`跨源冲突 ${conflicts.length} 期，已按多数/官方优先裁决: ${conflicts.map((c) => c.expect).join(",")}`);
  console.log(`历史 ${rows.length} 期，最新 ${latest.expect}（${latest.date}）红 ${latest.red.map(pad).join(" ")} 蓝 ${pad(latest.blue[0])}，下一期 ${nextExpect}（预计 ${nextDate} 开奖）`);

  mkdirSync(dirname(ARCHIVE_PATH), { recursive: true });
  writeFileSync(CACHE_PATH, JSON.stringify({ updatedAt: new Date().toISOString(), sources, count: rows.length, data: rows }, null, 2));

  const archive = loadArchive();
  const byExpect = new Map(rows.map((r) => [r.expect, r]));

  // 1) 回填已开奖的待预测
  let backfilled = 0;
  for (const p of archive.predictions) {
    if (p.status === "pending" && byExpect.has(p.targetExpect)) {
      const actual = byExpect.get(p.targetExpect);
      p.status = "drawn";
      p.actual = { date: actual.date, red: actual.red, blue: actual.blue };
      p.hits = evaluateBets(p.bets, actual);
      backfilled++;
      console.log(`回填 ${p.targetExpect}：实际 红 ${actual.red.map(pad).join(" ")} 蓝 ${pad(actual.blue[0])}，命中 ${p.hits.map((h) => `${h.red}红${h.blue}蓝`).join(" / ")}`);
    }
  }

  // 1.5) 跨彩种同号数据（大乐透前区 + 七乐彩基本号）
  const cross = await fetchCrossHistory();
  const crossStats = crossOverlapStats(cross, rows);
  for (const cfg of CROSS_TYPES) {
    const st = crossStats[cfg.type];
    if (st) console.log(`跨彩种 ${st.label}: ${cross[cfg.type].rows.length} 期（${cross[cfg.type].source}），与双色球重叠均值 ${st.overlapMean}（随机期望 ${st.randomExpected}，${st.periods} 期）`);
  }

  // 2) 回测并平滑选权重（每次运行都做，权重随新数据微调）
  const bt = backtest(rows, 100, cross);
  console.log(`回测 ${bt.periods} 期（${bt.fromExpect}-${bt.toExpect}）：`);
  for (const s of bt.schemes) console.log(`  ${s.name}: 红命中/注 ${s.redHitsPerBet}，蓝命中率 ${s.blueHitRate}，≥4红 ${s.ge4Count} 次，任一蓝中 ${(s.anyBlueRate * 100).toFixed(0)}%`);
  console.log(`  随机基线(模拟): 红命中/注 ${bt.randomBaseline.simulated.redHitsPerBet}，蓝命中率 ${bt.randomBaseline.simulated.blueHitRate}，≥4红率 ${bt.randomBaseline.simulated.ge4Rate}`);
  console.log(`  选用权重(平滑): ${JSON.stringify(bt.chosenWeights)}`);

  // 3) 生成下一期预测（幂等）
  const existing = archive.predictions.find((p) => p.targetExpect === nextExpect && p.status === "pending");
  let prediction = existing;
  if (existing && !FORCE) {
    console.log(`目标期 ${nextExpect} 已有预测（${existing.generatedAt} 生成），幂等跳过。--force 可重新生成。`);
  } else {
    const { bets, redTop, blueTop } = generateBets(rows, bt.chosenWeights, `${METHOD_VERSION}-${nextExpect}`, 30000, crossFeatures(cross, nextDate), latestCrossNums(cross, nextDate));
    prediction = {
      targetExpect: nextExpect,
      targetDate: nextDate,
      generatedAt: new Date().toISOString(),
      basedOnExpect: latest.expect,
      method: METHOD_VERSION,
      weights: bt.chosenWeights,
      bets,
      redTop, blueTop,
      status: "pending",
      actual: null, hits: null,
      note: existing ? "数据更新后重新生成（--force）" : "",
    };
    archive.predictions = archive.predictions.filter((p) => !(p.targetExpect === nextExpect && p.status === "pending"));
    archive.predictions.push(prediction);
    console.log(`生成 ${nextExpect} 期预测：`);
    bets.forEach((b, i) => console.log(`  注${i + 1}: 红 ${b.red.map(pad).join(" ")} 蓝 ${pad(b.blue[0])}（${b.basis}）`));
  }

  archive.version = 1;
  archive.lottery = "ssq";
  archive.updatedAt = new Date().toISOString();
  archive.latestDraw = { expect: latest.expect, date: latest.date, red: latest.red, blue: latest.blue };
  archive.nextExpect = nextExpect;
  archive.nextDate = nextDate;
  archive.sources = sources;
  archive.method = {
    version: METHOD_VERSION,
    description: "多窗口频率(z分数)+遗漏+近期热度(指数衰减)+跨彩种同号(大乐透前区/七乐彩基本号衰减出现)给红/蓝球打分，共现与区间/奇偶/大小/和值分布约束筛选组合；权重由最近100期 walk-forward 回测平滑选优，跨彩种权重含正/负/零方案由回测决定。开奖为独立随机事件，本预测不承诺命中。",
    weights: bt.chosenWeights,
  };
  archive.backtest = bt;
  archive.crossLottery = {
    note: "跨彩种同号假设监控：重叠均值 vs 随机期望；同号特征权重由回测决定，无信号时收缩至接近零。",
    stats: crossStats,
    latest: latestCrossNums(cross, nextDate),
    sources: Object.fromEntries(CROSS_TYPES.map((c) => [c.type, cross[c.type].source])),
  };
  archive.predictions.sort((a, b) => issueNum(b.targetExpect) - issueNum(a.targetExpect));
  archive.stats = computeStats(archive.predictions);
  writeFileSync(ARCHIVE_PATH, JSON.stringify(archive, null, 2));
  console.log(`档案已写入 data/archive.json（回填 ${backfilled} 期，累计已开奖预测 ${archive.stats.drawnPeriods} 期）`);
}

main().catch((e) => { console.error("错误:", e.message); process.exit(1); });
