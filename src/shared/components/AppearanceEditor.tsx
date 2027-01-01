import { t } from '../../core/i18n';
import type { BackgroundKey, FontKey, Settings, TextColorKey } from '../../core/storage/schema';
import {
  APPEARANCE_BACKGROUNDS,
  APPEARANCE_FONTS,
  BG_COLORS,
  FONT_STACKS,
  TEXT_COLORS,
  bestTextColor,
  effectiveFontSize,
  isLowContrast,
  snapPixelFontSize,
} from '../appearance';

interface Props {
  appearance: Settings['appearance'];
  onChange: (patch: Partial<Settings['appearance']>) => void;
}

const BG_KEYS: BackgroundKey[] = APPEARANCE_BACKGROUNDS;
const FONT_KEYS: FontKey[] = APPEARANCE_FONTS;
const TEXT_KEYS: TextColorKey[] = ['black', 'white'];

/** 设置页用的外观编辑器（与侧边栏外观弹层选项一致，带更大预览）。 */
export function AppearanceEditor({ appearance: ap, onChange }: Props) {
  const low = isLowContrast(ap.background, ap.textColor);
  const pixel = ap.font === 'pixel';
  const sizeValue = effectiveFontSize(ap);
  const previewStyle = {
    background: BG_COLORS[ap.background],
    color: TEXT_COLORS[ap.textColor],
    fontFamily: FONT_STACKS[ap.font],
    fontSize: `${sizeValue}px`,
  };

  return (
    <div className="ae">
      <div className="ae-row">
        <span className="ae-label">{t('appearance.background')}</span>
        <div className="ae-swatches" role="radiogroup" aria-label={t('appearance.background')}>
          {BG_KEYS.map((k) => (
            <button
              key={k}
              className={`ae-swatch${ap.background === k ? ' selected' : ''}`}
              style={{ background: BG_COLORS[k] }}
              title={t(`appearance.bg.${k}`)}
              aria-label={t(`appearance.bg.${k}`)}
              role="radio"
              aria-checked={ap.background === k}
              onClick={() => onChange({ background: k })}
            />
          ))}
        </div>
      </div>

      <div className="ae-row">
        <span className="ae-label">{t('appearance.font')}</span>
        <div className="ae-fonts" role="radiogroup" aria-label={t('appearance.font')}>
          {FONT_KEYS.map((k) => (
            <button
              key={k}
              className={`ae-font${ap.font === k ? ' selected' : ''}`}
              style={{ fontFamily: FONT_STACKS[k] }}
              role="radio"
              aria-checked={ap.font === k}
              onClick={() =>
                onChange(k === 'pixel' ? { font: k, fontSize: snapPixelFontSize(ap.fontSize) } : { font: k })
              }
            >
              {t(`appearance.font.${k}`)} · {t('appearance.fontSample')}
            </button>
          ))}
        </div>
      </div>

      <div className="ae-row">
        <span className="ae-label">{t('appearance.textColor')}</span>
        <div className="ae-swatches" role="radiogroup" aria-label={t('appearance.textColor')}>
          {TEXT_KEYS.map((k) => (
            <button
              key={k}
              className={`ae-swatch${ap.textColor === k ? ' selected' : ''}`}
              style={{ background: TEXT_COLORS[k] }}
              title={t(`appearance.color.${k}`)}
              aria-label={t(`appearance.color.${k}`)}
              role="radio"
              aria-checked={ap.textColor === k}
              onClick={() => onChange({ textColor: k })}
            />
          ))}
        </div>
      </div>

      <div className="ae-row" style={{ alignItems: 'center' }}>
        <span className="ae-label" style={{ paddingTop: 0 }}>
          {t('appearance.fontSize')}
        </span>
        <div className="ae-slider-row">
          {pixel ? (
            <input
              className="ae-slider"
              type="range"
              min={24}
              max={48}
              step={12}
              value={sizeValue}
              aria-label={t('appearance.fontSize')}
              onChange={(e) => onChange({ fontSize: snapPixelFontSize(Number(e.target.value)) })}
            />
          ) : (
            <input
              className="ae-slider"
              type="range"
              min={14}
              max={48}
              step={1}
              value={Math.min(48, Math.max(14, ap.fontSize))}
              aria-label={t('appearance.fontSize')}
              onChange={(e) => onChange({ fontSize: Number(e.target.value) })}
            />
          )}
          <span className="ae-size-val">{sizeValue}px</span>
        </div>
      </div>

      <div className="ae-preview" style={previewStyle}>
        <p>{t('appearance.previewLine1')}</p>
        <p>{t('appearance.previewLine2')}</p>
      </div>

      {pixel && <div className="ae-note">{t('appearance.pixelSnapNote')}</div>}

      {low && (
        <div className="ae-warn" role="status">
          <span className="grow">{t('appearance.lowContrast')}</span>
          <button className="btn small primary" onClick={() => onChange({ textColor: bestTextColor(ap.background) })}>
            {t('appearance.fixContrast')}
          </button>
        </div>
      )}
    </div>
  );
}
