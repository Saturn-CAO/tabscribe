// 摘要 prompt：map（逐块压缩）+ reduce（合并成稿）；以及模型输出解析、覆盖率校验。
// 规则来源：docs/01 §5.8（FR-71 ~ FR-74）。任何模板/场景都必须满足：
//   1) 按时间逐段都有产出，不得跳过或丢弃话题；无信息量段也要输出（keep=empty）
//   2) 时间戳只能来自字幕内部时间，禁止模型推算/编造
//   3) 只依据字幕，不得补充背景知识或评价内容

import { formatClock } from '../export/format';
import type {
  SummaryBlock,
  SummaryChapter,
  SummaryFact,
  SummaryKeep,
  SummaryResult,
  SummaryScenarioId,
  SummaryTemplateId,
  SummaryVerdict,
  VerdictLevel,
} from './types';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

const SCENARIO_HINTS: Record<SummaryScenarioId, string> = {
  auto: '通用内容：按话题与结论压缩即可。',
  lesson: '课程/讲座：留意知识框架、定义、步骤、例子、易错点与布置的作业/截止时间。',
  meeting: '会议/访谈：留意议题、各方观点、结论、待办事项（谁做什么、何时前）。',
  film: '影视/剧情：留意人物、情节发展、关键转折与结局（可含剧透）。',
  podcast: '播客/闲聊：留意话题脉络、观点、提及的人/书/工具等资源。',
  news: '新闻/评论：留意事件时间地点人物、背景、各方立场与数字。',
};

const TEMPLATE_HINTS: Record<SummaryTemplateId, string> = {
  overview: '标准速览：标题 + 一句话主旨 + 结论 + 逐段时间轴 + 关键信息。',
  verdict: '重点回答「值不值得看」：verdict.reason 要给出具体理由（哪一段/哪个话题与读者相关、哪段可以跳过）。',
  outline: '重点写成大纲：blocks 的 topic 凝练成小标题，chapters 给全（3~8 个），方便定位回看。',
  denoise: '先剔除噪音：闲聊、寒暄、重复、拖时长的内容一律标 keep=empty 并在 gist 写明“无新信息（原因）”；只把真正的信息点标 keep=point。',
};

const MAP_SYSTEM = `你是长视频字幕压缩助手。用户在长时间视频里最怕漏掉重要信息，但也不想看废话。
输入是该视频某一时间段的字幕，每句前有 [mm:ss]（来自音频的真实时间）。
只输出严格合法的 JSON 对象，不要 markdown 代码块、不要任何解释文字。

输出格式：
{"blocks":[{"start":"mm:ss","end":"mm:ss","topic":"≤10字主题词","gist":"≤40字","keep":"point|empty","facts":["…"]}]}

规则：
1. 按话题切分条目，条目时间覆盖本段全部时间，不得跳段，不得合并不同话题。
2. gist 用名词短语/电报体，去掉口语、寒暄、重复、语气词与套话（如“那么接下来我们来看一下”）。
3. 没有信息量的段落也必须输出一条（闲聊、拖时长、纯重复）：keep 写 "empty"，gist 写“无新信息”（可加原因）。
4. 数字、金额、人名、公司名、日期、期限、承诺必须原样保留在 facts 数组中，不得四舍五入、不得改写。
5. start/end 只能使用输入中出现过的或紧邻该句的真实时间，禁止推算和编造；每条的 start ≤ end。
6. 只依据字幕内容，不得补充字幕外的背景知识，不得评价内容好坏。
7. 同一句话重复出现只保留一次，取最早时间。`;

const REDUCE_SYSTEM = `你是长视频速览助手，要把分段压缩结果合并成一份完整摘要。用户没时间看原视频，需要“样样俱到但条条精简”。
只输出严格合法的 JSON 对象，不要 markdown 代码块、不要任何解释文字。

规则：
1. 不得删除任何主题：输入里的每个 topic 要么独立保留，要么明确并入某条，只允许合并完全重复的条目。某条输入主题在输出中消失即视为失败。
2. 条目按时间排序，保留每条的 start/end，时间只能沿用输入里的值，不得改动或编造。
3. 关键信息最容易漏：把所有输入条目的 facts 汇总去重进 key_facts，禁止丢弃任何输入里出现过的数字/人名/期限/承诺。
4. 去掉“老师/作者提到/本文”这类主语，用名词短语；禁止评价性形容词。
5. 不得新增输入中没有的事实；确实没有的字段写空字符串或空数组。
6. 输出字段如下（全部必填）：
{"title":"≤20字","tldr":"≤80字，到底讲了什么",
 "verdict":{"level":"watch|skim|skip","reason":"≤30字"},
 "blocks":[{"start":"mm:ss","end":"mm:ss","topic":"…","gist":"…","keep":"point|empty"}],
 "chapters":[{"start":"mm:ss","title":"≤12字"}],
 "key_facts":[{"type":"数字|人名|时间|承诺|其他","text":"…"}]}`;

