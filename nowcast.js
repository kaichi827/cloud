/* 気象庁「高解像度降水ナウキャスト」（雨雲の動き）をタイルで重ねる。
 *
 * 配信は www.jma.go.jp の XYZ タイル。Access-Control-Allow-Origin: * なので
 * ブラウザから直接読めて、WebGL のテクスチャにもできる（CORS が無いと
 * 画像がテクスチャとして使えない）。
 *
 *   時刻一覧 : /bosai/jmatile/data/nowc/targetTimes_N1.json  実況、過去3時間を5分刻み
 *              同 _N2.json                                   予測、1時間先まで
 *   タイル   : /bosai/jmatile/data/nowc/{basetime}/none/{validtime}/surf/hrpns/{z}/{x}/{y}.png
 *
 * 降水が無いところは透明なので、そのまま下の地図に重ねられる。
 * 日本域を z6 で 36 枚、合わせて 40KB ほど。ひまわり 1 枚の 1/25 で済む。
 */

const BASE = "https://www.jma.go.jp/bosai/jmatile/data/nowc";

let times = null, timesAt = 0;

/** 実況の時刻一覧。5 分ごとに更新されるので、2 分より古ければ取り直す。 */
export async function fetchTimes() {
  if (times && Date.now() - timesAt < 120000) return times;
  const r = await fetch(`${BASE}/targetTimes_N1.json`,
    { signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`targetTimes HTTP ${r.status}`);
  times = await r.json();
  timesAt = Date.now();
  return times;
}

/** "20261231073500" → Date */
export function parseJST(s) {
  return new Date(Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8),
                           +s.slice(8, 10), +s.slice(10, 12), +s.slice(12, 14)));
}

/** その時刻にいちばん近いコマ。離れすぎていれば null を返す。 */
export function nearest(list, when, maxGapMin = 8) {
  let best = null, bd = Infinity;
  for (const e of list) {
    const d = Math.abs(parseJST(e.validtime) - when);
    if (d < bd) { bd = d; best = e; }
  }
  return bd <= maxGapMin * 60000 ? { entry: best, gapMin: bd / 60000 } : null;
}

/** タイルを 1 枚の canvas に貼り合わせる。地図タイルと同じ範囲・同じ並びなので、
 *  描画側は地図の板をそのまま使い回せる。 */
export async function buildTiles(entry, base) {
  const n = base.x[1] - base.x[0] + 1, m = base.y[1] - base.y[0] + 1, S = base.tileSize;
  const c = document.createElement("canvas");
  c.width = n * S; c.height = m * S;
  const g = c.getContext("2d");
  let got = 0;
  await Promise.all([].concat(...Array.from({ length: n }, (_, a) =>
    Array.from({ length: m }, (_, b) => new Promise((res) => {
      const im = new Image();
      im.crossOrigin = "anonymous";          // CORS 付きで読む。これが無いとテクスチャにできない
      im.onload = () => { g.drawImage(im, a * S, b * S); got++; res(); };
      im.onerror = () => res();              // 降水域の外は 404 のことがある。欠けても進む
      im.src = `${BASE}/${entry.basetime}/none/${entry.validtime}`
             + `/surf/hrpns/${base.zoom}/${base.x[0] + a}/${base.y[0] + b}.png`;
    })))));
  return { canvas: c, got, total: n * m, time: parseJST(entry.validtime) };
}
