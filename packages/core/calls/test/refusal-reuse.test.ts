// RFD-AI-AGENT-REFUSAL-REUSE: подстановка готовых итогов дня в ленту анализа отказа (чистые функции, без БД).
import { describe, expect, it } from 'vitest';
import { daySummaryText, formatItem, reuseDaySummaries, timelineText, type DaySummaryRow, type TimelineItem } from '../src/index.ts';

const at = (iso: string) => new Date(iso);
const msg = (id: string, iso: string, text: string): TimelineItem => ({ id, at: at(iso), source: 'wazzup', channel: 'whatsapp', direction: 'in', author: 'client', text });
const row = (over: Partial<DaySummaryRow>): DaySummaryRow => ({ id: 1, accountId: 1, leadId: 10, contactId: null, day: '2026-10-20', business: true, summary: { summary: 'Клиент выбрал Термо-3.', agreements: ['Замер в среду'], nextStep: 'Менеджер едет на замер.', managerScore: 8, managerComment: 'Быстро.', counts: { calls: 1, messages: 2, emails: 0, notes: 0 }, totalCallDuration: 185, sourceIds: [], speakers: [] }, callIds: [], itemIds: ['wz:1', 'wz:2'], counts: { calls: 1, messages: 2, emails: 0, notes: 0 }, callsCount: 1, totalDurationSec: 185, noteId: null, noteEntity: null, noteText: null, provider: null, model: null, cost: null, createdAt: at('2026-10-20T18:00:00Z'), ...over });

describe('итоги дня вместо полной ленты', () => {
  const items = [msg('wz:1', '2026-10-20T08:00:00Z', 'Нужна дверь'), msg('wz:2', '2026-10-20T09:00:00Z', 'Термо-3 подойдёт'), msg('wz:3', '2026-10-20T20:00:00Z', 'Ещё вопрос после итога'), msg('wz:4', '2026-10-21T08:00:00Z', 'Дорого')];

  it('заменяются только записи, вошедшие в итог; общение того же дня после итога и другие дни — полностью; порядок по времени', () => {
    const r = reuseDaySummaries(items, [row({})]);
    expect(r).toMatchObject({ daysSummarized: 1, replaced: 2, summaryIds: [1] });
    expect(r.items.map((i) => i.id)).toEqual(['day:1', 'wz:3', 'wz:4']);
    expect(r.items[0]).toMatchObject({ source: 'day_summary', day: '2026-10-20', daySummaryId: 1, at: at('2026-10-20T08:00:00Z') });
    expect(formatItem(r.items[0]!)).toBe('20.10.2026 Итог дня (сжато, составлен ранее по полной ленте этого дня) [day:1]:\nзвонков 1 (3:05), сообщений 2\nИтог: Клиент выбрал Термо-3.\nДоговорённости: Замер в среду\nСледующий шаг: Менеджер едет на замер.\nОценка менеджера за день: 8/10 — Быстро.');
  });

  it('пустой итог или итог без списка записей не подставляется; итог без делового общения — одной строкой', () => {
    expect(reuseDaySummaries(items, [row({ summary: { ...row({}).summary, summary: '  ' } })]).daysSummarized).toBe(0);
    expect(reuseDaySummaries(items, [row({ itemIds: [] })]).daysSummarized).toBe(0);
    expect(reuseDaySummaries(items, [row({ itemIds: ['wz:99'] })]).daysSummarized).toBe(0); // записей итога в ленте нет
    expect(daySummaryText(row({ business: false, summary: { ...row({}).summary, summary: 'ошиблись номером' } }))).toBe('звонков 1 (3:05), сообщений 2. Делового общения нет: ошиблись номером');
  });

  it('длинная история: сначала убираются старые сообщения, сжатые итоги дней — последними, звонки не трогаются', () => {
    const call: TimelineItem = { id: 'call:7', at: at('2026-10-21T10:00:00Z'), source: 'call', direction: 'in', author: 'client', text: 'x'.repeat(300), durationSec: 60, callId: 7, transcript: { provider: 'speechkit', mode: 'async', model: 'general', text: 'x'.repeat(300), segments: [{ speaker: '1', startMs: 0, endMs: 1000, text: 'x'.repeat(300) }], durationSec: 60, speakers: 1, cost: { rub: 0, usd: 0 }, startedAt: '', finishedAt: '' } };
    const r = reuseDaySummaries([...items, call], [row({})]);
    const day = r.items.find((i) => i.id === 'day:1')!;
    const keep = timelineText([day, call]).text.length;
    const t = timelineText(r.items, keep);
    expect(t.used.map((i) => i.id)).toEqual(['day:1', 'call:7']);
    expect(t.truncated).toEqual(['старые сообщения не вошли (2)']);
    const tight = timelineText(r.items, timelineText([call]).text.length);
    expect(tight.used.map((i) => i.id)).toEqual(['call:7']);
    expect(tight.truncated).toEqual(['старые сообщения не вошли (3)']);
  });
});
