// RFD-AI-AGENT-CALL-SCORECARD: оценка каждого делового звонка по шагам скрипта — строгая схема с повтором, проценты только по
// оценённым шагам, хранение в call_scorecards, журнал со ссылкой на отчёт, строка «Оценки звонков» в итоге дня, PII в модель не уходят.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AmoApiClient } from '@core/amo';
import { AccountsRepo, JournalRepo, SettingsRepo, widgetSettingsSchema, type Db } from '@core/db';
import type { LlmGateway, RoutedResponse } from '@core/llm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freshDb } from '../../db/test/setup.ts';
import { amoSafeText, CALL_ERROR_KIND, CALL_SCORE_KIND, fillGroupItems, formatDayNote, formatScorecardBlock, gradeOfCriteria, readScorecardClient, formatScorecardText, mskDayStart, cleanReason, renderScorecardHtml, runDaySummary, runScorecards, scorecardBlock, scoreSteps, shortReason, shortStepTitle, signCallReport, transcriptForModel, verifyCallReport, type AmoRaw, type CallsDeps, type CallTranscript, type Group, type ScorecardRow, type ScorecardStep } from '../src/index.ts';
import { depsOf } from './helpers.ts';

const ACC = 1;
const NOW = new Date('2026-12-28T15:00:00Z');
const MP3 = new Uint8Array([0x49, 0x44, 0x33, 0x04, 0, 0, 0, 0, 0, 0x0a, 0xff, 0xfb, 0x90, 0x64, 1, 2, 3]);