export function buildMapMessages(
  chunkText: string,
  scenario: SummaryScenarioId = 'auto',
  template: SummaryTemplateId = 'overview',
): ChatMessage[] {
  const hint = `${SCENARIO_HINTS[scenario] ?? SCENARIO_HINTS.auto}\n${TEMPLATE_HINTS[template] ?? TEMPLATE_HINTS.overview}`;
  return [
    { role: 'system', content: MAP_SYSTEM },
    { role: 'user', content: `场景提示：${hint}\n\n字幕片段：\n${chunkText}` },
  ];
}

export function buildReduceMessages(
  mapBlocks: SummaryBlock[],
  scenario: SummaryScenarioId = 'auto',
  template: SummaryTemplateId = 'overview',
  extraNote?: string,
): ChatMessage[] {
  const payload = JSON.stringify({ blocks: mapBlocks });
  const hint = `${SCENARIO_HINTS[scenario] ?? SCENARIO_HINTS.auto}\n${TEMPLATE_HINTS[template] ?? TEMPLATE_HINTS.overview}`;
  const note = extraNote ? `\n\n${extraNote}` : '';
  return [
    { role: 'system', content: REDUCE_SYSTEM },
    { role: 'user', content: `场景提示：${hint}${note}\n\n分段压缩结果：\n${payload}` },
  ];
}

/** 重试时追加的提示：明确列出被漏掉的主题。 */
export function buildCoverageNote(missing: SummaryBlock[]): string {
  const list = missing.map((b) => `${b.start} ${b.topic}`).join('、');
  return `上一次输出漏掉了以下输入主题，本次必须全部保留（可合并进同主题条目，但不得消失）：${list}。`;
}

/** 解析失败重试时追加的提示：上次不是合法 JSON（常见于免费模型输出超长被截断），本次要求纯 JSON 且更精简。 */
export function buildJsonRetryNote(): string {
  return (
    '注意：上一次输出不是合法 JSON（多为输出过长被截断，或夹带了说明文字/代码块）。' +
    '本次只输出一个合法 JSON 对象，不要代码块、不要解释；尽量精简：' +
    'topic ≤ 8 字、gist ≤ 25 字、chapters 最多 5 个、key_facts 合并去重后最多 12 条。'
  );
}

// ---------- 解析与校验 ----------

/** 从 start（必须是 { 或 [）开始找同类括号配平的结束下标；未配平（截断）返回 -1。 */
function findBalancedEnd(s: string, start: number): number {
  const open = s[start];
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** 把字符串内部的原始换行/制表符等控制字符转义（模型偶尔会在 JSON 字符串里直接换行）。 */
function escapeControlCharsInStrings(s: string): string {
  let out = '';
  let inStr = false;
  let esc = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) {
        out += ch;
        esc = false;
        continue;
      }
      if (ch === '\\') {
        out += ch;
        esc = true;
        continue;
      }
      if (ch === '"') {
        out += ch;
        inStr = false;
        continue;
      }
      const code = ch.charCodeAt(0);
      if (code < 0x20) {
        out += ch === '\n' ? '\\n' : ch === '\r' ? '\\r' : ch === '\t' ? '\\t' : ' ';
        continue;
      }
      out += ch;
      continue;
    }
    if (ch === '"') inStr = true;
    out += ch;
  }
  return out;
}

/** 给被截断的 JSON 补上未闭合的引号与括号（不修改已有内容）。 */
function closeJsonTail(s: string): string {
  const stack: string[] = [];
  let inStr = false;
  let esc = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') stack.push('}');
    else if (ch === '[') stack.push(']');
    else if (ch === '}' || ch === ']') stack.pop();
  }
  let out = s;
  if (inStr) {
    if (esc) out = out.slice(0, -1); // 末尾是未完成的转义符，先丢掉
    out += '"';
  }
  out = out.replace(/[,:\s]+$/, ''); // 去掉悬空的逗号/冒号
  while (stack.length) out += stack.pop();
  return out;
}

