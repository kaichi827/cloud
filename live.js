/* ブラウザから直接ひまわりを読んで、雲頂 FL の格子をつくる。
 *
 * fetch_obs.py の main() がやっていたことを、焼き込みなしでその場でやる。
 * 出来上がりの RGBA は PNG と同じ並びにしてあるので、kumo.html の描画側は
 * 手を入れなくてよい:
 *   R = 雲頂FL/flTop, G = Tb正規化, B = 可視(未使用,0), A = 0欠測/128晴天/255雲
 *
 * Python と違うのは気温プロファイルの出どころだけ。あちらは GFS の温位ボリューム、
 * こちらは Open-Meteo の気圧面。向こうは気圧を標準大気で高度に直していたが、
 * こちらはジオポテンシャル高度を一緒にもらえるので近似が一段減っている。
 */

import { parseHSD, hsdUrl, inverse , getBytes } from "./hsd.js";

export const TB_LO = 190, TB_HI = 310;   // PNG の保存レンジ [K]。fetch_obs.py と同じ
export const CLOUD_DT = 8;               // 地表気温からこれだけ低ければ雲 [K]
const FT_PER_M = 1 / 0.3048;

/* Open-Meteo から取る気圧面。上は 100 hPa（FL530 あたり）まであれば足りる。 */
const PL = [1000, 925, 850, 700, 600, 500, 400, 300, 250, 200, 150, 100];

/* ------------------------------------------------------------- 気温プロファイル */

/** 箱の中に粗い格子を張って、各点の気温と高度の鉛直分布をまとめて取る。
 *  1回の fetch で済む。300hPa の気温は日本の南北で 20°C 以上違うので、
 *  1点で代表させてはいけない。 */
