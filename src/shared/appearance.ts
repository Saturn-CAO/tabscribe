import type { BackgroundKey, FontKey, Settings, TextColorKey } from '../core/storage/schema';

export const BG_COLORS: Record<BackgroundKey, string> = {
  cream: '#F6F2E9',
  white: '#FFFFFF',
  black: '#111111',
};

export const TEXT_COLORS: Record<TextColorKey, string> = {
  black: '#16181B',
  white: '#FFFFFF',
};

export const FONT_STACKS: Record<FontKey, string> = {
  pixel: `'TabScribePixel', 'PingFang SC', 'Microsoft YaHei', monospace`,
  sans: `'Microsoft YaHei', 'PingFang SC', 'Segoe UI', sans-serif`,
  serif: `'SimSun', 'Songti SC', serif`,
  mono: `'Cascadia Mono', 'Consolas', 'Courier New', monospace`,
  round: `'YouYuan', '幼圆', 'Yuanti SC', 'PingFang SC', sans-serif`,
};

export const APPEARANCE_FONTS: FontKey[] = ['pixel', 'sans', 'serif', 'mono', 'round'];
export const APPEARANCE_BACKGROUNDS: BackgroundKey[] = ['cream', 'white', 'black'];

function hexToRgb(hex: string): [number, number, number] {
  const h = hex.replace('#', '');
  const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
  const n = parseInt(full, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function channel(v: number): number {
  const s = v / 255;
  return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

export function luminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex);
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

export function contrastRatio(a: string, b: string): number {
  const la = luminance(a);
  const lb = luminance(b);
  const hi = Math.max(la, lb);
  const lo = Math.min(la, lb);
  return (hi + 0.05) / (lo + 0.05);
}

export function isLowContrast(bg: BackgroundKey, text: TextColorKey): boolean {
  return contrastRatio(BG_COLORS[bg], TEXT_COLORS[text]) < 4.5;
}

/** 与给定底色搭配的高对比字色 */
export function bestTextColor(bg: BackgroundKey): TextColorKey {
  return bg === 'black' ? 'white' : 'black';
}

/** 像素字体按 12px 倍数吸附（范围 14–48 → 24 / 36 / 48） */
export function snapPixelFontSize(px: number): number {
  if (px < 30) return 24;
  if (px < 42) return 36;
  return 48;
}

export function effectiveFontSize(appearance: Settings['appearance']): number {
  return appearance.font === 'pixel' ? snapPixelFontSize(appearance.fontSize) : appearance.fontSize;
}
