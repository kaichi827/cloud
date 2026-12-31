/* 指定したフライトレベルの風。
 *
 * 雲頂の FL と同じ箱の中に、その気圧面の「本当の高さ」で風の層を置く。
 * 積乱雲の頂とジェットの芯が、どちらが上でどれだけ離れているかを
 * そのまま目で見られるようにするのが狙い。
 *
 * 出どころは Open-Meteo の GFS 気圧面。21x18=378 地点（約1.3°間隔）で
 * 1 層あたり 220KB。ジェットは幅数百 km の広い構造なので、この粗さで芯は捉えられる。
 * 細かい地形性の風を見るものではない。
 */

/* 選べる面。括弧の FL は標準大気でのおおよその高さで、
   実際の高さは毎回 geopotential_height をもらって使う。 */
export const LEVELS = [
  { hPa: 500, fl: 180 },
  { hPa: 400, fl: 240 },
  { hPa: 300, fl: 300 },
  { hPa: 250, fl: 340 },
  { hPa: 200, fl: 390 },
];

/* Open-Meteo の負荷は「地点数 x 変数の数」で効く。21x18x3 だと 1 回で
   1 日ぶんの枠のかなりを食い、すぐ HTTP 429 に当たった。
   ジェットは幅数百 km の広い構造なので、2.2 度でも芯の位置と強さは捉えられる。 */
const NX = 13, NY = 11;
const KMH_KT = 0.539957;

/* 1 つの層につき 1 回だけ取って、全時刻ぶんを持っておく。
 * 枠ごとに取り直すと、タイムラインを再生しただけで数秒のうちに 12 回叩いて
 * Open-Meteo の回数制限に当たる。GFS はもともと 1 時間刻みなので、
 * 10 分刻みで取り直しても中身は変わらない。 */
export async function fetchWind(hPa, box) {
  const lons = [], lats = [];
  for (let j = 0; j < NY; j++) for (let i = 0; i < NX; i++) {
    lons.push((box.lon0 + (box.lon1 - box.lon0) * i / (NX - 1)).toFixed(2));
    lats.push((box.lat0 + (box.lat1 - box.lat0) * j / (NY - 1)).toFixed(2));
  }
  const v = [`wind_speed_${hPa}hPa`, `wind_direction_${hPa}hPa`,
             `geopotential_height_${hPa}hPa`];
  const u = "https://api.open-meteo.com/v1/forecast"
    + `?latitude=${lats.join(",")}&longitude=${lons.join(",")}`
    + `&hourly=${v.join(",")}&models=gfs_global&timeformat=unixtime`
    + "&past_hours=6&forecast_hours=3&timezone=UTC";
  const ck = `wx3d.wind.${hPa}.${NX}x${NY}.${Math.floor(Date.now() / 36e5)}`;
  const hit = cacheGet(ck);
  if (hit) return revive(hit, box);
  const r = await fetch(u, { signal: AbortSignal.timeout(30000) });
  if (!r.ok) {
    let why = `HTTP ${r.status}`;
    try { const e = await r.json(); if (e.reason) why += `: ${e.reason}`; } catch (_) {}
    throw new Error(why);
  }
  const js = await r.json();
  const ts = js[0].hourly.time, n = NX * NY;

  const hours = ts.map((t, h) => {
    const U = new Float32Array(n), V = new Float32Array(n), S = new Float32Array(n);
    let zs = 0, smax = 0, ok = 0;
    for (let k = 0; k < n; k++) {
      const H = js[k].hourly;
      const sp = H[`wind_speed_${hPa}hPa`][h];       // km/h
      const di = H[`wind_direction_${hPa}hPa`][h];   // 風が吹いてくる方位[度]
      if (sp == null || di == null) continue;
      const rad = di * Math.PI / 180;
      /* 気象の風向は「吹いてくる方角」。進む向きは逆。 */
      U[k] = -sp * Math.sin(rad);                    // 東向き km/h
      V[k] = -sp * Math.cos(rad);                    // 北向き km/h
      S[k] = sp;
      const z = H[`geopotential_height_${hPa}hPa`][h];
      if (z != null) { zs += z; ok++; }
      if (sp > smax) smax = sp;
    }
    const zm = ok ? zs / ok : 0;
    return { U, V, S, nx: NX, ny: NY, box, hPa,
             zMean: zm, flMean: zm / 0.3048 / 100,
             maxKt: smax * KMH_KT, time: new Date(t * 1000) };
  });
  cachePut(ck, { hPa, hours: hours.map(h => ({
    U: Array.from(h.U), V: Array.from(h.V), S: Array.from(h.S),
    zMean: h.zMean, maxKt: h.maxKt, t: +h.time })) });
  return { hPa, hours };
}

/* GFS は 1 時間刻みなので、1 時間取っておけば中身は変わらない。
   同じ層を何度も取りに行って回数制限に当たるのを防ぐ。 */
function cacheGet(k) {
  try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : null; }
  catch (_) { return null; }
}
function cachePut(k, v) {
  try {
    for (const o of Object.keys(localStorage))
      if (o.startsWith("wx3d.wind.") && o !== k) localStorage.removeItem(o);
    localStorage.setItem(k, JSON.stringify(v));
  } catch (_) { /* 容量切れや無効化は黙って諦める */ }
}
function revive(c, box) {
  return { hPa: c.hPa, hours: c.hours.map(h => ({
    U: Float32Array.from(h.U), V: Float32Array.from(h.V), S: Float32Array.from(h.S),
    nx: NX, ny: NY, box, hPa: c.hPa, zMean: h.zMean,
    flMean: h.zMean / 0.3048 / 100, maxKt: h.maxKt, time: new Date(h.t) })) };
}

