import { t } from '../core/i18n';
import type { BackgroundKey, FontKey, Settings, TextColorKey } from '../core/storage/schema';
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
} from '../shared/appearance';
import { CloseIcon } from '../shared/components/Icons';

interface Props {
  appearance: Settings['appearance'];
  showTimestamps: boolean;
  onToggleTimestamps: (v: boolean) => void;
  onChange: (patch: Partial<Settings['appearance']>) => void;
  onClose: () => void;
}

const BG_KEYS: BackgroundKey[] = APPEARANCE_BACKGROUNDS;
const FONT_KEYS: FontKey[] = APPEARANCE_FONTS;
const TEXT_KEYS: TextColorKey[] = ['black', 'white'];

export function AppearancePanel({ appearance, showTimestamps, onToggleTimestamps, onChange, onClose }: Props) {
  const ap = appearance;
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
    <div className="sp-pop ap" role="dialog" aria-label={t('appearance.title')}>
      <div className="ap-head">
        <span>{t('appearance.title')}</span>
        <button className="btn ghost small" onClick={onClose} aria-label={t('common.close')}>
          <CloseIcon size={16} />
        </button>
      </div>

      <div className="ap-row">
        <span className="ap-label">{t('appearance.background')}</span>
        <div className="ap-swatches" role="radiogroup" aria-label={t('appearance.background')}>
          {BG_KEYS.map((k) => (
            <button
              key={k}
              className={`ap-swatch${ap.background === k ? ' selected' : ''}`}
              style={{ background: BG_COLORS[k] }}
              title={t(`appearance.bg.${k}`)}
              aria-label={t(`appearance.bg.${k}`)}
              aria-checked={ap.background === k}
              role="radio"
              onClick={() => onChange({ background: k })}
            />
          ))}
        </div>
      </div>

      <div className="ap-row" style={{ alignItems: 'flex-start' }}>
        <span className="ap-label" style={{ paddingTop: 6 }}>
          {t('appearance.font')}
        </span>
        <div className="ap-fonts" role="radiogroup" aria-label={t('appearance.font')}>
          {FONT_KEYS.map((k) => (
            <button
              key={k}
              className={`ap-font${ap.font === k ? ' selected' : ''}`}
              style={{ fontFamily: FONT_STACKS[k] }}
              role="radio"
              aria-checked={ap.font === k}
              onClick={() =>
                onChange(
                  k === 'pixel'
                    ? { font: k, fontSize: snapPixelFontSize(ap.fontSize) }
                    : { font: k },
                )
              }
            >
              {t(`appearance.font.${k}`)} · {t('appearance.fontSample')}
            </button>
          ))}
        </div>
      </div>

      <div className="ap-row">
        <span className="ap-label">{t('appearance.textColor')}</span>
        <div className="ap-swatches" role="radiogroup" aria-label={t('appearance.textColor')}>
          {TEXT_KEYS.map((k) => (
            <button
              key={k}
              className={`ap-swatch${ap.textColor === k ? ' selected' : ''}`}
              style={{ background: TEXT_COLORS[k] }}
              title={t(`appearance.color.${k}`)}
              aria-label={t(`appearance.color.${k}`)}
              aria-checked={ap.textColor === k}
              role="radio"
              onClick={() => onChange({ textColor: k })}
            />
          ))}
        </div>
      </div>

      <div className="ap-row">
        <span className="ap-label">{t('appearance.fontSize')}</span>
        {pixel ? (
          <input
            className="ap-slider"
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
            className="ap-slider"
            type="range"
            min={14}
            max={48}
            step={1}
            value={Math.min(48, Math.max(14, ap.fontSize))}
            aria-label={t('appearance.fontSize')}
            onChange={(e) => onChange({ fontSize: Number(e.target.value) })}
          />
        )}
        <span className="ap-size-val">{sizeValue}px</span>
      </div>

      <div className="ap-preview" style={previewStyle} aria-live="polite">
        <p>{t('appearance.previewLine1')}</p>
        <p>{t('appearance.previewLine2')}</p>
      </div>

      <div className="ap-row ap-ts-row">
        <span className="ap-label">{t('appearance.timestamps')}</span>
        <button
          className="switch ap-switch"
          role="switch"
          aria-checked={showTimestamps}
          aria-label={t('appearance.timestamps')}
          onClick={() => onToggleTimestamps(!showTimestamps)}
        />
        <span className="ap-ts-note">{t('appearance.timestampsNote')}</span>
      </div>

      {pixel && <div style={{ fontSize: 11, color: 'var(--page-fg-soft)' }}>{t('appearance.pixelSnapNote')}</div>}

      {low && (
        <div className="ap-warn" role="status">
          <span className="grow">{t('appearance.lowContrast')}</span>
          <button
            className="btn small primary"
            onClick={() => onChange({ textColor: bestTextColor(ap.background) })}
          >
            {t('appearance.fixContrast')}
          </button>
        </div>
      )}
    </div>
  );
}
