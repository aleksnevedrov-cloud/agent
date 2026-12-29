// RFD-AI-AGENT-CALL-SCORECARD: оценка каждого делового звонка по шагам скрипта — строгая схема с повтором, проценты только по
// оценённым шагам, хранение в call_scorecards, журнал со ссылкой на отчёт, строка «Оценки звонков» в итоге дня, PII в модель не уходят.
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { AmoApiClient } from '@core/amo';
import { AccountsRepo, JournalRepo, SettingsRepo, widgetSettingsSchema, type Db } from '@core/db';
import type { LlmGateway, RoutedResponse } from '@core/llm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freshDb } from '../../db/test/setup.ts';
import { CALL_ERROR_KIND, CALL_SCORE_KIND, formatDayNote, formatScorecardText, renderScorecardHtml, runDaySummary, runScorecards, scoreSteps, signCallReport, transcriptForModel, verifyCallReport, type AmoRaw, type CallsDeps, type CallTranscript, type ScorecardStep } from '../src/index.ts';
import { depsOf } from './helpers.ts';

const ACC = 1;
const NOW = new Date('2026-12-28T15:00:00Z');
const MP3 = new Uint8Array([0x49, 0x44, 0x33, 0x04, 0, 0, 0, 0, 0, 0x0a, 0xff, 0xfb, 0x90, 0x64, 1, 2, 3]);

const GOOD = {
  business: true,
  steps: [
    { n: 1, score: 2, evidence: 'Компания РФ-Двери, Мария, звоню по вашей заявке', reason: null },
    { n: 2, score: 0, evidence: 'план беседы не озвучен', reason: null },
    { n: 3, score: 2, evidence: 'три межкомнатные 800×2000, эмаль', reason: null },
    { n: 4, score: 1, evidence: 'новостройка, этап ремонта не уточнён', reason: null },
    { n: 5, score: 0, evidence: 'бюджет не спрашивали', reason: null },
    { n: 6, score: 2, evidence: 'двери нужны к концу января', reason: null },
    { n: 7, score: 2, evidence: 'предложила замер в четверг', reason: null },
    { n: 8, score: 1, evidence: 'назвала Турин 1 без привязки к потребности', reason: null },
    { n: 9, score: null, evidence: '', reason: 'возражений не было' },
    { n: 10, score: 2, evidence: 'замер в четверг в 12:00', reason: null },
  ],
  orderOk: true,
  client: {
    money: { found: false, score: 0, quote: '' },
    term: { found: true, score: 2, quote: 'к концу января' },
    need: { found: true, score: 2, quote: 'три межкомнатные 800×2000, эмаль' },
    interest: { found: true, score: 2, quote: 'да, давайте замер' },
    readiness: { found: true, score: 2, quote: 'в четверг в 12 удобно' },
  },
  leadGrade: 4,
  summary: 'Клиент подтвердил заявку на три межкомнатные двери, согласован замер.',
  strengths: 'Быстро выявила потребность и назначила замер с датой.',
  missed: 'Не спросила бюджет и не озвучила план беседы.',
  nextStep: { planned: true, date: 'четверг 12:00', text: 'замер' },
};

function fakeLlm() {
  const asked: string[] = [];
  let next: unknown[] = [];
  const llm: LlmGateway = {
    async chat(req, r) {
      asked.push(String(req.messages[0]?.content ?? ''));
      const body = next.length ? next.shift() : GOOD;
      const text = typeof body === 'string' ? body : JSON.stringify(body);
      return { text, toolCalls: [], stopReason: 'end', usage: { inputTokens: 3000, outputTokens: 700, cachedInputTokens: 0, cacheWriteTokens: 0 }, provider: r.primary.provider, model: r.primary.model, assistantMessage: { role: 'assistant', content: text }, latencyMs: 1, fallbackUsed: false, requested: r.primary, attempts: [] } as unknown as RoutedResponse;
    },
    providers: async () => ['openai'],
    provider: async () => null,
  };
  return { llm, asked, queue: (...items: unknown[]) => void (next = items) };
}

const transcript = (text: string): CallTranscript => ({
  provider: 'speechkit',
  mode: 'async',
  model: 'general',
  text,
  segments: text.split('\n').map((t, i) => ({ speaker: String((i % 2) + 1), role: i % 2 ? 'client' : 'manager', startMs: i * 5000, endMs: i * 5000 + 4000, text: t })),
  durationSec: 185,
  speakers: 2,
  cost: { rub: 1.87, usd: 0 },
  startedAt: NOW.toISOString(),
  finishedAt: NOW.toISOString(),
});

