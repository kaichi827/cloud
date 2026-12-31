/* ひまわり9号 AHI の Himawari Standard Data (HSD) をブラウザで読む。
 *
 * himawari.py の read() をそのまま写したもの。式を変えるときは両方直すこと。
 * 片方だけ直すと、Python で焼いた過去のコマと、ブラウザが今読んだコマで
 * 雲頂が食い違う。
 *
 * AWS の noaa-himawari9 は Access-Control-Allow-Origin: * を返すので、
 * サーバーを挟まずに fetch できる。日本域 B13 は 1 ファイル約 1MB。
 */

const AWS = "https://noaa-himawari9.s3.amazonaws.com";

/* バンドごとの地上分解能。ファイル名の R?? がこれで決まる。 */
const RES = { B01: "10", B02: "10", B03: "05", B04: "10" };

const p2 = (n) => String(n).padStart(2, "0");

/** 10 分枠の Date(UTC) と JP 番号から、AWS のキーを組み立てる。 */
export function hsdKey(d, band = "B13", jp = 1) {
  const res = RES[band] || "20";
  const Y = d.getUTCFullYear(), M = p2(d.getUTCMonth() + 1), D = p2(d.getUTCDate());
  const h = p2(d.getUTCHours()), m = p2(d.getUTCMinutes());
  return `AHI-L1b-Japan/${Y}/${M}/${D}/${h}${m}/`
       + `HS_H09_${Y}${M}${D}_${h}${m}_${band}_JP${p2(jp)}_R${res}_S0101.DAT.bz2`;
}

export const hsdUrl = (d, band, jp) => `${AWS}/${hsdKey(d, band, jp)}`;

/** いまから lagMin 分前を含む 10 分枠と、その中の JP 番号（1..4）。
 *  日本域は 2.5 分ごとに 4 回走査され、JP01〜JP04 がその 4 回に対応する。 */
export function latestSlot(lagMin = 12, now = new Date()) {
  const t = new Date(now.getTime() - lagMin * 60000);
  const slot = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate(),
                                 t.getUTCHours(), Math.floor(t.getUTCMinutes() / 10) * 10));
  const jp = Math.floor((t.getTime() - slot.getTime()) / 150000) + 1;  // 2.5 分 = 150 s
  return { slot, jp: Math.min(4, Math.max(1, jp)) };
}

/** ヘッダを番号 -> オフセットの表にする。長さは各ブロックの先頭にある。 */
function blocks(dv) {
  const out = {};
  let off = 0;
  for (let i = 0; i < 11; i++) {
    const num = dv.getUint8(off);
    const len = dv.getUint16(off + 1, true);
    out[num] = off;
    off += len;
  }
  return { blk: out, dataOff: off };
}

/** 輝度温度 [K]（可視はアルベド）を返す。欠測は NaN。
 *
 *  緯度経度は既定では出さない。1200x1500 の全画素に逆変換をかけると
 *  三角関数が 1.8M 回走るので、必要なときだけ geo:true を渡す。
 *  本番の再配置は forward()（経度緯度 -> 画素）を使うほうが安い。
 */
export function parseHSD(buf, { stride = 1, geo = false } = {}) {
  const dv = new DataView(buf);
  const { blk, dataOff } = blocks(dv);

  let o = blk[2];                                   // データ情報
  const ncol = dv.getUint16(o + 5, true);
  const nline = dv.getUint16(o + 7, true);

  o = blk[3];                                       // 投影情報
  const subLon = dv.getFloat64(o + 3, true);
  const cfac = dv.getUint32(o + 11, true), lfac = dv.getUint32(o + 15, true);
  const coff = dv.getFloat32(o + 19, true), loff = dv.getFloat32(o + 23, true);
  const Rs = dv.getFloat64(o + 27, true), Req = dv.getFloat64(o + 35, true);
  const Rpol = dv.getFloat64(o + 43, true);
  const ratioEqPol = dv.getFloat64(o + 67, true);   // o+51 が _e1, +59 が pol/eq

  o = blk[5];                                       // 校正情報
  const bandNo = dv.getUint16(o + 3, true);
  const wavelen = dv.getFloat64(o + 5, true);       // µm
  const errCount = dv.getUint16(o + 15, true), outCount = dv.getUint16(o + 17, true);
  const gain = dv.getFloat64(o + 19, true), konst = dv.getFloat64(o + 27, true);
  const vis = bandNo <= 6;
  let cprime = 0, c0 = 0, c1 = 0, c2 = 0, cc = 0, hh = 0, kk = 0;
  if (vis) {
    cprime = dv.getFloat64(o + 35, true);
  } else {
    c0 = dv.getFloat64(o + 35, true);
    c1 = dv.getFloat64(o + 43, true);
    c2 = dv.getFloat64(o + 51, true);
    cc = dv.getFloat64(o + 83, true);               // 光速
    hh = dv.getFloat64(o + 91, true);               // プランク
    kk = dv.getFloat64(o + 99, true);               // ボルツマン
  }

  /* TypedArray は 2 バイト境界を要求する。HSD のヘッダ長は偶数だが、
     万一ずれていたら写してから読む。 */
  const cnt = (dataOff % 2 === 0)
    ? new Uint16Array(buf, dataOff, ncol * nline)
    : new Uint16Array(buf.slice(dataOff, dataOff + ncol * nline * 2));
  const w = Math.ceil(ncol / stride), h = Math.ceil(nline / stride);
  const tb = new Float32Array(w * h);

  const lam = wavelen * 1e-6;
  const k1 = hh * cc / (kk * lam);
  const k2 = 2.0 * hh * cc * cc / Math.pow(lam, 5);

  for (let j = 0, y = 0; y < nline; y += stride, j++) {
    const row = y * ncol;
    for (let i = 0, x = 0; x < ncol; x += stride, i++) {
      const c = cnt[row + x];
      if (c === errCount || c === outCount) { tb[j * w + i] = NaN; continue; }
      let rad = gain * c + konst;                   // W/(m2 sr µm)
      if (vis) {
        tb[j * w + i] = Math.max(rad, 0) * cprime;
      } else {
        rad = Math.max(rad, 1e-9) * 1e6;            // -> W/(m2 sr m)
        const te = k1 / Math.log(1.0 + k2 / rad);
        tb[j * w + i] = c0 + c1 * te + c2 * te * te;
      }
    }
  }

  const out = { tb, w, h, ncol, nline, band: bandNo,
                kind: vis ? "albedo" : "tb", wavelengthUm: wavelen,
                proj: { subLon, cfac, lfac, coff, loff, Rs, Req, Rpol, ratioEqPol } };
  if (geo) Object.assign(out, inverse(out.proj, ncol, nline, stride));
  return out;
}