/** 字符串外部（结构性位置）的最后一个逗号下标；没有返回 -1。 */
function lastStructuralComma(s: string): number {
  let inStr = false;
  let esc = false;
  let last = -1;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === ',') last = i;
  }
  return last;
}

/** 截断/残缺 JSON 修复：先尝试补全括号，失败则回退到上一个结构逗号处再补全，直到可解析。 */
function repairJson(s: string): unknown {
  let cur = s;
  for (let k = 0; k < 80 && cur.length > 1; k++) {
    for (const tail of [closeJsonTail(cur), escapeControlCharsInStrings(closeJsonTail(cur))]) {
      try {
        return JSON.parse(tail);
      } catch {
        /* 继续回退 */
      }
    }
    const idx = lastStructuralComma(cur);
    if (idx < 0) return null;
    cur = cur.slice(0, idx);
  }
  return null;
}

/** 宽松解析一段 JSON 文本：容忍尾随逗号、字符串内裸换行、中文引号；仍失败则按截断修复。 */
function parseLoose(body: string): unknown {
  const base = body.replace(/,\s*([}\]])/g, '$1');
  const tries = [
    body,
    base,
    escapeControlCharsInStrings(body),
    escapeControlCharsInStrings(base),
    body.replace(/[“”„‟]/g, '"'),
    base.replace(/[“”„‟]/g, '"'),
  ];
  for (const t of tries) {
    try {
      return JSON.parse(t);
    } catch {
      /* 下一种 */
    }
  }
  return repairJson(base);
}

/**
 * 从模型输出中按顺序提取满足 accept 的 JSON 值。
 * 容忍：代码块围栏、前后说明文字、尾随逗号、字符串内裸换行、中文引号、以及输出被截断（补全括号并回退到上一条完整记录）。
 */