/** その時刻にいちばん近い 1 時間を選ぶ。 */
export function pickHour(W, when) {
  const want = when.getTime();
  let h = 0;
  for (let k = 1; k < W.hours.length; k++)
    if (Math.abs(W.hours[k].time - want) < Math.abs(W.hours[h].time - want)) h = k;
  return h;
}

/** 格子から双線形で引く。箱の外なら null。 */
export function sampleWind(W, lon, lat) {
  const fx = (lon - W.box.lon0) / (W.box.lon1 - W.box.lon0) * (W.nx - 1);
  const fy = (lat - W.box.lat0) / (W.box.lat1 - W.box.lat0) * (W.ny - 1);
  if (fx < 0 || fy < 0 || fx > W.nx - 1 || fy > W.ny - 1) return null;
  const i0 = Math.min(W.nx - 2, Math.floor(fx)), j0 = Math.min(W.ny - 2, Math.floor(fy));
  const u = fx - i0, v = fy - j0;
  const a = j0 * W.nx + i0, b = a + 1, c = a + W.nx, d = c + 1;
  const wa = (1 - u) * (1 - v), wb = u * (1 - v), wc = (1 - u) * v, wd = u * v;
  return {
    u: W.U[a]*wa + W.U[b]*wb + W.U[c]*wc + W.U[d]*wd,
    v: W.V[a]*wa + W.V[b]*wb + W.V[c]*wc + W.V[d]*wd,
    kt: (W.S[a]*wa + W.S[b]*wb + W.S[c]*wc + W.S[d]*wd) * KMH_KT,
  };
}

/* 風速の色。ジェットの芯がひと目で分かるよう、80kt を境に色味を変えてある。
   航空の感覚（60kt 超で向かい風がきつい、100kt 超はジェット）に寄せた区切り。 */
export const BANDS = [
  { kt:   0, col: [0.35, 0.55, 0.80], label: "〜40" },
  { kt:  40, col: [0.40, 0.85, 0.80], label: "40" },
  { kt:  60, col: [0.55, 0.95, 0.45], label: "60" },
  { kt:  80, col: [1.00, 0.90, 0.35], label: "80" },
  { kt: 100, col: [1.00, 0.60, 0.25], label: "100" },
  { kt: 130, col: [1.00, 0.35, 0.45], label: "130+" },
];
export function bandOf(kt) {
  let b = 0;
  for (let i = BANDS.length - 1; i >= 0; i--) if (kt >= BANDS[i].kt) { b = i; break; }
  return b;
}

/** 流線を引く。種を撒いて、風に沿って前後へ積分する。
 *  粒を動かして見せる方式は、1 フレームの移動が 1 ピクセルに満たず軌跡が残らない。
 *  線にしてしまえば、流れの向きも強弱も一目で読めて、毎フレームの作り直しも要らない。
 *  返すのは [{pts:[[lon,lat],...], kt:[区間ごとの風速]}] 。 */
export function streamlines(W, box, nSeed = 210, back = 4, fwd = 7, stepDeg = 0.26) {
  const out = [];
  /* 種は格子状＋ゆらぎ。完全な乱数だと粗密ができて読みにくい。 */
  const c = Math.ceil(Math.sqrt(nSeed * (box.lon1 - box.lon0) / (box.lat1 - box.lat0)));
  const r = Math.ceil(nSeed / c);
  for (let j = 0; j < r; j++) for (let i = 0; i < c; i++) {
    const lon = box.lon0 + (box.lon1 - box.lon0) * (i + 0.5 + (Math.random() - 0.5) * 0.9) / c;
    const lat = box.lat0 + (box.lat1 - box.lat0) * (j + 0.5 + (Math.random() - 0.5) * 0.9) / r;
    const line = trace(W, box, lon, lat, back, fwd, stepDeg);
    if (line) out.push(line);
  }
  return out;
}

function step(W, lon, lat, d, sign) {
  const s = sampleWind(W, lon, lat);
  if (!s) return null;
  const m = Math.hypot(s.u, s.v);
  if (m < 1e-3) return null;
  /* 経度の 1 度は緯度の 1 度より短い。進む量を度に直すときに効く。 */
  const cs = Math.max(0.2, Math.cos(lat * Math.PI / 180));
  const dlat = s.v / m * d * sign;
  const dlon = s.u / m * d * sign / cs;
  return [lon + dlon, lat + dlat, s.kt];
}

function trace(W, box, lon, lat, back, fwd, d) {
  const pre = [];
  let x = lon, y = lat;
  for (let k = 0; k < back; k++) {
    const n = step(W, x, y, d, -1); if (!n) break;
    x = n[0]; y = n[1]; pre.unshift([x, y]);
  }
  const pts = pre.concat([[lon, lat]]), kt = [];
  x = lon; y = lat;
  for (let k = 0; k < fwd; k++) {
    const n = step(W, x, y, d, +1); if (!n) break;
    kt.push(n[2]); x = n[0]; y = n[1]; pts.push([x, y]);
  }
  if (pts.length < 3) return null;
  /* 区間の数ぶんだけ風速を用意する。戻した側は先頭の値で埋める。 */
  const need = pts.length - 1;
  while (kt.length < need) kt.unshift(kt[0] ?? 0);
  return { pts, kt: kt.slice(0, need), tip: pts[pts.length - 1] };
}