/** 静止衛星投影の逆変換（HRIT/LRIT の標準式）: 画素 -> 経度緯度。 */
export function inverse(p, ncol, nline, stride = 1) {
  const w = Math.ceil(ncol / stride), h = Math.ceil(nline / stride);
  const lon = new Float32Array(w * h), lat = new Float32Array(w * h);
  const D2R = Math.PI / 180, R2D = 180 / Math.PI;
  const sx2 = Math.pow(2, -16);
  const RsRs_ReqReq = p.Rs * p.Rs - p.Req * p.Req;

  for (let j = 0, l = 0; l < nline; l += stride, j++) {
    const yy = ((l - p.loff) / (sx2 * p.lfac)) * D2R;
    const cy = Math.cos(yy), sy = Math.sin(yy);
    const a = cy * cy + p.ratioEqPol * sy * sy;
    for (let i = 0, c = 0; c < ncol; c += stride, i++) {
      const xx = ((c - p.coff) / (sx2 * p.cfac)) * D2R;
      const cx = Math.cos(xx), sx = Math.sin(xx);
      const rc = p.Rs * cx * cy;
      const disc = rc * rc - a * RsRs_ReqReq;
      const k = j * w + i;
      if (!(disc > 0)) { lon[k] = NaN; lat[k] = NaN; continue; }
      const sn = (rc - Math.sqrt(disc)) / a;
      const s1 = p.Rs - sn * cx * cy, s2 = sn * sx * cy, s3 = -sn * sy;
      lon[k] = Math.atan2(s2, s1) * R2D + p.subLon;
      lat[k] = Math.atan(p.ratioEqPol * s3 / Math.hypot(s1, s2)) * R2D;
    }
  }
  return { lon, lat };
}

/** 逆変換の逆: 経度緯度 -> 画素（小数）。本番の再配置はこちらを使う。
 *  出力格子のほうが衛星画素より粗いので、こちらのほうが計算量が小さい。 */
export function forward(p, lonDeg, latDeg) {
  const D2R = Math.PI / 180, sx2 = Math.pow(2, -16);
  const lam = (lonDeg - p.subLon) * D2R, phi = latDeg * D2R;
  /* ratioEqPol = Req^2/Rpol^2 なので、離心率は e^2 = 1 - 1/ratioEqPol。 */
  const phiG = Math.atan(Math.tan(phi) / p.ratioEqPol);          // 地心緯度
  const e2 = 1 - 1 / p.ratioEqPol;
  const re = p.Rpol / Math.sqrt(1 - e2 * Math.cos(phiG) ** 2);
  const r1 = p.Rs - re * Math.cos(phiG) * Math.cos(lam);
  const r2 = -re * Math.cos(phiG) * Math.sin(lam);
  const r3 = re * Math.sin(phiG);
  if (r1 * (r1 - p.Rs) + r2 * r2 + r3 * r3 > 0) return null;      // 地球の裏側
  const rn = Math.hypot(r1, r2, r3);
  const x = Math.atan2(-r2, r1) / D2R, y = Math.asin(-r3 / rn) / D2R;
  return { col: p.coff + x * sx2 * p.cfac, line: p.loff + y * sx2 * p.lfac };
}

/* 時間切れ付きの取得。回線が詰まったとき fetch は永遠に待つので、
   必ずこれを通す。黙って止まるのがいちばん困る。 */
export async function getBytes(url, ms = 40000, tries = 2) {
  let last;
  for (let k = 0; k < tries; k++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(ms) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return await r.arrayBuffer();
    } catch (e) {
      last = e;
      if (e.name === "TimeoutError" || e.name === "AbortError")
        last = new Error(`${Math.round(ms / 1000)}秒たっても応答がありません`);
    }
  }
  throw last;
}