export function extractJsonBy(text: string, accept: (v: unknown) => boolean = () => true): unknown {
  if (!text) return null;
  const raw = text.replace(/^\uFEFF/, '').trim();
  const attempts: string[] = [];
  // 1) 代码块围栏里的内容优先
  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
  let m: RegExpExecArray | null;
  while ((m = fenceRe.exec(raw))) {
    const inner = m[1].trim();
    if (inner) attempts.push(inner);
  }
  // 2) 去掉围栏标记后的全文
  const stripped = raw.replace(/```(?:json)?/gi, '').trim();
  if (stripped) attempts.push(stripped);

  for (const a of attempts) {
    const whole = parseLoose(a);
    if (whole !== null && whole !== undefined && accept(whole)) return whole;
    // 3) 从每个 { / [ 起点尝试：能配平的取配平片段，配不平（截断）则修复
    for (let i = 0; i < a.length; i++) {
      const ch = a[i];
      if (ch !== '{' && ch !== '[') continue;
      const end = findBalancedEnd(a, i);
      let v: unknown;
      if (end > i) {
        v = parseLoose(a.slice(i, end + 1));
      } else {
        v = repairJson(a.slice(i));
        if (v !== null && v !== undefined && accept(v)) return v;
        break; // 从这里起已被截断，后面的起点都是嵌套片段，无需重复尝试
      }
      if (v !== null && v !== undefined && accept(v)) return v;
    }
  }
  return null;
}

/** 从模型输出中提取 JSON 对象/数组（容忍代码块围栏与前后说明文字）。 */
export function extractJson(text: string): unknown {
  return extractJsonBy(text);
}

function asString(v: unknown, max = 200): string {
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
}

const CLOCK_RE = /^\d{1,3}:\d{2}(:\d{2})?$/;

function asClock(v: unknown, fallback = ''): string {
  const s = asString(v, 10);
  return CLOCK_RE.test(s) ? s : fallback;
}

export function clockToSeconds(clock: string): number {
  const parts = clock.split(':').map((p) => Number(p) || 0);
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return 0;
}

function normalizeBlock(raw: unknown, fallback?: SummaryBlock): SummaryBlock | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const gist = asString(r.gist, 120);
  const topic = asString(r.topic, 30);
  if (!gist && !topic) return null;
  const keepRaw = asString(r.keep, 10).toLowerCase();
  const keep: SummaryKeep = keepRaw === 'empty' ? 'empty' : 'point';
  const facts = Array.isArray(r.facts)
    ? r.facts.map((f) => asString(f, 120)).filter(Boolean).slice(0, 30)
    : undefined;
  const startFallback = fallback?.start ?? '';
  const endFallback = fallback?.end ?? '';
  let start = asClock(r.start, startFallback);
  let end = asClock(r.end, endFallback);
  if (start && end && clockToSeconds(end) < clockToSeconds(start)) end = start;
  return {
    start,
    end,
    topic: topic || gist.slice(0, 12),
    gist: gist || topic,
    keep,
    ...(facts && facts.length ? { facts } : {}),
  };
}

export function parseMapResponse(text: string): SummaryBlock[] {
  const raw = extractJsonBy(
    text,
    (v) => Array.isArray(v) || (!!v && typeof v === 'object' && Array.isArray((v as { blocks?: unknown }).blocks)),
  );
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as { blocks?: unknown }).blocks)
      ? ((raw as { blocks: unknown[] }).blocks)
      : null;
  if (!list) throw new Error('摘要模型返回的内容不是合法 JSON');
  const blocks = list.map((b) => normalizeBlock(b)).filter((b): b is SummaryBlock => !!b);
  if (blocks.length === 0) throw new Error('摘要模型没有返回任何条目');
  return blocks;
}

const VERDICT_LEVELS: VerdictLevel[] = ['watch', 'skim', 'skip'];

const SUMMARY_KEYS = ['blocks', 'title', 'tldr', 'verdict', 'chapters', 'key_facts'];

export function parseSummaryResult(
  text: string,
  fallbackBlocks: SummaryBlock[] = [],
): SummaryResult {
  const raw = extractJsonBy(text, (v) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
    const o = v as Record<string, unknown>;
    return SUMMARY_KEYS.some((k) => k in o);
  });
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('摘要模型返回的内容不是合法 JSON');
  }
  const r = raw as Record<string, unknown>;
  const blocksRaw = Array.isArray(r.blocks) ? r.blocks : [];
  const blocks = blocksRaw
    .map((b, i) => normalizeBlock(b, fallbackBlocks[i]))
    .filter((b): b is SummaryBlock => !!b);
  if (blocks.length === 0 && fallbackBlocks.length > 0) blocks.push(...fallbackBlocks);
  if (blocks.length === 0) throw new Error('摘要模型没有返回任何条目');

  const vRaw = (r.verdict ?? {}) as Record<string, unknown>;
  const levelRaw = asString(vRaw.level, 10).toLowerCase();
  const verdict: SummaryVerdict = {
    level: (VERDICT_LEVELS as string[]).includes(levelRaw) ? (levelRaw as VerdictLevel) : 'skim',
    reason: asString(vRaw.reason, 60),
  };

  const chapters: SummaryChapter[] = (Array.isArray(r.chapters) ? r.chapters : [])
    .map((c) => {
      const cr = (c ?? {}) as Record<string, unknown>;
      const title = asString(cr.title, 24);
      if (!title) return null;
      return { start: asClock(cr.start, '00:00'), title };
    })
    .filter((c): c is SummaryChapter => !!c)
    .slice(0, 12);

  const keyFacts: SummaryFact[] = (Array.isArray(r.key_facts) ? r.key_facts : [])
    .map((f) => {
      const fr = (f ?? {}) as Record<string, unknown>;
      const textVal = asString(fr.text, 140);
      if (!textVal) return null;
      return { type: asString(fr.type, 10) || '其他', text: textVal };
    })
    .filter((f): f is SummaryFact => !!f)
    .slice(0, 80);

  const sorted = blocks.slice().sort((a, b) => clockToSeconds(a.start) - clockToSeconds(b.start));
  return {
    title: asString(r.title, 30) || '摘要',
    tldr: asString(r.tldr, 200),
    verdict,
    blocks: sorted,
    chapters,
    key_facts: keyFacts,
  };
}

function normTopic(s: string): string {
  return s
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]/gu, '')
    .trim();
}

/** 找出在输出中消失的输入主题（按包含关系宽松匹配）。 */
export function findMissingTopics(input: SummaryBlock[], output: SummaryBlock[]): SummaryBlock[] {
  const out = output.map((b) => normTopic(b.topic) + '|' + normTopic(b.gist)).filter(Boolean);
  const missing: SummaryBlock[] = [];
  for (const b of input) {
    const t = normTopic(b.topic);
    if (!t) continue;
    const hit = out.some((o) => o.includes(t) || (b.gist && o.includes(normTopic(b.gist))));
    if (!hit) missing.push(b);
  }
  return missing;
}

/** 归一化关键词，用于 facts 去重比较（忽略空白与标点）。 */
function normFact(s: string): string {
  return s.toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '');
}

function guessFactType(text: string): string {
  return /\d/.test(text) ? '数字' : '其他';
}

/** 用输入分段的 facts 补齐 key_facts 里缺失的条目（避免模型合并时丢关键数字/承诺）。没有新增时返回原数组。 */
function backfillKeyFacts(existing: SummaryFact[], input: SummaryBlock[]): SummaryFact[] {
  const out = existing.slice();
  const keys = out.map((f) => normFact(f.text)).filter(Boolean);
  let changed = false;
  for (const b of input) {
    for (const raw of b.facts ?? []) {
      const text = (raw ?? '').trim();
      const key = normFact(text);
      if (!key) continue;
      if (keys.some((k) => k === key || k.includes(key) || key.includes(k))) continue;
      keys.push(key);
      out.push({ type: guessFactType(text), text });
      changed = true;
    }
  }
  return changed ? out.slice(0, 80) : existing;
}

/** 章节缺失时按有信息量的条目生成（均匀抽样，最多 8 个），保证内容仍可按时间定位。 */
export function deriveChapters(blocks: SummaryBlock[]): SummaryChapter[] {
  const points = blocks.filter((b) => b.keep === 'point');
  const src = points.length ? points : blocks;
  const max = 8;
  const step = src.length > max ? Math.ceil(src.length / max) : 1;
  const chapters: SummaryChapter[] = [];
  for (let i = 0; i < src.length && chapters.length < max; i += step) {
    const b = src[i];
    chapters.push({ start: b.start || '00:00', title: (b.topic || b.gist).slice(0, 12) });
  }
  return chapters;
}

/** 合并步骤彻底失败时的兜底：直接用分段压缩结果整理出完整摘要，不浪费已完成的 map 调用。 */
export function buildFallbackResult(input: SummaryBlock[]): SummaryResult {
  const keyFacts = backfillKeyFacts([], input);
  const blocks = input
    .map((b) => ({ start: b.start, end: b.end, topic: b.topic, gist: b.gist, keep: b.keep }))
    .sort((a, b) => clockToSeconds(a.start) - clockToSeconds(b.start));
  const points = blocks.filter((b) => b.keep === 'point');
  const tldr = points
    .map((b) => b.gist)
    .filter(Boolean)
    .slice(0, 3)
    .join('；')
    .slice(0, 180);
  return {
    title: '摘要（按分段结果整理）',
    tldr,
    verdict: { level: 'skim', reason: '合并步骤未返回可用结果，已按分段内容整理，信息未丢失' },
    blocks,
    chapters: deriveChapters(blocks),
    key_facts: keyFacts,
  };
}

/** 兜底：把仍缺失的输入条目补回结果，并用输入 facts 补齐 key_facts（保证“样样俱到”不因模型偷懒/截断而破坏）。 */
export function mergeMissingBlocks(result: SummaryResult, input: SummaryBlock[]): SummaryResult {
  const missing = findMissingTopics(input, result.blocks);
  const blocks = missing.length
    ? result.blocks
        .concat(missing.map((b) => ({ start: b.start, end: b.end, topic: b.topic, gist: b.gist, keep: b.keep })))
        .sort((a, b) => clockToSeconds(a.start) - clockToSeconds(b.start))
    : result.blocks;
  const keyFacts = backfillKeyFacts(result.key_facts, input);
  const chapters = result.chapters.length > 0 ? result.chapters : deriveChapters(blocks);
  if (!missing.length && keyFacts === result.key_facts && chapters === result.chapters) return result;
  return { ...result, blocks, chapters, key_facts: keyFacts };
}

/** 供 UI 显示的时间格式（补零）。 */
export function displayClock(clock: string): string {
  if (!CLOCK_RE.test(clock)) return clock;
  const sec = clockToSeconds(clock);
  return formatClock(sec);
}

export { formatClock };