export async function fetchProfiles(when, box, nLon = 3, nLat = 4) {
  const lons = [], lats = [];
  for (let j = 0; j < nLat; j++) for (let i = 0; i < nLon; i++) {
    lons.push(box.lon0 + (box.lon1 - box.lon0) * (nLon === 1 ? 0.5 : i / (nLon - 1)));
    lats.push(box.lat0 + (box.lat1 - box.lat0) * (nLat === 1 ? 0.5 : j / (nLat - 1)));
  }
  const vars = ["temperature_2m"];
  for (const p of PL) vars.push(`temperature_${p}hPa`, `geopotential_height_${p}hPa`);

  /* 1 日ぶんもらうと重みが 24 倍かかる。要るのは直近の数時間だけ。 */
  const u = "https://api.open-meteo.com/v1/forecast"
    + `?latitude=${lats.map((v) => v.toFixed(2)).join(",")}`
    + `&longitude=${lons.map((v) => v.toFixed(2)).join(",")}`
    + `&hourly=${vars.join(",")}&models=gfs_global&timeformat=unixtime`
    + "&past_hours=6&forecast_hours=3&timezone=UTC";
  const r = await fetch(u, { signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error(`Open-Meteo HTTP ${r.status}`);
  let js = await r.json();
  if (!Array.isArray(js)) js = [js];                  // 1点だけだと配列で来ない

  /* その時刻にいちばん近い予報時刻を選ぶ */
  const want = when.getTime() / 1000;
  const ts = js[0].hourly.time;
  let h = 0;
  for (let k = 1; k < ts.length; k++)
    if (Math.abs(ts[k] - want) < Math.abs(ts[h] - want)) h = k;

  const np = PL.length, n = lons.length;
  const T = new Float32Array(np * n), Z = new Float32Array(np * n);
  const tsfc = new Float32Array(n);
  for (let s = 0; s < n; s++) {
    const H = js[s].hourly;
    tsfc[s] = H.temperature_2m[h] + 273.15;
    for (let k = 0; k < np; k++) {
      T[k * n + s] = H[`temperature_${PL[k]}hPa`][h] + 273.15;
      Z[k * n + s] = H[`geopotential_height_${PL[k]}hPa`][h];
    }
  }
  return { lons, lats, nLon, nLat, np, T, Z, tsfc, box,
           validTime: new Date(ts[h] * 1000) };
}

/** 粗い格子の鉛直分布を、細かい格子の 1 点に双線形で持ってくる。 */
function profileAt(P, lon, lat, T, Z) {
  const fx = (lon - P.box.lon0) / (P.box.lon1 - P.box.lon0) * (P.nLon - 1);
  const fy = (lat - P.box.lat0) / (P.box.lat1 - P.box.lat0) * (P.nLat - 1);
  const i0 = Math.max(0, Math.min(P.nLon - 2, Math.floor(fx)));
  const j0 = Math.max(0, Math.min(P.nLat - 2, Math.floor(fy)));
  const u = Math.max(0, Math.min(1, fx - i0)), v = Math.max(0, Math.min(1, fy - j0));
  const a = j0 * P.nLon + i0, b = a + 1, c = a + P.nLon, d = c + 1;
  const wa = (1 - u) * (1 - v), wb = u * (1 - v), wc = (1 - u) * v, wd = u * v;
  const n = P.lons.length;
  for (let k = 0; k < P.np; k++) {
    const o = k * n;
    T[k] = P.T[o+a]*wa + P.T[o+b]*wb + P.T[o+c]*wc + P.T[o+d]*wd;
    Z[k] = P.Z[o+a]*wa + P.Z[o+b]*wb + P.Z[o+c]*wc + P.Z[o+d]*wd;
  }
  return P.tsfc[a]*wa + P.tsfc[b]*wb + P.tsfc[c]*wc + P.tsfc[d]*wd;
}

/* ------------------------------------------------------------- 格子への貼り直し */

/** 衛星画素の緯度経度は、同じ枠・同じ間引きなら毎回同じ。一度だけ作って使い回す。 */
const geoCache = new Map();
function geoOf(d, stride) {
  const key = `${d.ncol}x${d.nline}/${stride}/${d.proj.coff},${d.proj.loff}`;
  let g = geoCache.get(key);
  if (!g) { g = inverse(d.proj, d.ncol, d.nline, stride); geoCache.set(key, g); }
  return g;
}

/** 衛星の画素を緯度経度の箱に箱平均で落とす。fetch_obs.py の regrid と同じ。
 *  最近傍ではなく平均なのは、0.05° の桝に 2km 画素が数個入るから。 */
export function regrid(d, stride, box, nx, ny) {
  const g = geoOf(d, stride);
  const dlon = (box.lon1 - box.lon0) / (nx - 1), dlat = (box.lat1 - box.lat0) / (ny - 1);
  const acc = new Float64Array(nx * ny), cnt = new Int32Array(nx * ny);
  const tb = d.tb;
  for (let i = 0; i < tb.length; i++) {
    const t = tb[i]; if (Number.isNaN(t)) continue;
    const ix = Math.round((g.lon[i] - box.lon0) / dlon);
    if (ix < 0 || ix >= nx) continue;
    const iy = Math.round((g.lat[i] - box.lat0) / dlat);
    if (iy < 0 || iy >= ny) continue;
    const k = iy * nx + ix; acc[k] += t; cnt[k]++;
  }
  const out = new Float32Array(nx * ny);
  for (let k = 0; k < out.length; k++) out[k] = cnt[k] ? acc[k] / cnt[k] : NaN;
  return out;
}

/* ------------------------------------------------------------- 雲頂 FL */

/** 輝度温度の格子を RGBA にする。kumo.html がそのまま食える並び。
 *  box は格子の緯度経度の範囲、nx/ny はその格子数（南が下）。 */
export function toRGBA(tbGrid, P, box, nx, ny, flTop) {
  const np = P.np;
  const T = new Float32Array(np), Z = new Float32Array(np);
  const hgt = new Float32Array(nx * ny);      // 雲頂 FL
  const cloud = new Uint8Array(nx * ny);
  const dlon = (box.lon1 - box.lon0) / (nx - 1), dlat = (box.lat1 - box.lat0) / (ny - 1);

  for (let j = 0; j < ny; j++) {
    const lat = box.lat0 + j * dlat;
    for (let i = 0; i < nx; i++) {
      const k = j * nx + i, tb = tbGrid[k];
      if (Number.isNaN(tb)) continue;
      const tsfc = profileAt(P, box.lon0 + i * dlon, lat, T, Z);
      if (tb >= tsfc - CLOUD_DT) continue;    // 晴天
      cloud[k] = 1;

      /* 圏界面より上は気温がまた上がるので、そこで探索を打ち切る。
         打ち切らないと、行き過ぎた雲頂が成層圏で偽の一致を拾う。 */
      let ktrop = np - 1;
      for (let m = 1; m < np; m++) if (T[m] < T[ktrop]) ktrop = m;

      /* 気温が Tb まで下がる最上層。上から降りてきて最初に T >= Tb のところ。 */
      let kk = -1;
      for (let m = ktrop; m >= 0; m--) if (T[m] >= tb) { kk = m; break; }
      let z;
      if (kk < 0) z = Z[ktrop];                       // 圏界面より冷たい
      else if (kk === ktrop) z = Z[ktrop];
      else {
        /* 層の中を線形に。T[kk] >= tb > T[kk+1] なので間を割る。 */
        const t0 = T[kk], t1 = T[kk + 1];
        const f = t0 === t1 ? 0 : (t0 - tb) / (t0 - t1);
        z = Z[kk] + (Z[kk + 1] - Z[kk]) * Math.max(0, Math.min(1, f));
      }
      hgt[k] = z * FT_PER_M / 100;
    }
  }

  /* 雲の縁で高さが 0 に落ちないよう、雲域の外へ数画素にじませる。
     これをやらないとテクスチャの線形補間で縁が地面まで下がり、
     立体表示で雲のふちという縁から幕が垂れる。fetch_obs.py と同じ 3 回。 */
  const mask = Uint8Array.from(cloud);
  for (let pass = 0; pass < 3; pass++) {
    const add = [];
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const k = j * nx + i; if (mask[k]) continue;
      let s = 0, c = 0;
      if (i > 0      && mask[k - 1])  { s += hgt[k - 1];  c++; }
      if (i < nx - 1 && mask[k + 1])  { s += hgt[k + 1];  c++; }
      if (j > 0      && mask[k - nx]) { s += hgt[k - nx]; c++; }
      if (j < ny - 1 && mask[k + nx]) { s += hgt[k + nx]; c++; }
      if (c) add.push(k, s / c);
    }
    for (let m = 0; m < add.length; m += 2) { hgt[add[m]] = add[m + 1]; mask[add[m]] = 1; }
  }

  /* PNG は北が上。格子は南が下なので、ここで上下をひっくり返す。 */
  const rgba = new Uint8ClampedArray(nx * ny * 4);
  for (let j = 0; j < ny; j++) {
    const src = j * nx, dst = (ny - 1 - j) * nx;
    for (let i = 0; i < nx; i++) {
      const k = src + i, o = (dst + i) * 4, tb = tbGrid[k];
      rgba[o]     = hgt[k] / flTop * 255;
      rgba[o + 1] = ((Number.isNaN(tb) ? TB_HI : tb) - TB_LO) / (TB_HI - TB_LO) * 255;
      rgba[o + 2] = 0;
      rgba[o + 3] = cloud[k] ? 255 : (Number.isNaN(tb) ? 0 : 128);
    }
  }
  return rgba;
}

/* ------------------------------------------------------------- 1 枚ぶんの手順 */

/** B13 を落として RGBA まで通す。decompress は外から渡す（Worker を使うため）。 */
export async function buildFrame(slot, jp, P, box, nx, ny, flTop, decompress, stride = 1) {
  const raw = await decompress(new Uint8Array(await getBytes(hsdUrl(slot, "B13", jp))));
  const d = parseHSD(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength),
                     { stride });
  return { rgba: toRGBA(regrid(d, stride, box, nx, ny), P, box, nx, ny, flTop), meta: d };
}

