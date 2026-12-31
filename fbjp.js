/* 国内悪天予想図（FBJP）を地面に貼る。
 *
 * 気象庁が航空気象情報としてログイン不要・CORS 付きで出している PNG をそのまま使う。
 * 問題は図法で、こちらはランベルト正角円錐、うちの地面はメルカトル。
 * 重ねるには図の座標系を割り出さないといけない。
 *
 * 割り出し方（やったこと）:
 *   1. 点線のグラティキュールを拡大して、140E の経線が垂直で x=1184 と分かった
 *      → 中央経線は 140E
 *   2. 同じく 30N の緯線が y=747、その南の緯線が y=979.5
 *   3. 30N に沿って東へ 116px 動くと緯線が 2px 上がる（円錐の曲がり）。
 *      ここから s*ρ(30)=3365 が出て、緯線の間隔と合わせると 5 度刻みと決まり、
 *      円錐定数 n≈0.68 を得た（10 度刻みだと n≈0.35 で標準緯線 20N となり、ありえない）
 *   4. それを初期値に、こちらの海岸線データと重なりが最大になるよう詰めた
 *
 * 検算: 図の左上角が 112.5E/42.3N（中国内陸）、中央上端が 46.3N（サハリン南部）、
 * 右上が 143.8E/44.8N（南千島）。いずれも図に描かれているものと合う。
 */

const URL_FBJP = "https://www.data.jma.go.jp/airinfo/data/pict/fbjp/fbjp.png";

/* 図の座標系。原画素（1525x1130）での値。 */
const LON0 = 140.0;        // 中央経線
const N    = 0.81625;      // 円錐定数
const S    = 2378.0;       // 倍率
const CX   = 1186.8;       // 中央経線の x
const CY   = -1993.0;      // 円錐の頂点の y（図の外、はるか上）
/* 地図枠。外は凡例や余白なので使わない。 */
const FX0 = 345, FY0 = 41, FX1 = 1479, FY1 = 1089;
/* 枠の中の凡例（ISOL CB や記号の小箱）も、位置は地物でないが中身は読みたいので
   そのまま貼る。消すかどうかは一度試して「つけておいて」となった。 */
const INSET = [];

const A1 = Math.asin(N);
const F  = Math.cos(A1) * Math.tan(Math.PI / 4 + A1 / 2) ** N / N;

/** 経緯度 → 図の画素。枠の外なら null。 */
export function toChart(lon, lat) {
  const rho = S * F / Math.tan(Math.PI / 4 + lat * Math.PI / 360) ** N;
  const th  = N * (lon - LON0) * Math.PI / 180;
  const x = CX + rho * Math.sin(th), y = CY + rho * Math.cos(th);
  if (x < FX0 || x >= FX1 || y < FY0 || y >= FY1) return null;
  for (const [a, b, c, d] of INSET)
    if (x >= a && x <= c && y >= b && y <= d) return null;
  return [x, y];
}

const mercY = (lat) => Math.log(Math.tan(Math.PI / 4 + lat * Math.PI / 360));
const invMercY = (m) => (2 * (Math.atan(Math.exp(m)) - Math.PI / 4)) * 180 / Math.PI;

/** 図を取りに行く。6 時間ごとの更新なので、その刻みでキャッシュを割る。 */
export async function fetchChart() {
  const r = await fetch(`${URL_FBJP}?t=${Math.floor(Date.now() / 216e5)}`,
                        { signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const lm = r.headers.get("last-modified");
  const blob = await r.blob();
  return { bmp: await createImageBitmap(blob), blob,
           at: lm ? new Date(lm) : null };
}

/* 地面の板は UV が「経度に比例・メルカトル Y に比例」で張られている
   （kumo.html の toPlane と衛星画像の板に合わせる）。そこへ焼き直す。 */
export function drape(bmp, box, w = 1200, h = 1040) {
  const src = document.createElement("canvas");
  src.width = bmp.width; src.height = bmp.height;
  src.getContext("2d").drawImage(bmp, 0, 0);
  const S0 = src.getContext("2d").getImageData(0, 0, bmp.width, bmp.height).data;

  const out = new ImageData(w, h), D = out.data;
  const my0 = mercY(box.lat0), sy = mercY(box.lat1) - mercY(box.lat0);
  for (let j = 0; j < h; j++) {
    const v = (j + 0.5) / h;
    const lat = invMercY(my0 + (1 - v) * sy);
    for (let i = 0; i < w; i++) {
      const lon = box.lon0 + ((i + 0.5) / w) * (box.lon1 - box.lon0);
      const p = toChart(lon, lat);
      const o = (j * w + i) * 4;
      if (!p) { D[o + 3] = 0; continue; }
      const k = ((p[1] | 0) * bmp.width + (p[0] | 0)) * 4;
      const r = S0[k], g = S0[k + 1], b = S0[k + 2];
      /* 紙の白は透かし、濃い線だけ残す。暗い地面に沈まないよう少し明るくする。 */
      const a = 255 - Math.min(r, g, b);
      D[o]     = Math.min(255, r * 1.45);
      D[o + 1] = Math.min(255, g * 1.45);
      D[o + 2] = Math.min(255, b * 1.45);
      D[o + 3] = a;
    }
  }
  return out;
}