const GOOD = {
  business: true,
  steps: [
    { n: 1, score: 2, evidence: 'Компания РФ-Двери, Мария, звоню по вашей заявке', reason: null, short: 'представилась, назвала компанию и повод' },
    { n: 2, score: 2, evidence: 'три межкомнатные 800×2000, эмаль', reason: null, short: 'уточнила тип, количество, размеры и покрытие' },
    { n: 3, score: 1, evidence: 'новостройка, этап ремонта не уточнён', reason: null, short: 'объект известен, этап ремонта не уточнён' },
    { n: 4, score: 0, evidence: 'Бюджет клиента не обсуждался', reason: null, short: 'не обсуждался' },
    { n: 5, score: 2, evidence: 'двери нужны к концу января', reason: null, short: 'срок выяснен' },
    { n: 6, score: 2, evidence: 'предложила замер в четверг', reason: null, short: 'замер предложен' },
    { n: 7, score: 1, evidence: 'назвала Турин 1 без привязки к потребности', reason: null, short: 'модель названа без привязки к потребности' },
    { n: 8, score: null, evidence: '', reason: 'возражений не было', short: 'возражений не было' },
    { n: 9, score: 2, evidence: 'замер в четверг в 12:00', reason: null, short: 'замер назначен на четверг 12:00' },
  ],
  orderOk: true,
  // Раздел 12: критерии клиента — факты; балл считает код: потребность + срок + действие (замер) → 3 «Отложенный».
  // Разделы 13–14: критерии с причинами; балл считает код: потребность + срок + ступень 2 → 3 «Отложенный».
  client: { need: { ok: true, why: 'три межкомнатные двери в новостройку' }, budget: { ok: false, why: 'цену не обсуждали' }, term: { ok: true, why: 'к концу января' }, urgency: { level: 'soon', why: 'нужны до конца января' }, decider: { ok: false, why: 'с кем согласует — не спросили' }, compares: { level: 'unknown', why: '' }, action: { step: 2, why: 'согласилась на замер в четверг' }, nonTarget: { ok: false, why: '' } },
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

  it('миграция 030: шаг «Программирование разговора» убирается из сохранённых настроек аккаунта', async () => {
    const sc = widgetSettingsSchema.parse({}).calls.scorecard;
    const oldSteps = [sc.steps[0]!, 'Программирование разговора: озвучил план беседы', ...sc.steps.slice(1)];
    await new SettingsRepo(db).save(ACC, 1, widgetSettingsSchema.parse({ calls: { daySummaryTimeoutSec: 0, scorecard: { steps: oldSteps } } }));
    expect((await deps.settingsFor(ACC)).calls.scorecard.steps).toHaveLength(10);
    await db.query(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../db/migrations/030_scorecard_steps_one.sql'), 'utf8'));
    expect((await deps.settingsFor(ACC)).calls.scorecard.steps).toEqual(sc.steps);
  });

  it('ручная оценка по id не упирается в лимит: старые неоценённые звонки других сделок не мешают (фильтр по id — в запросе)', async () => {
    const old = new Date('2025-12-01T10:00:00Z');
    for (let i = 0; i < 5; i++) await insertCall({ leadId: 80000 + i, calledAt: new Date(old.getTime() + i * 60_000), durationSec: 30 });
    const target = await insertCall({ leadId: 80999, calledAt: new Date('2026-07-13T10:00:00Z'), durationSec: 292 });
    // Без ids и с лимитом 3 — берутся три самых старых, наш не попадает; с ids — берётся только он.
    expect((await deps.scorecards.pendingCalls(ACC, { minDurationSec: 15, since: new Date(0), limit: 3 })).map((c) => c.id)).not.toContain(target);
    expect((await deps.scorecards.pendingCalls(ACC, { minDurationSec: 15, since: new Date(0), limit: 3, ids: [target] })).map((c) => c.id)).toEqual([target]);
    const r = await run({ ids: [target], limit: 3 });
    expect(r).toMatchObject({ picked: 1, scored: 1 });
    expect(await deps.scorecards.byCall(ACC, target)).toMatchObject({ callId: target, percent: 75 });
    // Остальные пять старых — без оценки (их плановое задание не трогает: окно 3 дня).
    expect((await deps.scorecards.pendingCalls(ACC, { minDurationSec: 15, since: new Date(0), limit: 100 })).length).toBe(5);
    await db.query('DELETE FROM call_scorecards WHERE call_id = $1', [target]);
    await db.query('DELETE FROM calls WHERE lead_id BETWEEN 80000 AND 80999');
    llm.asked.length = 0; // следующий тест считает запросы к модели с нуля
  });

  it('ответ не по схеме → повтор; оценка сохранена; Итого по оценённым шагам (9 из 10 — шаг 9 null); журнал со ссылкой на отчёт', async () => {
    const callId = await insertCall({});
    llm.queue('{"business": true, "steps": []}', GOOD); // первый ответ без обязательных полей
    const r = await run();
    expect(r).toMatchObject({ enabled: true, picked: 1, scored: 1, nonBusiness: 0, errors: 0 });
    expect(llm.asked).toHaveLength(2);
    expect(llm.asked[1]).toContain('Предыдущий ответ не прошёл проверку');
    expect(llm.asked[0]).toContain('1. Приветствие: представился, назвал компанию и повод звонка');
    expect(llm.asked[0]).not.toContain('Программирование разговора');
    expect(llm.asked[0]).toContain('9. Следующий шаг с конкретной датой');
    expect(llm.asked[0]).not.toContain('9099500381');
    expect(llm.asked[0]).not.toContain('ivan@example.com');
    const row = await deps.scorecards.byCall(ACC, callId);
    expect(row).toMatchObject({ callId, leadId: 90141, managerId: 5, business: true, score: 12, maxScore: 16, percent: 75, orderOk: true, leadGrade: 3, leadGradeLabel: 'Отложенный' });
    expect(row?.client).toMatchObject({ need: { ok: true, why: 'три межкомнатные двери в новостройку' }, budget: { ok: false }, urgency: { level: 'soon' }, action: { step: 2, why: 'согласилась на замер в четверг' } });
    expect(row?.steps[7]).toMatchObject({ n: 8, title: 'Работа с возражениями (не оценивается, если возражений не было)', score: null, reason: 'возражений не было' });
    expect(row?.cost).toMatchObject({ attempts: 2, llmInputTokens: 6000 });
    const text = formatScorecardText(row!);
    expect(text).toContain('Итого: 12 из 16 баллов = 75 %');
    expect(text).toContain('Не оценивались: шаг 8 — возражений не было');
    expect(text).toContain('Порядок шагов: соблюдён');
    expect(text).toContain('❌ Бюджет — цену не обсуждали');
    expect(text).toContain('✅ Действие: 2/4 — согласилась на замер в четверг');
    expect(text).toContain('✅ Срочность — нужны до конца января');
    expect(text).toContain('❌ Сравнивает — не выяснено');
    expect(text).toContain('Оценка клиента: 3 — Отложенный');
    expect(text).toContain('Встреча / следующий шаг: назначен, четверг 12:00 — замер');
    const html = renderScorecardHtml(row!);
    expect(html).toContain('<span class="pct">75 %</span>');
    expect(html).not.toContain('<script');
    const log = (await new JournalRepo(db).list(ACC, { kind: CALL_SCORE_KIND }))[0];
    expect(log?.summary).toContain(`Оценка звонка ${callId}: 12 из 16 = 75 %; лид: Отложенный`);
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
      { business: false, steps: [], orderOk: false, client: { ...GOOD.client, need: { ok: false, why: '' }, term: { ok: false, why: '' }, action: { step: 0, why: '' } }, summary: 'Автоответчик.', strengths: '', missed: '', nextStep: { planned: false, date: null, text: '' } }, // nonBiz
      'не json',
      'снова не json', // bad — две неудачи
      GOOD, // ok
    );
    const r = await run();
    expect(r).toMatchObject({ picked: 3, scored: 2, nonBusiness: 1, errors: 1 });
    expect(await deps.scorecards.byCall(ACC, nonBiz)).toMatchObject({ business: false, percent: null, steps: [], leadGrade: null });
    expect(formatScorecardText((await deps.scorecards.byCall(ACC, nonBiz))!)).toContain('Делового разговора нет');
    expect(await deps.scorecards.byCall(ACC, bad)).toBeNull();
    expect(await deps.scorecards.byCall(ACC, ok)).toMatchObject({ percent: 75 });
    const errs = await new JournalRepo(db).list(ACC, { kind: CALL_ERROR_KIND });
    expect(errs.find((e) => e.summary.includes(`Оценка звонка ${bad} не выполнена`))?.summary).toContain('не принят дважды');
  });

  it('блок «Оценка» (чистая функция, разделы 10–12): один блок за день по 10-балльной шкале, лучший балл шага, значки, старый шаг пропускается, строка «Оценка клиента»', () => {
    const sc = widgetSettingsSchema.parse({}).calls.scorecard;
    expect(sc.steps).toHaveLength(9);
    expect(sc.steps.some((t) => t.startsWith('Программирование'))).toBe(false);
    const at = new Date('2026-12-28T13:06:00Z'); // 16:06 МСК
    const NINE = 8; // индекс шага «Работа с возражениями» (n = 8)
    const steps = (zeros: number[], halves: number[] = []): ScorecardStep[] => sc.steps.map((title, i) => ({ n: i + 1, title, score: i + 1 === NINE ? null : zeros.includes(i + 1) ? 0 : halves.includes(i + 1) ? 1 : 2, evidence: i + 1 === NINE ? '' : zeros.includes(i + 1) ? 'не обсуждался' : halves.includes(i + 1) ? 'назвал компанию и себя, повод разговора не прозвучал' : 'выполнил', reason: i + 1 === NINE ? 'возражений не было' : null }));
    type Cl = NonNullable<ScorecardRow['client']>;
    const y = (ok: boolean, why = ''): Cl['need'] => ({ ok, why });
    const crit = (o: Partial<Cl> = {}): Cl => ({ need: y(true, 'нужна входная дверь'), budget: y(false), term: y(false), urgency: { level: 'unknown', why: '' }, decider: y(false), compares: { level: 'unknown', why: '' }, action: { step: 0, why: '' }, nonTarget: y(false), ...o });
    const row = (over: Partial<ScorecardRow>): ScorecardRow => ({ id: 1, accountId: ACC, callId: 7763, leadId: 92179, managerId: 5, calledAt: at, business: true, steps: steps([]), score: 16, maxScore: 16, percent: 100, orderOk: true, client: crit(), leadGrade: 2, leadGradeLabel: 'Холодный', summary: '', strengths: '', missed: 'Не спросил бюджет и сроки', nextStep: null, provider: null, model: null, cost: null, createdAt: at, ...over });
    const calls = [{ id: 7763, calledAt: at, durationSec: 46 }, { id: 7764, calledAt: new Date(at.getTime() + 600_000), durationSec: 90 }];
    // «92179»: 2 из 16 → round(10 × 2 / 16) = 1/10.
    const low = row({ steps: steps([3, 4, 5, 6, 7, 9], [1, 2]), score: 2, maxScore: 16, percent: 13 });
    const lines = formatScorecardBlock([low, row({ id: 2, callId: 7764, business: false, percent: null, client: null })], calls, sc, (id) => `https://ai.rf-dveri.ru/calls/${id}/report?a=1&t=sig`);
    expect(lines).toEqual([
      'Оценка: 1/10 ❌ — звонок 16:06 (0:46)',
      '⚠️ 1. Приветствие — назвал компанию и себя, повод разговора не прозвучал',
      '⚠️ 2. Выявление потребности — назвал компанию и себя, повод разговора не прозвучал',
      '❌ 3. Объект и ситуация — не обсуждался',
      '❌ 4. Бюджет — не обсуждался',
      '❌ 5. Сроки — не обсуждался',
      '❌ 6. Замер, доставка, монтаж — не обсуждался',
      '❌ 7. Презентация с опорой на потребность клиента — не обсуждался',
      '⚪ 8. Работа с возражениями — не оценивался: возражений не было',
      '❌ 9. Следующий шаг с конкретной датой — не обсуждался',
      'Что упустили: объект и ситуация, бюджет, сроки, замер, доставка, монтаж, презентация с опорой на потребность клиента, следующий шаг с конкретной датой',
      'Полный отчёт: https://ai.rf-dveri.ru/calls/7763/report?a=1&t=sig',
      'Оценка клиента: Холодный (2/4)',
      '✅ Потребность — нужна входная дверь',
      '❌ Бюджет — не выяснено',
      '❌ Срок — не выяснено',
      '❌ Срочность — не выяснено',
      '❌ Кто решает — не выяснено',
      '❌ Сравнивает — не выяснено',
      '❌ Действие: 0/4 — ничего не сделал',
    ]);
    expect(/[\u{10000}-\u{10FFFF}]/u.test(lines.join('\n'))).toBe(false);
    for (const bad of ['по скрипту', ' из ', '%', 'ниже порога', 'лид:', 'Оценка менеджера']) expect(lines.join('\n')).not.toContain(bad);
    // Шкала: 13 из 16 = 81 % → 8/10 ✅; 12 из 16 = 75 % → 8/10 ⚠️ (значок по порогам в процентах, не по баллу).
    expect(formatScorecardBlock([row({ steps: steps([], [1, 2, 3]) })], calls, sc, () => null)[0]).toBe('Оценка: 8/10 ✅ — звонок 16:06 (0:46)');
    expect(formatScorecardBlock([row({ steps: steps([1, 2]) })], calls, sc, () => null)[0]).toBe('Оценка: 8/10 ⚠️ — звонок 16:06 (0:46)');
    expect(formatScorecardBlock([row({})], calls, sc, () => null)[0]).toBe('Оценка: 10/10 ✅ — звонок 16:06 (0:46)');
    // Старая оценка с шагом «Программирование разговора» (10 шагов): он пропускается и не учитывается, номера — по текущим настройкам.
    const oldTitles = [sc.steps[0]!, 'Программирование разговора: озвучил план беседы', ...sc.steps.slice(1)];
    const oldSteps: ScorecardStep[] = oldTitles.map((title, i) => ({ n: i + 1, title, score: i === 1 ? 0 : 2, evidence: i === 1 ? 'план не озвучен' : 'ок', reason: null }));
    const oldLines = formatScorecardBlock([row({ steps: oldSteps, client: null })], calls, sc, () => null);
    expect(oldLines[0]).toBe('Оценка: 10/10 ✅ — звонок 16:06 (0:46)');
    expect(oldLines.filter((l) => ['✅ ', '⚠️ ', '❌ ', '⚪ '].some((i) => l.startsWith(i)))).toHaveLength(9);
    expect(oldLines.join('\n')).not.toContain('Программирование');
    expect(oldLines[2]).toBe('✅ 2. Выявление потребности — ок');
    expect(oldLines.at(-1)).toBe('Оценка клиента: Холодный (2/4)'); // без критериев — балл модели из последнего звонка
    // Раздел 10: два деловых звонка — один блок: лучший балл шага (причина из звонка-источника, при равенстве — последний), процент от суммы,
    // ссылки на оба с временем; раздел 12: критерии складываются — потребность (1-й) + срок, действие «замер» (2-й) → Отложенный (3/4).
    const second = row({ id: 3, callId: 7764, calledAt: calls[1]!.calledAt, client: crit({ need: y(false, 'во втором звонке о дверях не говорили'), term: y(true, 'до конца января'), urgency: { level: 'later', why: 'ремонт только начат' }, compares: { level: 'yes', why: 'смотрит ещё два салона' }, action: { step: 2, why: 'замер в субботу «в 12»' } }), steps: steps([1, 2], [4]).map((st) => ({ ...st, short: st.score === 0 ? 'второй: ноль' : st.score === 1 ? 'второй: частично' : st.score === 2 ? 'второй: ок' : null })), score: 11, maxScore: 16, percent: 69 });
    const two = formatScorecardBlock([low, second, row({ id: 2, callId: 7765, business: false, percent: null, client: null })], calls, sc, (id) => `https://x/${id}`);
    expect(two.filter((l) => l === '')).toHaveLength(0);
    expect(two.filter((l) => l.startsWith('Оценка'))).toHaveLength(2); // заголовок и «Оценка клиента»
    // Шаги: 1 — 1/0 → ⚠️ первый; 2 — 1/0 → ⚠️ первый; 3 — 0/2 → ✅ второй; 4 — 0/1 → ⚠️ второй; 5,6,7,9 — 0/2 → ✅ второй; 8 — ⚪.
    // Сумма: 1+1+2+1+2+2+2+2 = 13 из 16 = 81 % → 8/10 ✅.
    expect(two[0]).toBe('Оценка за день: 8/10 ✅ — 2 звонка (2:16)');
    expect(two[1]).toBe('⚠️ 1. Приветствие — назвал компанию и себя, повод разговора не прозвучал');
    expect(two[3]).toBe('✅ 3. Объект и ситуация — второй: ок');
    expect(two[4]).toBe('⚠️ 4. Бюджет — второй: частично');
    expect(two[8]).toBe('⚪ 8. Работа с возражениями — не оценивался: возражений не было');
    expect(two[10]).toBe('Что упустили: Не спросил бюджет и сроки');
    expect(two[11]).toBe('Полный отчёт: 16:06 — https://x/7763, 16:16 — https://x/7764');
    // Раздел 13: пункты складываются — потребность из 1-го звонка, срок и действие из 2-го (цитата из причины убрана).
    expect(two.slice(12)).toEqual(['Оценка клиента: Отложенный (3/4)', '✅ Потребность — нужна входная дверь', '❌ Бюджет — не выяснено', '✅ Срок — до конца января', '⚠️ Срочность — ремонт только начат', '❌ Кто решает — не выяснено', '⚠️ Сравнивает — смотрит ещё два салона', '✅ Действие: 2/4 — замер в субботу']);
    expect(two).toHaveLength(20);
    expect(/[\u{10000}-\u{10FFFF}]/u.test(two.join('\n'))).toBe(false);
    // Заказ оформлен → «✅ Заказ оформлен — …» и 4/4; нецелевой → одна строка без пунктов.
    const ordered = formatScorecardBlock([row({ client: crit({ action: { step: 4, why: 'договор подписан, предоплата внесена' } }) })], calls, sc, () => null);
    expect(ordered.slice(-8)[0]).toBe('Оценка клиента: Квалифицирован (4/4)');
    expect(ordered.at(-1)).toBe('✅ Действие: 4/4 — договор подписан, предоплата внесена');
    expect(formatScorecardBlock([row({ client: crit({ need: y(false), nonTarget: y(true, 'ищет оптового поставщика фурнитуры') }) })], calls, sc, () => null).at(-1)).toBe('Оценка клиента: Нецелевой (1/4) — нецелевой: ищет оптового поставщика фурнитуры');
    // ⚪ за день — только если шаг не оценён ни в одном звонке.
    const eightRated = row({ id: 4, callId: 7764, calledAt: calls[1]!.calledAt, steps: steps([]).map((st) => (st.n === NINE ? { ...st, score: 2, evidence: 'снял возражение', reason: null } : st)) });
    expect(formatScorecardBlock([low, eightRated], calls, sc, () => null)[8]).toBe('✅ 8. Работа с возражениями — снял возражение');
    expect(formatScorecardBlock([low, eightRated], calls, sc, () => null)[0]).toBe('Оценка за день: 10/10 ✅ — 2 звонка (2:16)');
    expect(formatScorecardBlock([row({ id: 2, callId: 7764, business: false, percent: null })], calls, sc, () => null)).toEqual([]);
    // Раздел 12: балл клиента кодом.
    expect(gradeOfCriteria(crit({ need: y(false) })).grade).toBe(0);
    expect(gradeOfCriteria(crit({ need: y(false), nonTarget: y(true) })).grade).toBe(1);
    expect(gradeOfCriteria(crit()).grade).toBe(2);
    expect(gradeOfCriteria(crit({ budget: y(true) })).grade).toBe(3);
    expect(gradeOfCriteria(crit({ budget: y(true), term: y(true), decider: y(true) })).grade).toBe(4);
    expect(gradeOfCriteria(crit({ action: { step: 3, why: '' } })).grade).toBe(4); // замер проведён
    expect(gradeOfCriteria(crit({ action: { step: 2, why: '' } })).grade).toBe(3); // согласился на замер
    expect(gradeOfCriteria(crit({ urgency: { level: 'soon', why: '' } })).grade).toBe(3);
    expect(gradeOfCriteria(crit({ compares: { level: 'yes', why: '' } })).grade).toBe(2); // «Сравнивает» на балл не влияет
    expect(gradeOfCriteria(crit({ need: y(false), action: { step: 4, why: '' } })).grade).toBe(4);
    expect(gradeOfCriteria(crit({ need: y(false), budget: y(true) })).grade).toBe(2);
    // Форма a9943a1 (булевы поля) читается как критерии с пустыми причинами; старый блок из пяти пунктов — null.
    expect(readScorecardClient({ need: true, budget: false, term: true, decider: false, action: 'measure', nonTarget: false, note: 'x' })).toEqual({ need: { ok: true, why: '' }, budget: { ok: false, why: '' }, term: { ok: true, why: '' }, urgency: { level: 'unknown', why: '' }, decider: { ok: false, why: '' }, compares: { level: 'unknown', why: '' }, action: { step: 2, why: '' }, nonTarget: { ok: false, why: '' } });
    // П. 14.3.3: старый блок из пяти пунктов раскладывается по критериям, балл считает код (а не модель).
    const oldClient = readScorecardClient({ money: { found: false, score: 0, quote: '' }, term: { found: true, score: 2, quote: 'до нового года' }, need: { found: false, score: 0, quote: '' }, interest: { found: true, score: 1, quote: '' }, readiness: { found: false, score: 0, quote: '' } });
    expect(oldClient).toMatchObject({ need: { ok: false }, budget: { ok: false }, term: { ok: true, why: 'по оценке звонка' }, urgency: { level: 'unknown' }, decider: { ok: false }, action: { step: 0 } });
    expect(gradeOfCriteria(oldClient!).grade).toBe(2); // срок без потребности — 2, а не 4 от модели
    const oldDay = formatScorecardBlock([row({ client: oldClient, leadGrade: 4, leadGradeLabel: 'Квалифицирован' })], calls, sc, () => null);
    expect(oldDay.slice(-8)[0]).toBe('Оценка клиента: Холодный (2/4)');
    expect(oldDay.at(-5)).toBe('✅ Срок — по оценке звонка');
    expect(oldDay.at(-1)).toBe('❌ Действие: 0/4 — ничего не сделал');
    const oldReady = readScorecardClient({ money: { found: false, score: 0, quote: '' }, term: { found: true, score: 2, quote: '' }, need: { found: true, score: 2, quote: '' }, interest: { found: true, score: 1, quote: '' }, readiness: { found: true, score: 2, quote: '' } });
    expect(formatScorecardBlock([row({ client: oldReady })], calls, sc, () => null).at(-1)).toBe('✅ Действие: 2/4 — готов к замеру или визиту (по оценке звонка)');
    expect(readScorecardClient({})).toBeNull(); // часть критериев без потребности — 2 (ТЗ случай не оговаривает)
    // Длинное обоснование — ≤ 120 знаков, слово не обрывается.
    const long = 'Менеджер представился и назвал компанию РФ-Двери, затем долго перечислял акции месяца, спросил про проём только в самом конце разговора после напоминания клиента';
    const r = shortReason(long);
    expect(r.length).toBeLessThanOrEqual(120);
    expect(r.endsWith('…')).toBe(true);
    expect(long.startsWith(r.slice(0, -1))).toBe(true);
    expect(long.charAt(r.length - 1)).toBe(' ');
    expect(shortReason('  «Да, давайте замер»  ')).toBe('Да, давайте замер');
    // Старые оценки без short: цитаты и повтор названия шага убираются кодом, обрезка по концу предложения.
    expect(cleanReason('Бюджет клиента не обсуждался', 'Бюджет')).toBe('не обсуждался');
    expect(cleanReason('Бюджет — не обсуждался', 'Бюджет')).toBe('не обсуждался');
    expect(cleanReason('Следующий шаг с датой: менеджер сказал «я вам перезвоню», дату не назначил', 'Следующий шаг с конкретной датой: замер, визит в салон, отправка расчёта')).toBe('менеджер сказал, дату не назначил');
    expect(cleanReason('Приветствие: «Компания РФ-Двери, Мария». Назвал компанию и себя. Повод разговора не прозвучал, хотя клиент ждал объяснения, зачем звонят, и переспросил дважды', 'Приветствие: представился, назвал компанию и повод звонка')).toBe('назвал компанию и себя. Повод разговора не прозвучал, хотя клиент ждал объяснения, зачем звонят, и переспросил дважды');
    expect(cleanReason('Презентация: долго перечислял все модели каталога подряд. Про потребность клиента не спросил. В конце предложил самому посмотреть сайт и выбрать, что понравится, а потом перезвонить', 'Презентация с опорой на потребность клиента')).toBe('долго перечислял все модели каталога подряд. Про потребность клиента не спросил');
    // Замечания обзора: граница слова, остаток «клиента», осиротевшее «: —», стоп-слова, запятые в названии шага.
    expect(cleanReason('Бюджетные ожидания клиента не выяснены', 'Бюджет')).toBe('бюджетные ожидания клиента не выяснены');
    expect(cleanReason('Приветствием ограничился, повод не назвал', 'Приветствие: представился, назвал компанию и повод звонка')).toBe('приветствием ограничился, повод не назвал');
    expect(cleanReason('Бюджет клиента', 'Бюджет')).toBe('бюджет клиента');
    expect(cleanReason('Менеджер: «перезвоню» — дату не назначил', 'Следующий шаг с конкретной датой')).toBe('менеджер — дату не назначил');
    expect(cleanReason('С клиентом: спорил', 'Следующий шаг с конкретной датой')).toBe('с клиентом: спорил');
    expect(cleanReason('Замер и монтаж — не предлагались', 'Замер, доставка, монтаж — предложил и уточнил')).toBe('не предлагались');
    expect(cleanReason('Замер не предлагали', 'Замер, доставка, монтаж — предложил и уточнил')).toBe('не предлагали');
    // П. 8.2: скобка после названия шага.
    expect(cleanReason('Программирование разговора (план беседы) не озвучено', 'Программирование разговора: озвучил план беседы')).toBe('не озвучено');
    expect(cleanReason('Программирование разговора: (план беседы) не озвучено', 'Программирование разговора: озвучил план беседы')).toBe('не озвучено');
    // Раздел 9.2: начало «не оценивается, …» у причины убирается.
    expect(formatScorecardBlock([row({ steps: [{ n: 1, title: sc.steps[7]!, score: null, evidence: '', reason: 'не оценивался', short: 'не оценивается, явных возражений не было' }], score: 0, maxScore: 0, percent: 0 })], calls, sc, () => null)[1]).toBe('⚪ 8. Работа с возражениями — не оценивался: явных возражений не было');
    // Раздел 9.1.3: в тексте примечания нет символов вне основной плоскости; старые значки заменяются, прочие убираются.
    expect(amoSafeText('🟢 1. Шаг — ок 🚀\n17 % 🔴 ниже порога')).toBe('✅ 1. Шаг — ок\n17 % ❌ ниже порога');
    const nullRow = row({ steps: [{ n: 1, title: sc.steps[7]!, score: null, evidence: '', reason: 'не оценивался', short: 'не оценивался: возражений не было' }], score: 0, maxScore: 0, percent: 0 });
    expect(formatScorecardBlock([nullRow], calls, sc, () => null)[1]).toBe('⚪ 8. Работа с возражениями — не оценивался: возражений не было');
    expect(formatScorecardBlock([row({ steps: [{ n: 1, title: sc.steps[7]!, score: null, evidence: '', reason: 'не оценивался' }], score: 0, maxScore: 0, percent: 0 })], calls, sc, () => null)[1]).toBe('⚪ 8. Работа с возражениями — не оценивался');
    const oldRow = row({ steps: [{ n: 1, title: sc.steps[0]!, score: 0, evidence: 'Бюджет клиента не обсуждался «ну сколько вы готовы потратить»', reason: null }], score: 0, maxScore: 2, percent: 0 });
    expect(formatScorecardBlock([oldRow], calls, sc, () => null)[1]).toBe('❌ 1. Приветствие — бюджет клиента не обсуждался');
    expect(shortStepTitle('Выявление потребности: какие двери (межкомнатные / входные), количество')).toBe('выявление потребности');
    const note = formatDayNote('2026-12-28', { summary: 'x', agreements: [], nextStep: '', managerScore: 7, managerComment: '', counts: { calls: 1, messages: 0, emails: 0, notes: 0 }, totalCallDuration: 46, sourceIds: [], speakers: [] }, { scorecard: lines });
    // Раздел 11: строки «Оценка менеджера» нет, блок сразу после «Следующий шаг».
    expect(note).toContain('Следующий шаг: не определён\nОценка: 1/10 ❌ — звонок 16:06 (0:46)');
    expect(note).not.toContain('Оценка менеджера');
    expect(formatDayNote('2026-12-28', { summary: 'x', agreements: [], nextStep: '', managerScore: 7, managerComment: '', counts: { calls: 1, messages: 0, emails: 0, notes: 0 }, totalCallDuration: 46, sourceIds: [], speakers: [] }, { scorecard: [] })).toMatch(/Следующий шаг: не определён$/);
  });

  it('итог дня: блок по деловым звонкам дня со ссылками; звонок без оценки оценивается в рамках итога (без повторных вызовов по оценённым); enabled=false — блока нет; пересборка берёт всю ленту', async () => {
    // К этому моменту у сделки 90141 за день: два звонка с оценкой 67 %, не деловой, короткий, без расшифровки и звонок, у которого оценка дважды не удалась.
    const before = (await deps.scorecards.forCalls(ACC, (await deps.calls.list(ACC, { leadId: 90141 })).map((c) => c.id))).length;
    const dayLlm = fakeLlm();
    let scorecardCalls = 0;
    dayLlm.llm.chat = (async (req, r) => {
      const content = String(req.messages[0]?.content ?? '');
      let text: string;
      if (content.includes('Шаги скрипта:')) {
        scorecardCalls++;
        text = JSON.stringify(GOOD);
      } else {
        const ids = [...content.matchAll(/\[(call:\d+)\]/g)].map((m) => m[1]);
        text = JSON.stringify({ summary: 'Согласован замер.', agreements: ['Замер в четверг'], nextStep: 'Замер.', managerScore: 8, managerComment: 'Хорошо.', counts: { calls: ids.length, messages: 0, emails: 0, notes: 0 }, totalCallDuration: 0, sourceIds: ids, speakers: [] });
      }
      return { text, toolCalls: [], stopReason: 'end', usage: { inputTokens: 100, outputTokens: 50, cachedInputTokens: 0, cacheWriteTokens: 0 }, provider: r.primary.provider, model: r.primary.model, assistantMessage: { role: 'assistant', content: text }, latencyMs: 1, fallbackUsed: false, requested: r.primary, attempts: [] } as unknown as RoutedResponse;
    }) as LlmGateway['chat'];
    const dayDeps: CallsDeps = { ...deps, reportLink: { publicUrl: 'https://ai.test.ru', secret: 's3cr3t-s3cr3t-s3cr3t' }, llmFor: async () => ({ llm: dayLlm.llm, route: { primary: { provider: 'openai' as const, model: 'gpt-5.2' }, fallback: null }, pricing: {}, usdRubRate: 90 }) };
    const d = await runDaySummary(dayDeps, ACC, { now: () => NOW, sleep: async () => undefined, amo, client, noWait: true });
    expect(d.errors).toBe(0);
    expect(scorecardCalls).toBe(1); // только звонок без оценки; оценённые — из call_scorecards
    const after = (await deps.scorecards.forCalls(ACC, (await deps.calls.list(ACC, { leadId: 90141 })).map((c) => c.id))).length;
    expect(after).toBe(before + 1);
    const note = posts.find((p) => p.path === '/api/v4/leads/90141/notes')?.text ?? '';
    expect(note).not.toContain('Оценка менеджера');
    const block = note.split('Следующий шаг: Замер.\n')[1] ?? '';
    const heads = block.split('\n').filter((l) => l.startsWith('Оценка'));
    expect(heads).toHaveLength(2); // раздел 10: одна оценка за день + «Оценка клиента»
    expect(heads[0]).toBe('Оценка за день: 8/10 ⚠️ — 3 звонка (9:15)'); // 12 из 16 = 75 %
    expect(heads[1]).toBe('Оценка клиента: Отложенный (3/4)');
    expect(note.split('\n').slice(-7)).toEqual(['✅ Потребность — три межкомнатные двери в новостройку', '❌ Бюджет — цену не обсуждали', '✅ Срок — к концу января', '✅ Срочность — нужны до конца января', '❌ Кто решает — с кем согласует — не спросили', '❌ Сравнивает — не выяснено', '✅ Действие: 2/4 — согласилась на замер в четверг']); // в самом конце итога
    expect(block.split('\n').filter((l) => l === '')).toHaveLength(0);
    expect(block).toMatch(/Полный отчёт: \d{2}:\d{2} — https:\/\/ai\.test\.ru\/calls\/\d+\/report\?a=1&t=[A-Za-z0-9_-]+, \d{2}:\d{2} — https:.*, \d{2}:\d{2} — https:/);
    expect(block).toContain('❌ 4. Бюджет — не обсуждался');
    expect(block).toContain('⚪ 8. Работа с возражениями — не оценивался: возражений не было');
    expect(block).toContain('✅ 9. Следующий шаг с конкретной датой — замер назначен на четверг 12:00');
    expect(block).not.toContain('по скрипту');
    expect((await deps.scorecards.forCalls(ACC, (await deps.calls.list(ACC, { leadId: 90141 })).map((c) => c.id)))[0]?.steps[3]?.short).toBe('не обсуждался');
    expect(block).toContain('Что упустили: бюджет');
    expect(note.split('Следующий шаг: Замер.\n')).toHaveLength(2); // текст итога до блока не изменился
    expect(note).not.toContain('Делового разговора нет');
    expect(/[\u{10000}-\u{10FFFF}]/u.test(note)).toBe(false); // раздел 9.1.3
    // Ссылка из итога — та же подпись, что проверяет /calls/:id/report.
    const m = /calls\/(\d+)\/report\?a=1&t=([A-Za-z0-9_-]+)/.exec(block)!;
    expect(verifyCallReport('s3cr3t-s3cr3t-s3cr3t', ACC, Number(m[1]), m[2])).toBe(true);

    // Пересборка за закрытый день (calls-demo --rebuild): уже учтённые записи не отсеиваются.
    const dayCalls = (await deps.calls.list(ACC, { leadId: 90141 })).filter((c) => c.transcript && !('pending' in c.transcript));
    const g: Group = { key: 'lead:90141:2026-12-28', leadId: 90141, contactId: null, day: '2026-12-28', calls: dayCalls, items: [] };
    await fillGroupItems(deps, ACC, (await deps.settingsFor(ACC)).calls, amo, client, g, mskDayStart('2026-12-28'), NOW);
    expect(g.items.length).toBe(0);
    const g2: Group = { ...g, calls: dayCalls, items: [] };
    await fillGroupItems(deps, ACC, (await deps.settingsFor(ACC)).calls, amo, client, g2, mskDayStart('2026-12-28'), NOW, { includeSummarized: true });
    expect(g2.items.length).toBeGreaterThan(0);

    await new SettingsRepo(db).save(ACC, 1, widgetSettingsSchema.parse({ calls: { daySummaryTimeoutSec: 0, scorecard: { enabled: false } } }));
    expect(await scorecardBlock(dayDeps, ACC, dayCalls)).toEqual([]);
    await insertCall({ calledAt: new Date(NOW.getTime() - 60_000) });
    expect(await run()).toMatchObject({ enabled: false, picked: 0 });
  });
});