/* ------------------------------------------------------- 気温が取れないとき

 * Open-Meteo が落ちていたり回数制限に当たったりすると、雲頂 FL が一切出せない。
 * 無料の API ひとつでこの道具が死ぬのは困るので、標準大気で代役を立てる。
 * 実際の気団を見ていないぶん荒いが、出ないよりはるかにましで、
 * 使っているあいだは画面にそう書く。
 */
function isaZ(hPa) {
  return hPa >= 226.32 ? 44330.8 * (1 - Math.pow(hPa / 1013.25, 0.190263))
                       : 11000 + 6341.62 * Math.log(226.32 / hPa);
}
function isaT(z) { return z < 11000 ? 288.15 - 0.0065 * z : 216.65; }

export function isaProfiles(box, nLon = 3, nLat = 4) {
  const lons = [], lats = [];
  for (let j = 0; j < nLat; j++) for (let i = 0; i < nLon; i++) {
    lons.push(box.lon0 + (box.lon1 - box.lon0) * i / (nLon - 1));
    lats.push(box.lat0 + (box.lat1 - box.lat0) * j / (nLat - 1));
  }
  const np = PL.length, n = lons.length;
  const T = new Float32Array(np * n), Z = new Float32Array(np * n);
  const tsfc = new Float32Array(n).fill(288.15);
  for (let s = 0; s < n; s++) for (let k = 0; k < np; k++) {
    const z = isaZ(PL[k]);
    Z[k * n + s] = z; T[k * n + s] = isaT(z);
  }
  return { lons, lats, nLon, nLat, np, T, Z, tsfc, box,
           validTime: new Date(), isa: true };
}

/** 中身に穴があれば使わない。null 混じりのまま通すと FL が出鱈目になる。 */
export function profileOk(P) {
  if (!P) return false;
  for (const a of [P.T, P.Z, P.tsfc])
    for (let i = 0; i < a.length; i++) if (!isFinite(a[i])) return false;
  return true;
}
