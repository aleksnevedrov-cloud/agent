import type { WidgetPrincipal } from '@core/amo';
import { callReportUrl, formatScorecardText, renderScorecardHtml, verifyCallReport } from '@core/calls';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../deps.ts';

/**
 * RFD-AI-AGENT-CALL-SCORECARD, п. 1.7: полный отчёт об оценке звонка — страницей по ссылке /calls/<id>/report?a=<аккаунт>&t=<подпись>.
 * Токен — HMAC секрета интеграции по аккаунту и звонку (ссылку формирует воркер в журнале); без него или с неверным — 401.
 * Запрос к базе фильтруется по аккаунту из проверенной подписи. Страница — только текст с экранированием, без скриптов.
 */
const params = z.object({ id: z.coerce.number().int().positive() });
const query = z.object({ a: z.coerce.number().int().positive(), t: z.string().min(16).max(128) }).strict();

export function callsReportRoutes(app: FastifyInstance, deps: Deps) {
  app.get('/calls/:id/report', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req, reply) => {
    const p = params.safeParse(req.params);
    const q = query.safeParse(req.query);
    if (!p.success) return reply.code(404).type('text/plain; charset=utf-8').send('Нет такого отчёта');
    if (!q.success || !verifyCallReport(deps.env.AMO_CLIENT_SECRET, q.data.a, p.data.id, q.data.t)) return reply.code(401).type('text/plain; charset=utf-8').send('Ссылка недействительна');
    const row = await deps.scorecards.byCall(q.data.a, p.data.id);
    if (!row) return reply.code(404).type('text/plain; charset=utf-8').send('Оценки этого звонка ещё нет');
    const call = await deps.calls.get(q.data.a, p.data.id);
    const wantsText = /text\/plain/.test(String(req.headers.accept ?? '')) && !/text\/html/.test(String(req.headers.accept ?? ''));
    reply.header('cache-control', 'private, no-store').header('x-robots-tag', 'noindex');
    if (wantsText) return reply.type('text/plain; charset=utf-8').send(formatScorecardText(row, call ?? undefined));
    return reply.type('text/html; charset=utf-8').send(renderScorecardHtml(row, call ?? undefined));
  });
}

const leadParams = z.object({ leadId: z.coerce.number().int().positive() });

/** Виджет amo: оценки звонков сделки со ссылками на отчёты (токен виджета, аккаунт из него). */
export function widgetScorecardRoutes(api: FastifyInstance, deps: Deps, principal: (req: FastifyRequest) => WidgetPrincipal) {
  api.get('/leads/:leadId/scorecards', async (req, reply) => {
    const p = leadParams.safeParse(req.params);
    if (!p.success) return reply.code(400).send({ error: 'bad_lead' });
    const { accountId } = principal(req);
    const rows = await deps.scorecards.forLead(accountId, p.data.leadId);
    return {
      items: rows.map((r) => ({ id: r.id, callId: r.callId, calledAt: r.calledAt.toISOString(), managerId: r.managerId, business: r.business, percent: r.percent, score: r.score, maxScore: r.maxScore, leadGrade: r.leadGrade, leadGradeLabel: r.leadGradeLabel, summary: r.summary, reportUrl: callReportUrl(deps.env.PUBLIC_URL, deps.env.AMO_CLIENT_SECRET, accountId, r.callId) })),
    };
  });
}