describe('оценка звонков по скрипту (БД розницы, миграции с нуля)', () => {
  let db: Db;
  let drop: () => Promise<void>;
  let deps: CallsDeps;
  let filesRoot: string;
  const llm = fakeLlm();
  const posts: { path: string; text: string }[] = [];
  const amo: AmoRaw = {
    get: async (path) => {
      if (path.includes('/api/v4/leads?filter')) return { _embedded: { leads: [{ id: 90141, status_id: 28643029, pipeline_id: 1873498 }] } } as never;
      if (path.startsWith('/api/v4/leads/notes?') || /\/notes\?/.test(path)) return { _embedded: { notes: [] } } as never;
      return null;
    },
    patch: async () => null,
    post: async (path, body) => {
      posts.push({ path, text: (body as { params: { text: string } }[])[0]?.params.text ?? '' });
      return { _embedded: { notes: [{ id: 500 + posts.length }] } } as never;
    },
  };
  const client = { getLead: async (id: number) => ({ id, _embedded: { contacts: [] } }), getContact: async () => null, leadMailNotes: async () => [] } as unknown as AmoApiClient;
  let seq = 0;
  const insertCall = async (o: { durationSec?: number; text?: string; leadId?: number | null; calledAt?: Date; transcribed?: boolean }) => {
    const n = ++seq;
    const [id] = await deps.calls.insertNew(ACC, [{ noteId: 7000 + n, entity: 'lead', entityId: o.leadId ?? 90141, direction: n % 2 ? 'out' : 'in', link: `https://rfdveri.megapbx.ru/api/v2/call-records/record/2026-12-28/aaaaaaaa-0000-0000-0000-${String(n).padStart(12, '0')}/x.mp3`, recordKey: `k${n}`, phone: '79099500381', durationSec: o.durationSec ?? 185, callStatus: 4, calledAt: o.calledAt ?? new Date(NOW.getTime() - (100 - n) * 600_000), noteUpdatedAt: NOW, managerId: 5, leadId: o.leadId === undefined ? 90141 : o.leadId }], 'async');
    const rel = `calls/${ACC}/2026-12/${id}_x.mp3`;
    mkdirSync(dirname(join(filesRoot, rel)), { recursive: true });
    writeFileSync(join(filesRoot, rel), MP3);
    await deps.calls.setDownloaded(id as number, { filePath: rel, fileBytes: MP3.byteLength, fileMime: 'audio/mpeg' });
    if (o.transcribed !== false) await deps.calls.setTranscript(id as number, transcript(o.text ?? 'Компания РФ-Двери, Мария, звоню по вашей заявке на три двери.\nДа, нужны три межкомнатные 800 на 2000, эмаль, к концу января. Мой номер +7 909 950-03-81, почта ivan@example.com.\nПредлагаю замер в четверг в 12:00.\nДа, давайте.'), 'transcribed');
    return id as number;
  };
  const run = (o: Parameters<typeof runScorecards>[2] = {}) => runScorecards(deps, ACC, { now: () => NOW, publicUrl: 'https://ai.test.ru', secret: 's3cr3t-s3cr3t-s3cr3t', ...o });

  beforeAll(async () => {
    ({ db, drop } = await freshDb());
    await new AccountsRepo(db).upsertInstalled({ id: ACC, subdomain: 'acc', accountDomain: 'acc.amocrm.ru' });
    await new SettingsRepo(db).save(ACC, 1, widgetSettingsSchema.parse({ calls: { daySummaryTimeoutSec: 0 } }));
    filesRoot = mkdtempSync(join(tmpdir(), 'scorecard-'));
    deps = depsOf(db, (async () => new Response('нет', { status: 404 })) as typeof fetch, filesRoot, {
      llmFor: async () => ({ llm: llm.llm, route: { primary: { provider: 'openai', model: 'gpt-5.2' }, fallback: null }, pricing: {}, usdRubRate: 90 }),
      sources: { wazzup: async () => [], dialog: async () => [], activeLeads: async () => [] },
    });
  });
  afterAll(() => drop());

  it('чистые функции: проценты только по оценённым шагам; подпись ссылки; телефоны и почта в тексте для модели замаскированы', () => {
    const steps: ScorecardStep[] = [
      { n: 1, title: 'a', score: 2, evidence: '', reason: null },
      { n: 2, title: 'b', score: 1, evidence: '', reason: null },
      { n: 3, title: 'c', score: null, evidence: '', reason: 'возражений не было' },
      { n: 4, title: 'd', score: 0, evidence: '', reason: null },
    ];
    expect(scoreSteps(steps)).toEqual({ score: 3, maxScore: 6, percent: 50 });
    expect(scoreSteps(steps.map((s) => ({ ...s, score: null })))).toBeNull();
    expect(verifyCallReport('k', ACC, 7, signCallReport('k', ACC, 7))).toBe(true);
    expect(verifyCallReport('k', ACC, 7, signCallReport('k', 2, 7))).toBe(false);
    expect(verifyCallReport('k', ACC, 7, undefined)).toBe(false);
    const forModel = transcriptForModel(transcript('Менеджер говорит.\nМой номер +7 909 950-03-81, почта ivan@example.com.'));
    expect(forModel).toBe('Менеджер: Менеджер говорит.\nКлиент: Мой номер ***81, почта i***@example.com.');
  });

  it('ответ не по схеме → повтор; оценка сохранена; Итого по оценённым шагам (9 из 10 — шаг 9 null); журнал со ссылкой на отчёт', async () => {
    const callId = await insertCall({});
    llm.queue('{"business": true, "steps": []}', GOOD); // первый ответ без обязательных полей
    const r = await run();
    expect(r).toMatchObject({ enabled: true, picked: 1, scored: 1, nonBusiness: 0, errors: 0 });
    expect(llm.asked).toHaveLength(2);
    expect(llm.asked[1]).toContain('Предыдущий ответ не прошёл проверку');
    expect(llm.asked[0]).toContain('1. Приветствие: представился, назвал компанию и повод звонка');
    expect(llm.asked[0]).toContain('4 — Квалифицирован');
    expect(llm.asked[0]).not.toContain('9099500381');
    expect(llm.asked[0]).not.toContain('ivan@example.com');
    const row = await deps.scorecards.byCall(ACC, callId);
    expect(row).toMatchObject({ callId, leadId: 90141, managerId: 5, business: true, score: 12, maxScore: 18, percent: 67, orderOk: true, leadGrade: 4, leadGradeLabel: 'Квалифицирован' });
    expect(row?.steps[8]).toMatchObject({ n: 9, title: 'Работа с возражениями (не оценивается, если возражений не было)', score: null, reason: 'возражений не было' });
    expect(row?.cost).toMatchObject({ attempts: 2, llmInputTokens: 6000 });
    const text = formatScorecardText(row!);
    expect(text).toContain('Итого: 12 из 18 баллов = 67 %');
    expect(text).toContain('Не оценивались: шаг 9 — возражений не было');
    expect(text).toContain('Порядок шагов: соблюдён');
    expect(text).toContain('— Деньги (бюджет): не выяснено, 0/2');
    expect(text).toContain('— Срок: выяснено, 2/2 — «к концу января»');
    expect(text).toContain('Оценка лида: 4 — Квалифицирован');
    expect(text).toContain('Встреча / следующий шаг: назначен, четверг 12:00 — замер');
    const html = renderScorecardHtml(row!);
    expect(html).toContain('<span class="pct">67 %</span>');
    expect(html).not.toContain('<script');
    const log = (await new JournalRepo(db).list(ACC, { kind: CALL_SCORE_KIND }))[0];
    expect(log?.summary).toContain(`Оценка звонка ${callId}: 12 из 18 = 67 % — ниже порога; лид: Квалифицирован`);
    expect(log?.details.reportUrl).toBe(`https://ai.test.ru/calls/${callId}/report?a=${ACC}&t=${signCallReport('s3cr3t-s3cr3t-s3cr3t', ACC, callId)}`);
    // Повторный запуск — оценённый звонок не берётся.
    expect((await run()).picked).toBe(0);
  });

  it('не деловой звонок → business false без шагов и процентов; короткий и нерасшифрованный не берутся; дважды не по схеме → ошибка в журнал, остальные оцениваются', async () => {
    const nonBiz = await insertCall({ text: 'Абонент временно недоступен.' });
    await insertCall({ durationSec: 20 });
    await insertCall({ transcribed: false });
    const bad = await insertCall({});
    const ok = await insertCall({});
    llm.queue(
      { business: false, steps: [], orderOk: false, client: GOOD.client, leadGrade: 0, summary: 'Автоответчик.', strengths: '', missed: '', nextStep: { planned: false, date: null, text: '' } }, // nonBiz
      'не json',
      'снова не json', // bad — две неудачи
      GOOD, // ok
    );
    const r = await run();
    expect(r).toMatchObject({ picked: 3, scored: 2, nonBusiness: 1, errors: 1 });
    expect(await deps.scorecards.byCall(ACC, nonBiz)).toMatchObject({ business: false, percent: null, steps: [], leadGrade: null });
    expect(formatScorecardText((await deps.scorecards.byCall(ACC, nonBiz))!)).toContain('Делового разговора нет');
    expect(await deps.scorecards.byCall(ACC, bad)).toBeNull();
    expect(await deps.scorecards.byCall(ACC, ok)).toMatchObject({ percent: 67 });
    const errs = await new JournalRepo(db).list(ACC, { kind: CALL_ERROR_KIND });
    expect(errs.find((e) => e.summary.includes(`Оценка звонка ${bad} не выполнена`))?.summary).toContain('не принят дважды');
  });

  it('итог дня: строка «Оценки звонков» из готовых оценок; настройка scorecard.enabled=false — задание не берёт звонки', async () => {
    expect(formatDayNote('2026-12-28', { summary: 'x', agreements: [], nextStep: '', managerScore: 7, managerComment: '', counts: { calls: 2, messages: 0, emails: 0, notes: 0 }, totalCallDuration: 370, sourceIds: [], speakers: [] }, { scores: [39, 82] })).toContain('Оценка менеджера: 7/10 — —\nОценки звонков: 39 %, 82 %');
    // Звонки сделки за сегодня с оценками → в примечании итога дня последняя строка с процентами.
    const dayLlm = fakeLlm();
    const dayDeps: CallsDeps = { ...deps, llmFor: async () => ({ llm: dayLlm.llm, route: { primary: { provider: 'openai' as const, model: 'gpt-5.2' }, fallback: null }, pricing: {}, usdRubRate: 90 }) };
    dayLlm.queue({ summary: 'Согласован замер.', agreements: ['Замер в четверг'], nextStep: 'Замер.', managerScore: 8, managerComment: 'Хорошо.', counts: { calls: 0, messages: 0, emails: 0, notes: 0 }, totalCallDuration: 0, sourceIds: [], speakers: [] });
    // sourceIds заполним по факту: модель-заглушка не знает id, подменяем через второй вызов с id из запроса.
    dayLlm.llm.chat = (async (req, r) => {
      const content = String(req.messages[0]?.content ?? '');
      const ids = [...content.matchAll(/\[(call:\d+)\]/g)].map((m) => m[1]);
      const text = JSON.stringify({ summary: 'Согласован замер.', agreements: ['Замер в четверг'], nextStep: 'Замер.', managerScore: 8, managerComment: 'Хорошо.', counts: { calls: ids.length, messages: 0, emails: 0, notes: 0 }, totalCallDuration: 0, sourceIds: ids, speakers: [] });
      return { text, toolCalls: [], stopReason: 'end', usage: { inputTokens: 100, outputTokens: 50, cachedInputTokens: 0, cacheWriteTokens: 0 }, provider: r.primary.provider, model: r.primary.model, assistantMessage: { role: 'assistant', content: text }, latencyMs: 1, fallbackUsed: false, requested: r.primary, attempts: [] } as unknown as RoutedResponse;
    }) as LlmGateway['chat'];
    const d = await runDaySummary(dayDeps, ACC, { now: () => NOW, sleep: async () => undefined, amo, client, noWait: true });
    expect(d.errors).toBe(0);
    const note = posts.find((p) => p.path === '/api/v4/leads/90141/notes')?.text ?? '';
    expect(note).toMatch(/\nОценки звонков: (67 %, )+67 %$/);

    await new SettingsRepo(db).save(ACC, 1, widgetSettingsSchema.parse({ calls: { daySummaryTimeoutSec: 0, scorecard: { enabled: false } } }));
    await insertCall({ calledAt: new Date(NOW.getTime() - 60_000) });
    expect(await run()).toMatchObject({ enabled: false, picked: 0 });
  });
});
