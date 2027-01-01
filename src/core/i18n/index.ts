import zhCN from './zh-CN.json';

type Dict = Record<string, string>;
const dict: Dict = zhCN as Dict;

/** 简单文案函数：查 zh-CN.json，支持 {name} 占位。 */
export function t(key: string, vars?: Record<string, string | number>): string {
  let s = dict[key];
  if (s === undefined) {
    if (import.meta.env?.DEV) console.warn('[i18n] missing key:', key);
    s = key;
  }
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      s = s.replace(new RegExp(`\\{${k}\\}`, 'g'), String(v));
    }
  }
  return s;
}

export function languageLabel(code: string): string {
  return t(`lang.${code}`) === `lang.${code}` ? code : t(`lang.${code}`);
}
