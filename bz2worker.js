/* bz2 の解凍だけを引き受ける。
 * 1 枚あたり 1〜1.5 秒かかり、本体でやると画面が固まる。ここに出しておくと
 * 回しているあいだもカメラが動く。 */
importScripts("vendor/bz2.js");

onmessage = (e) => {
  const { id, buf } = e.data;
  try {
    const out = bz2.decompress(new Uint8Array(buf));
    /* 中身だけを所有権ごと渡す。コピーが起きない。 */
    const ab = out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength);
    postMessage({ id, ab }, [ab]);
  } catch (err) {
    postMessage({ id, err: String(err && err.message || err) });
  }
};
