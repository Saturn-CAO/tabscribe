// 像素字体（缝合像素字体 Fusion Pixel，OFL 1.1）随扩展打包，运行时注册到文档。
let started = false;

export function ensurePixelFont(): void {
  if (started) return;
  started = true;
  try {
    const url = chrome.runtime.getURL('fonts/fusion-pixel-12px-zh_hans.woff2');
    const face = new FontFace('TabScribePixel', `url(${url})`, { weight: '400', style: 'normal' });
    face
      .load()
      .then((f) => document.fonts.add(f))
      .catch((e) => console.warn('[fonts] 像素字体加载失败', e));
  } catch (e) {
    console.warn('[fonts] 无法注册像素字体', e);
  }
}
