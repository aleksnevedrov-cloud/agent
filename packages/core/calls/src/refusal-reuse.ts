import { mmss } from './day-analyze.ts';
import type { TimelineItem } from './day-timeline.ts';
import type { DaySummaryRow } from './repo.ts';

/**
 * RFD-AI-AGENT-REFUSAL-REUSE (10.12.2026), п. 4.2: дни, по которым уже есть итог дня, уходят в модель сжатым итогом вместо
 * полной ленты. Заменяются только те записи, которые в итог дня вошли (item_ids): общение того же дня после итога остаётся
 * полной лентой. Итог без текста (пустой summary) — не используется, его день идёт полной лентой.
 */

export interface ReuseResult {
  items: TimelineItem[];
  /** Сколько итогов дня подставлено и сколько записей ленты они заменили. */
  daysSummarized: number;
  replaced: number;
  summaryIds: number[];
}

const dayLabel = (day: string): string => day.split('-').reverse().join('.');

/** Текст итога дня для ленты: как в примечании, без заголовка. */
export function daySummaryText(row: DaySummaryRow): string {
  const s = row.summary;
  const c = row.counts ?? s.counts;
  const parts: string[] = [];
  if (c) {
    if (c.calls) parts.push(`звонков ${c.calls} (${mmss(s.totalCallDuration ?? 0)})`);
    if (c.messages) parts.push(`сообщений ${c.messages}`);
    if (c.emails) parts.push(`писем ${c.emails}`);
    if (c.notes) parts.push(`примечаний ${c.notes}`);
  }
  const agreements = (s.agreements ?? []).map((x) => x.trim()).filter(Boolean);
  if (!row.business) return `${parts.length ? `${parts.join(', ')}. ` : ''}Делового общения нет: ${s.summary.trim()}`;
  return [
    parts.length ? parts.join(', ') : '',
    `Итог: ${s.summary.trim()}`,
    `Договорённости: ${agreements.length ? agreements.join('; ') : 'нет'}`,
    `Следующий шаг: ${(s.nextStep ?? '').trim() || 'не определён'}`,
    `Оценка менеджера за день: ${s.managerScore}/10 — ${(s.managerComment ?? '').trim() || '—'}`,
  ]
    .filter(Boolean)
    .join('\n');
}

/** Итог годится для подстановки: есть текст итога и список записей, которые он покрывает. */
export const usableDaySummary = (row: DaySummaryRow): boolean => Boolean(row.summary && typeof row.summary.summary === 'string' && row.summary.summary.trim() && Array.isArray(row.itemIds) && row.itemIds.length);

export function reuseDaySummaries(items: TimelineItem[], summaries: DaySummaryRow[]): ReuseResult {
  let current = [...items];
  const summaryIds: number[] = [];
  let replaced = 0;
  for (const row of [...summaries].sort((a, b) => a.day.localeCompare(b.day) || a.id - b.id)) {
    if (!usableDaySummary(row)) continue;
    const covered = new Set(row.itemIds);
    const hit = current.filter((it) => covered.has(it.id));
    const first = hit[0];
    if (!first) continue;
    const at = hit.reduce((min, it) => (it.at < min ? it.at : min), first.at);
    current = current.filter((it) => !covered.has(it.id));
    current.push({ id: `day:${row.id}`, at, source: 'day_summary', direction: 'out', author: 'manager', text: daySummaryText(row), day: row.day, daySummaryId: row.id });
    summaryIds.push(row.id);
    replaced += hit.length;
  }
  current.sort((a, b) => a.at.getTime() - b.at.getTime() || a.id.localeCompare(b.id));
  return { items: current, daysSummarized: summaryIds.length, replaced, summaryIds };
}

/** Подпись сжатого дня в ленте. */
export const daySummaryLabel = (day: string | undefined): string => `Итог дня за ${day ? dayLabel(day) : '—'} (сжато, составлен ранее по полной ленте этого дня)`;
