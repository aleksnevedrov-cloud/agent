// RFD-AI-AGENT-CALL-SCORECARD-STEPS, п. 8.1: sourceIds от модели в разном виде («[call:7763]», «7763») принимаются; неизвестные
// отбрасываются с пометкой, а не валят итог; ответ не о той ленте (все id неизвестны) — повтор, после двух неудач — ошибка.
import type { LlmGateway, RoutedResponse } from '@core/llm';
import { describe, expect, it } from 'vitest';
import { analyzeDay, DaySummaryInvalidError, normalizeSourceIds } from '../src/index.ts';

const answer = (sourceIds: unknown[]) => JSON.stringify({ summary: 'Согласован замер.', agreements: [], nextStep: '', managerScore: 7, managerComment: 'ок', counts: { calls: 1, messages: 0, emails: 0, notes: 0 }, totalCallDuration: 46, sourceIds, speakers: [{ callId: 7763, tag: '1', role: 'manager' }] });

function llmOf(texts: string[]) {
  const asked: string[] = [];
  const llm: LlmGateway = {
    async chat(req, r) {
      asked.push(String(req.messages[0]?.content ?? ''));
      const text = texts.shift() ?? answer([]);
      return { text, toolCalls: [], stopReason: 'end', usage: { inputTokens: 100, outputTokens: 50, cachedInputTokens: 0, cacheWriteTokens: 0 }, provider: r.primary.provider, model: r.primary.model, assistantMessage: { role: 'assistant', content: text }, latencyMs: 1, fallbackUsed: false, requested: r.primary, attempts: [] } as unknown as RoutedResponse;
    },
    providers: async () => ['openai'],
    provider: async () => null,
  };
  return { llm, asked };
}
const route = { primary: { provider: 'openai' as const, model: 'gpt-5.2' }, fallback: null };
const input = { timeline: '16:06 Звонок исх. (0:46) [call:7763]: …', ids: ['call:7763', 'wz:a1', 'note:7763'], counts: { calls: 1, messages: 1, emails: 0, notes: 1, totalCallDuration: 46 }, dateLabel: '28.12.2026' };

describe('sourceIds итога дня', () => {
  it('нормализация: скобки, пробелы, голый номер (предпочтение звонку), дубли; неизвестные — отдельно', () => {
    const known = new Set(input.ids);
    expect(normalizeSourceIds(['[call:7763]', '7763', ' call:7763 ', 'wz:a1', '[wz:a1]', 'mail:9', '[999]'], known)).toEqual({ ids: ['call:7763', 'wz:a1'], unknown: ['mail:9', '[999]'] });
    expect(normalizeSourceIds([], known)).toEqual({ ids: [], unknown: [] });
  });

  it('ответ «[call:7763]» принимается с первой попытки; частично неизвестные id отброшены с пометкой, итог построен', async () => {
    const a = llmOf([answer(['[call:7763]', 'mail:999'])]);
    const r = await analyzeDay(a.llm, route, input);
    expect(a.asked).toHaveLength(1);
    expect(r.summary.sourceIds).toEqual(['call:7763']);
    expect(r.unknownSourceIds).toEqual(['mail:999']);
    expect(r.attempts).toBe(1);
    const b = llmOf([answer(['7763', 'wz:a1'])]);
    expect((await analyzeDay(b.llm, route, input)).summary.sourceIds).toEqual(['call:7763', 'wz:a1']);
  });

  it('все id неизвестны — повтор с подсказкой; со второй попытки принято; дважды не принято — DaySummaryInvalidError (итог уходит на повтор, не теряется)', async () => {
    const a = llmOf([answer(['mail:1']), answer(['[call:7763]'])]);
    const r = await analyzeDay(a.llm, route, input);
    expect(r.attempts).toBe(2);
    expect(a.asked[1]).toContain('неизвестные id записей: mail:1');
    expect(r.summary.sourceIds).toEqual(['call:7763']);
    const b = llmOf([answer(['x:1']), answer(['y:2'])]);
    await expect(analyzeDay(b.llm, route, input)).rejects.toThrow(DaySummaryInvalidError);
  });
});
