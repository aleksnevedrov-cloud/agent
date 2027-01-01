import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { signCallReport } from '@core/calls';
import { CLIENT_SECRET, setup } from './helpers.ts';

/** RFD-AI-AGENT-CALL-SCORECARD: отчёт об оценке звонка по подписанной ссылке — 401 без токена, 404 без оценки, страница с оценкой. */
const ACC = 31337;
let ctx: Awaited<ReturnType<typeof setup>>;

beforeAll(async () => {
  ctx = await setup();
  await ctx.deps.accounts.upsertInstalled({ id: ACC, subdomain: 'aleksnevedrov', accountDomain: 'aleksnevedrov.amocrm.ru' });
});
afterAll(async () => ctx.close());

describe('GET /calls/:id/report', () => {
  it('без токена и с чужим — 401; верный токен, но оценки нет — 404; есть оценка — HTML без скриптов, запрос по аккаунту из подписи', async () => {
    expect((await ctx.app.inject({ url: '/calls/5/report' })).statusCode).toBe(401);
    expect((await ctx.app.inject({ url: `/calls/5/report?a=${ACC}&t=wrong-token-wrong-token` })).statusCode).toBe(401);
    expect((await ctx.app.inject({ url: `/calls/5/report?a=${ACC}&t=${signCallReport(CLIENT_SECRET, 999, 5)}` })).statusCode).toBe(401); // подпись другого аккаунта
    const t = signCallReport(CLIENT_SECRET, ACC, 5);
    expect((await ctx.app.inject({ url: `/calls/5/report?a=${ACC}&t=${t}` })).statusCode).toBe(404);
    const [callId] = await ctx.deps.calls.insertNew(ACC, [{ noteId: 1, entity: 'lead', entityId: 777, direction: 'out', link: 'https://x/y.mp3', recordKey: 'k1', phone: '79990000000', durationSec: 120, callStatus: 4, calledAt: new Date('2026-12-28T09:00:00Z'), noteUpdatedAt: new Date(), managerId: 5, leadId: 777 }], 'async');
    await ctx.deps.scorecards.insert({ accountId: ACC, callId: callId as number, leadId: 777, managerId: 5, calledAt: new Date('2026-12-28T09:00:00Z'), business: true, steps: [{ n: 1, title: 'Приветствие', score: 2, evidence: 'Компания РФ-Двери <b>', reason: null }, { n: 2, title: 'Бюджет', score: 0, evidence: '', reason: null }], score: 2, maxScore: 4, percent: 50, orderOk: true, client: { need: { ok: true, why: 'три двери' }, budget: { ok: false, why: '' }, term: { ok: true, why: 'к январю' }, urgency: { level: 'unknown', why: '' }, decider: { ok: false, why: '' }, compares: { level: 'unknown', why: '' }, action: { step: 0, why: '' }, nonTarget: { ok: false, why: '' } }, leadGrade: 3, leadGradeLabel: 'Отложенный', summary: 'Суть.', strengths: 'Сильное.', missed: 'Упущено.', nextStep: { planned: false, date: null, text: '' }, provider: 'openai', model: 'gpt-5.2', cost: null });
    const ok = await ctx.app.inject({ url: `/calls/${callId}/report?a=${ACC}&t=${signCallReport(CLIENT_SECRET, ACC, callId as number)}` });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers['content-type']).toContain('text/html');
    expect(ok.headers['x-robots-tag']).toBe('noindex');
    expect(ok.body).toContain('Итого: 2 из 4 баллов = 50 %');
    expect(ok.body).toContain('Компания РФ-Двери &lt;b&gt;'); // экранирование
    expect(ok.body).toContain('(исходящий, 2:00), сделка 777');
    expect(ok.body).not.toContain('<script');
    const txt = await ctx.app.inject({ url: `/calls/${callId}/report?a=${ACC}&t=${signCallReport(CLIENT_SECRET, ACC, callId as number)}`, headers: { accept: 'text/plain' } });
    expect(txt.headers['content-type']).toContain('text/plain');
    expect(txt.body).toContain('Оценка клиента: 3 — Отложенный');
    expect(txt.body).toContain('✅ Срок — к январю');
  });
});
