/* ひまわり AHI の RGB 合成。
 *
 * レシピは気象庁 気象衛星センターの公式資料に合わせてある（AHI 用。ABI/SEVIRI とは
 * 値域が違うので、GOES の数字を持ってこないこと）。
 *   Night Microphysics: https://www.jma.go.jp/jma/jma-eng/satellite/VLab/RGB-Night_Microphysics.pdf
 *
 * 値域とガンマを外すと「それっぽいけれど違う絵」になり、色の意味が読めなくなる。
 * 変えるときは必ず出典を確認してからにする。
 */

/** 線形に 0..1 へ正規化してガンマをかける。範囲外は端に丸める。 */
function norm(v, lo, hi, gamma) {
  if (Number.isNaN(v)) return NaN;
  let t = (v - lo) / (hi - lo);
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return gamma === 1 ? t : Math.pow(t, 1 / gamma);
}

export const RECIPES = {
  /* 夜間の霧・下層雲の判別。B07(3.9µm) の差を使うので夜のみ意味がある。
   * 読み方（JMA 資料 p5, p7, p10）:
   *   なめらかな緑がかった白 … 霧・下層雲（St/Fog）
   *   赤                     … 厚い Cb
   *   赤の中の黄色            … -50°C 以下の、とくに発達した雲頂
   *   黒っぽい               … 薄い巻雲・高層雲
   *   青                     … 陸と海（暖かいところ）
   */
  nightmicro: {
    name: "Night Microphysics",
    nameJa: "夜間雲判別",
    bands: ["B15", "B13", "B07"],
    night: true,                       // 昼は B07 に太陽反射が乗るので意味を持たない
    note: "霧・下層雲＝緑がかった白／厚い Cb＝赤／-50℃以下＝黄／薄い巻雲＝黒／地表・海面＝青",
    source: "気象庁 気象衛星センター",
    channels: [
      { label: "B15−B13", lo: -4,  hi: 2,   gamma: 1.0 },
      { label: "B13−B07", lo: 0,   hi: 10,  gamma: 1.0 },
      { label: "B13",     lo: 243, hi: 293, gamma: 1.0 },
    ],
    /* b は {B07,B13,B15} の輝度温度[K]。i は画素番号。 */
    rgb(b, i) {
      return [b.B15[i] - b.B13[i], b.B13[i] - b.B07[i], b.B13[i]];
    },
  },

  /* 同じバンドの組み合わせを、CIRA/RAMMB が GOES(ABI)用に出している値域で見るもの。
   * 比較・検証用に置いてある。緑の範囲が -3.1〜5.2 と狭く低いので画面全体に緑が乗り、
   * JMA 版より黄色く見える。JMA の色の読み方（上の note）はこちらには当てはまらない。 */
  nightmicro_cira: {
    name: "Night Microphysics (CIRA/ABI ranges)",
    nameJa: "夜間雲判別（CIRA版・比較用）",
    bands: ["B15", "B13", "B07"],
    night: true,
    note: "検証用。AHI の正は JMA 版のほう",
    source: "CIRA/RAMMB GOES-R quick guide",
    channels: [
      { label: "B15−B13", lo: -6.7,   hi: 2.6,    gamma: 1.0 },
      { label: "B13−B07", lo: -3.1,   hi: 5.2,    gamma: 1.0 },
      { label: "B13",     lo: 243.55, hi: 292.65, gamma: 1.0 },
    ],
    rgb(b, i) {
      return [b.B15[i] - b.B13[i], b.B13[i] - b.B07[i], b.B13[i]];
    },
  },
};

/** 合成を RGBA8 にする。欠測は透明（a=0）。
 *  bands: {B07: Float32Array, ...} いずれも同じ画素数・同じ格子であること。 */
export function composite(id, bands) {
  const r = RECIPES[id];
  if (!r) throw new Error(`知らない合成: ${id}`);
  const n = bands[r.bands[0]].length;
  for (const k of r.bands) {
    if (!bands[k]) throw new Error(`バンド ${k} が足りない`);
    if (bands[k].length !== n) throw new Error(`バンド ${k} の画素数が違う`);
  }
  const out = new Uint8ClampedArray(n * 4);
  const [cr, cg, cb] = r.channels;
  for (let i = 0; i < n; i++) {
    const v = r.rgb(bands, i);
    const R = norm(v[0], cr.lo, cr.hi, cr.gamma);
    const G = norm(v[1], cg.lo, cg.hi, cg.gamma);
    const B = norm(v[2], cb.lo, cb.hi, cb.gamma);
    const k = i * 4;
    if (Number.isNaN(R) || Number.isNaN(G) || Number.isNaN(B)) { out[k + 3] = 0; continue; }
    out[k] = R * 255; out[k + 1] = G * 255; out[k + 2] = B * 255; out[k + 3] = 255;
  }
  return out;
}

/** その時刻・その場所が夜かどうか（太陽高度 < -6°、常用薄明より暗い）。
 *  Night Microphysics を昼に出してしまわないための足切り。 */
export function isNight(date, lonDeg, latDeg) {
  return sunElevation(date, lonDeg, latDeg) < -6;
}

/** 太陽高度[度]。NOAA の略算式。±0.1° 程度の精度で足りる用途。 */
export function sunElevation(date, lonDeg, latDeg) {
  const D2R = Math.PI / 180;
  const jd = date.getTime() / 86400000 + 2440587.5;
  const n = jd - 2451545.0;
  const L = (280.460 + 0.9856474 * n) % 360;                 // 平均黄経
  const g = ((357.528 + 0.9856003 * n) % 360) * D2R;         // 平均近点角
  const lam = (L + 1.915 * Math.sin(g) + 0.020 * Math.sin(2 * g)) * D2R;
  const eps = (23.439 - 0.0000004 * n) * D2R;
  const dec = Math.asin(Math.sin(eps) * Math.sin(lam));      // 赤緯
  const ra = Math.atan2(Math.cos(eps) * Math.sin(lam), Math.cos(lam));
  const gmst = (18.697374558 + 24.06570982441908 * n) % 24;  // グリニッジ恒星時[h]
  const lst = (gmst * 15 + lonDeg) * D2R;
  const H = lst - ra;                                        // 時角
  const phi = latDeg * D2R;
  return Math.asin(Math.sin(phi) * Math.sin(dec)
                 + Math.cos(phi) * Math.cos(dec) * Math.cos(H)) / D2R;
}
