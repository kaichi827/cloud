/* 地面に敷く衛星画像。
 *
 * ブロックの色は雲頂の FL のままにしておきたいので、衛星の絵は地面側に置く。
 * これは逃げではなく、噛み合っている:
 * ブロックは「地表気温より 8K 以上冷たい」ものだけを雲と見なすので、
 * 霧と下層雲は暖かすぎて晴天に分類され、ブロックが一本も立たない。
 * つまりブロックが苦手なところほど地面が空いていて、絵がよく見える。
 *
 * 昼夜で中身を変える。
 *   夜 (太陽高度 < -6°) … Night Microphysics。霧と下層雲が緑がかった白に出る。
 *   昼                  … B04 の可視画像。ただの白黒写真。
 * 選ばせないのは、どちらを見るべきかが時刻で決まりきっているから。
 */

import { parseHSD, hsdUrl } from "./hsd.js";
import { composite, sunElevation } from "./rgb.js";
import { regrid } from "./live.js";

export const PRODUCT = {
  nightmicro: { bands: ["B15", "B13", "B07"], label: "夜間雲判別", mb: 2.9 },
  visible:    { bands: ["B04"],               label: "可視画像",   mb: 4.1 },
};

/** その時刻のその場所で、どちらを出すべきか。
 *  境目は太陽が地平線を切るところ。-6°（常用薄明）まで可視で粘ると、
 *  日没直後に真っ黒な絵を出すことになる。逆に昼側へ寄せすぎると
 *  B07 に太陽反射が乗って夜間雲判別の色が狂う。0° が実用上の折り合い。
 *  薄明のあいだはどちらも本調子ではないので、太陽高度を画面に出している。 */
export function pickProduct(when, lon, lat) {
  return sunElevation(when, lon, lat) < 0 ? "nightmicro" : "visible";
}

async function band(slot, jp, b, decompress, box, nx, ny, stride) {
  const r = await fetch(hsdUrl(slot, b, jp));
  if (!r.ok) throw new Error(`${b} HTTP ${r.status}`);
  const raw = await decompress(new Uint8Array(await r.arrayBuffer()));
  const d = parseHSD(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength),
                     { stride });
  return regrid(d, stride, box, nx, ny);
}

/** 1 枚ぶんの地面画像を RGBA で返す。北が上（PNG と同じ向き）。 */
export async function buildGround(slot, jp, box, nx, ny, decompress, stride = 1) {
  const id = pickProduct(slot, (box.lon0 + box.lon1) / 2, (box.lat0 + box.lat1) / 2);
  const bands = {};
  for (const b of PRODUCT[id].bands)
    bands[b] = await band(slot, jp, b, decompress, box, nx, ny, stride);

  const n = nx * ny;
  let rgba;
  if (id === "nightmicro") {
    rgba = composite("nightmicro", bands);
  } else {
    /* 可視は 1 枚きり。太陽が低いと一様に暗くなるので、天頂角で割り戻す。
       割り戻しすぎると朝夕の縁が白飛びするので、下限を切ってある。 */
    rgba = new Uint8ClampedArray(n * 4);
    const a = bands.B04;
    const dlon = (box.lon1 - box.lon0) / (nx - 1), dlat = (box.lat1 - box.lat0) / (ny - 1);
    for (let j = 0; j < ny; j++) {
      const lat = box.lat0 + j * dlat;
      for (let i = 0; i < nx; i++) {
        const k = j * nx + i, v = a[k], o = k * 4;
        if (Number.isNaN(v)) continue;
        const el = sunElevation(slot, box.lon0 + i * dlon, lat);
        const mu = Math.max(Math.sin(el * Math.PI / 180), 0.15);
        const g = Math.pow(Math.min(1, Math.max(0, v / mu)), 1 / 1.5) * 255;
        rgba[o] = g; rgba[o + 1] = g; rgba[o + 2] = g; rgba[o + 3] = 255;
      }
    }
  }

  /* 格子は南が下、テクスチャは北が上。ここでひっくり返す。 */
  const out = new Uint8ClampedArray(n * 4);
  for (let j = 0; j < ny; j++)
    out.set(rgba.subarray(j * nx * 4, (j + 1) * nx * 4), (ny - 1 - j) * nx * 4);
  return { rgba: out, product: id, label: PRODUCT[id].label };
}
