import type { ReactNode } from 'react';
import { t } from '../core/i18n';
import type { SummaryProgress, SummaryResult, SummaryScenarioId, SummaryTemplateId } from '../core/summary/types';
import { SUMMARY_SCENARIOS, SUMMARY_TEMPLATES } from '../core/summary/types';
import { displayClock } from '../core/summary/prompt';

export interface SummaryPanelProps {
  data: SummaryResult | null;
  busy: boolean;
  progress: SummaryProgress | null;
  error: string | null;
  template: SummaryTemplateId;
  scenario: SummaryScenarioId;
  showTimeline: boolean;
  exportTimeline: boolean;
  providerName: string;
  hasLines: boolean;
  onBack: () => void;
  onGenerate: () => void;
  onTemplateChange: (v: SummaryTemplateId) => void;
  onScenarioChange: (v: SummaryScenarioId) => void;
  onToggleTimeline: (v: boolean) => void;
  onToggleExportTimeline: (v: boolean) => void;
  onCopy: () => void;
  onExport: (mode: 'txt' | 'md') => void;
  onOpenSettings: () => void;
}

function progressLabel(p: SummaryProgress | null): string {
  if (!p) return t('summary.busy');
  if (p.phase === 'wait') return t('summary.waiting', { sec: p.waitSec ?? 0 });
  if (p.phase === 'reduce') return t('summary.reducing');
  const total = Math.max(1, p.total - 1);
  return t('summary.progress', { done: Math.min(p.done, total), total });
}

export function SummaryPanel(props: SummaryPanelProps): ReactNode {
  const { data, busy, progress, error, template, scenario, showTimeline, exportTimeline } = props;

  return (
    <div className="sm-view" aria-label={t('summary.title')}>
      <div className="sm-toolbar">
        <button className="sp-text-btn" onClick={props.onBack}>
          ← {t('summary.back')}
        </button>
        <span className="sm-spacer" />
        <button className="sp-text-btn primary" disabled={busy || !props.hasLines} onClick={props.onGenerate}>
          {busy ? t('summary.busy') : data ? t('summary.regenerate') : t('summary.generate')}
        </button>
      </div>

      <div className="sm-opts">
        <label className="sm-opt">
          <span>{t('summary.template')}</span>
          <select
            className="sm-select"
            value={template}
            aria-label={t('summary.template')}
            onChange={(e) => props.onTemplateChange(e.target.value as SummaryTemplateId)}
          >
            {SUMMARY_TEMPLATES.map((id) => (
              <option key={id} value={id}>
                {t(`summary.tpl.${id}`)}
              </option>
            ))}
          </select>
        </label>
        <label className="sm-opt">
          <span>{t('summary.scenario')}</span>
          <select
            className="sm-select"
            value={scenario}
            aria-label={t('summary.scenario')}
            onChange={(e) => props.onScenarioChange(e.target.value as SummaryScenarioId)}
          >
            {SUMMARY_SCENARIOS.map((id) => (
              <option key={id} value={id}>
                {t(`summary.scn.${id}`)}
              </option>
            ))}
          </select>
        </label>
        <label className="sm-check">
          <input type="checkbox" checked={showTimeline} onChange={(e) => props.onToggleTimeline(e.target.checked)} />
          <span>{t('summary.showTimeline')}</span>
        </label>
      </div>

      <div className="sm-body">
        {busy && (
          <div className="sm-busy" role="status" aria-live="polite">
            <div className="sm-loadbar" />
            <span>{progressLabel(progress)}</span>
          </div>
        )}

        {!busy && error && (
          <div className="sm-error" role="alert">
            <p>{t('summary.failed', { message: error })}</p>
            <div className="sm-error-actions">
              <button className="sp-text-btn primary" onClick={props.onGenerate} disabled={!props.hasLines}>
                {t('common.retry')}
              </button>
              <button className="sp-text-btn" onClick={props.onOpenSettings}>
                {t('common.goSettings')}
              </button>
            </div>
          </div>
        )}

        {!busy && !error && !data && (
          <div className="sm-empty">
            <p>{props.hasLines ? t('summary.generate') : t('summary.empty')}</p>
            {props.hasLines && (
              <button className="sp-text-btn primary" onClick={props.onGenerate}>
                {t('summary.generate')}
              </button>
            )}
          </div>
        )}

        {!busy && data && (
          <>
            <div className="sm-head">
              <h3 className="sm-title">{data.title}</h3>
              {data.tldr && <p className="sm-tldr">{data.tldr}</p>}
              {data.verdict?.level && (
                <p className={`sm-verdict lv-${data.verdict.level}`}>
                  <span className="sm-badge">{t(`summary.verdict.${data.verdict.level}`)}</span>
                  {data.verdict.reason && <span>{data.verdict.reason}</span>}
                </p>
              )}
            </div>

            <section className="sm-section">
              <h4>{t('summary.blocks')}</h4>
              {data.blocks.map((b, i) => (
                <div key={`${b.start}-${i}`} className={`sm-block${b.keep === 'empty' ? ' empty' : ''}`}>
                  {showTimeline && b.start && (
                    <span className="sm-time">[{displayClock(b.start)}{b.end && b.end !== b.start ? `-${displayClock(b.end)}` : ''}]</span>
                  )}
                  <span className="sm-topic">{b.topic}</span>
                  <span className="sm-gist">{b.keep === 'empty' ? b.gist || t('summary.emptyBlock') : b.gist}</span>
                </div>
              ))}
            </section>

            {data.key_facts.length > 0 && (
              <section className="sm-section">
                <h4>{t('summary.keyFacts')}</h4>
                <ul className="sm-facts">
                  {data.key_facts.map((f, i) => (
                    <li key={i}>
                      <span className="sm-fact-type">{f.type}</span>
                      {f.text}
                    </li>
                  ))}
                </ul>
              </section>
            )}

            {data.chapters.length > 0 && (
              <section className="sm-section">
                <h4>{t('summary.chapters')}</h4>
                <ul className="sm-chapters">
                  {data.chapters.map((c, i) => (
                    <li key={i}>
                      {showTimeline && c.start && <span className="sm-time">[{displayClock(c.start)}]</span>}
                      {c.title}
                    </li>
                  ))}
                </ul>
              </section>
            )}

            <div className="sm-actions">
              <label className="sm-check">
                <input
                  type="checkbox"
                  checked={exportTimeline}
                  onChange={(e) => props.onToggleExportTimeline(e.target.checked)}
                />
                <span>{t('summary.exportTimeline')}</span>
              </label>
              <div className="sm-action-btns">
                <button className="sp-text-btn" onClick={props.onCopy}>
                  {t('summary.copy')}
                </button>
                <button className="sp-text-btn" onClick={() => props.onExport('txt')}>
                  {t('summary.exportTxt')}
                </button>
                <button className="sp-text-btn" onClick={() => props.onExport('md')}>
                  {t('summary.exportMd')}
                </button>
              </div>
            </div>
            <p className="sm-provider">{t('summary.providerLabel', { name: props.providerName })}</p>
          </>
        )}
      </div>
    </div>
  );
}
