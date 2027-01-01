import type { Db } from '@core/db';
import { mapCall, type CallRow } from './repo.ts';

/**
 * RFD-AI-AGENT-CALL-SCORECARD: таблица call_scorecards — оценка каждого делового звонка по шагам скрипта (миграция 029).
 * Каждый запрос фильтруется по account_id.
 */

export type StepScore = 0 | 1 | 2 | null;

export interface ScorecardStep {
  n: number;
  title: string;
  /** 2 — выполнен, 1 — частично, 0 — не выполнен, null — не оценивается (reason — почему). */
  score: StepScore;
  /** Цитата или факт из звонка. */
  evidence: string;
  reason: string | null;
  /** RFD-AI-AGENT-CALL-SCORECARD-STEPS, п. 2.4: короткая причина своими словами (≤ 120 знаков) для примечания; у старых оценок нет. */
  short?: string | null;
}

/** Ступень действия клиента (раздел 14.1): 0 ничего, 1 размеры/фото/адрес, 2 согласился на замер/визит, 3 замер проведён/был в салоне, 4 оформил/оплатил. */
export type ActionStep = 0 | 1 | 2 | 3 | 4;
/** Срочность: soon — ≤ 30 дней или спешит; later — позже / не горит; unknown — не выяснено. */
export type Urgency = 'soon' | 'later' | 'unknown';
/** Сравнивает ли с конкурентами: no — не сравнивает / выбрал нас; yes — смотрит конкурентов; unknown — не выяснено. */
export type Compares = 'no' | 'yes' | 'unknown';

/**
 * RFD-AI-AGENT-CALL-SCORECARD-ONE, раздел 12: что о клиенте выяснено в разговоре (BANT + действие). Модель только отмечает
 * факты; балл клиента (0–4) считает код — gradeOfCriteria. Хранится в call_scorecards.client; у оценок до этой правки там
 * старый блок из пяти пунктов — он читается как null.
 */
/** Пункт критерия: выяснено ли и почему (раздел 13: причина своими словами, до 120 знаков, без цитат). */
export interface Criterion {
  ok: boolean;
  why: string;
}

export interface ScorecardClient {
  need: Criterion;
  budget: Criterion;
  term: Criterion;
  urgency: { level: Urgency; why: string };
  decider: Criterion;
  compares: { level: Compares; why: string };
  action: { step: ActionStep; why: string };
  /** Нецелевой: не наш товар, регион, спам, ошиблись номером и т. п. */
  nonTarget: Criterion;
}

/**
 * Критерии из jsonb: текущая форма (разделы 13–14); форма a9943a1 (булевы поля, действие словом — причины пустые, срочность и
 * сравнение «не выяснено»); оценки до раздела 12 (блок из пяти пунктов {found, score, quote}) — п. 14.3.3: раскладываются по
 * пунктам из имеющихся данных (потребность ← need, бюджет ← money, срок ← term, действие ← readiness: готовность к замеру или
 * визиту — ступень 2; кто решает, срочность, сравнение — не выяснено; причины — без цитат), балл затем считает код. null — пусто.
 */
export function readScorecardClient(x: unknown): ScorecardClient | null {
  if (typeof x !== 'object' || x === null) return null;
  const o = x as Record<string, unknown>;
  const found = (v: unknown): boolean | null => (typeof v === 'object' && v !== null && typeof (v as { found?: unknown }).found === 'boolean' ? (v as { found: boolean }).found : null);
  const oldNeed = found(o.need);
  if (oldNeed !== null && found(o.money) !== null) {
    const f = (v: unknown, why: string): Criterion => ({ ok: found(v) === true, why: found(v) === true ? why : '' });
    const ready = found(o.readiness) === true;
    return { need: f(o.need, 'по оценке звонка'), budget: f(o.money, 'по оценке звонка'), term: f(o.term, 'по оценке звонка'), urgency: { level: 'unknown', why: 'в старой оценке не отмечалось' }, decider: { ok: false, why: 'в старой оценке не отмечалось' }, compares: { level: 'unknown', why: 'в старой оценке не отмечалось' }, action: { step: ready ? 2 : 0, why: ready ? 'готов к замеру или визиту (по оценке звонка)' : '' }, nonTarget: { ok: false, why: '' } };
  }
  const crit = (v: unknown): Criterion | null => (typeof v === 'boolean' ? { ok: v, why: '' } : typeof v === 'object' && v !== null && typeof (v as Criterion).ok === 'boolean' ? { ok: (v as Criterion).ok, why: String((v as Criterion).why ?? '') } : null);
  const lvl = <T extends string>(v: unknown, allowed: readonly T[], dflt: T): { level: T; why: string } => {
    const l = typeof v === 'object' && v !== null ? (v as { level?: unknown }).level : undefined;
    return { level: allowed.includes(l as T) ? (l as T) : dflt, why: typeof v === 'object' && v !== null ? String((v as { why?: unknown }).why ?? '') : '' };
  };
  const need = crit(o.need);
  const budget = crit(o.budget);
  const term = crit(o.term);
  const decider = crit(o.decider);
  const nonTarget = crit(o.nonTarget);
  const a = o.action;
  const kindStep: Record<string, ActionStep> = { none: 0, sizes: 1, measure: 2, visit: 2, order: 4 };
  let action: { step: ActionStep; why: string } | null = null;
  if (typeof a === 'string') action = { step: kindStep[a] ?? 0, why: '' };
  else if (typeof a === 'object' && a !== null) {
    const st = (a as { step?: unknown }).step;
    const kind = (a as { kind?: unknown }).kind;
    const step = typeof st === 'number' && st >= 0 && st <= 4 ? (Math.round(st) as ActionStep) : typeof kind === 'string' ? (kindStep[kind] ?? 0) : null;
    if (step !== null) action = { step, why: String((a as { why?: unknown }).why ?? '') };
  }
  if (!need || !budget || !term || !decider || !nonTarget || !action) return null;
  return { need, budget, term, urgency: lvl(o.urgency, ['soon', 'later', 'unknown'] as const, 'unknown'), decider, compares: lvl(o.compares, ['no', 'yes', 'unknown'] as const, 'unknown'), action, nonTarget };
}

export interface ScorecardNextStep {
  planned: boolean;
  date: string | null;
  text: string;
}

export interface ScorecardRow {
  id: number;
  accountId: number;
  callId: number;
  leadId: number | null;
  managerId: number | null;
  calledAt: Date;
  business: boolean;
  steps: ScorecardStep[];
  score: number | null;
  maxScore: number | null;
  percent: number | null;
  orderOk: boolean | null;
  client: ScorecardClient | null;
  leadGrade: number | null;
  leadGradeLabel: string | null;
  summary: string;
  strengths: string;
  missed: string;
  nextStep: ScorecardNextStep | null;
  provider: string | null;
  model: string | null;
  cost: Record<string, unknown> | null;
  createdAt: Date;
}

export type NewScorecard = Omit<ScorecardRow, 'id' | 'createdAt'>;

function mapRow(r: Record<string, unknown>): ScorecardRow {
  const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
  return {
    id: Number(r.id),
    accountId: Number(r.account_id),
    callId: Number(r.call_id),
    leadId: num(r.lead_id),
    managerId: num(r.manager_id),
    calledAt: r.called_at as Date,
    business: Boolean(r.business),
    steps: (r.steps as ScorecardStep[] | null) ?? [],
    score: num(r.score),
    maxScore: num(r.max_score),
    percent: num(r.percent),
    orderOk: r.order_ok === null || r.order_ok === undefined ? null : Boolean(r.order_ok),
    client: readScorecardClient(r.client),
    leadGrade: num(r.lead_grade),
    leadGradeLabel: (r.lead_grade_label as string | null) ?? null,
    summary: String(r.summary ?? ''),
    strengths: String(r.strengths ?? ''),
    missed: String(r.missed ?? ''),
    nextStep: (r.next_step as ScorecardNextStep | null) ?? null,
    provider: (r.provider as string | null) ?? null,
    model: (r.model as string | null) ?? null,
    cost: (r.cost as Record<string, unknown> | null) ?? null,
    createdAt: r.created_at as Date,
  };
}

export class ScorecardsRepo {
  constructor(private readonly db: Db) {}

  async insert(s: NewScorecard): Promise<number> {
    const { rows } = await this.db.query<{ id: string }>(
      `INSERT INTO call_scorecards (account_id, call_id, lead_id, manager_id, called_at, business, steps, score, max_score, percent, order_ok, client, lead_grade, lead_grade_label, summary, strengths, missed, next_step, provider, model, cost)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, $12::jsonb, $13, $14, $15, $16, $17, $18::jsonb, $19, $20, $21::jsonb)
       ON CONFLICT (call_id) DO UPDATE SET business = EXCLUDED.business, steps = EXCLUDED.steps, score = EXCLUDED.score, max_score = EXCLUDED.max_score, percent = EXCLUDED.percent, order_ok = EXCLUDED.order_ok, client = EXCLUDED.client, lead_grade = EXCLUDED.lead_grade, lead_grade_label = EXCLUDED.lead_grade_label, summary = EXCLUDED.summary, strengths = EXCLUDED.strengths, missed = EXCLUDED.missed, next_step = EXCLUDED.next_step, provider = EXCLUDED.provider, model = EXCLUDED.model, cost = EXCLUDED.cost, created_at = now()
       RETURNING id`,
      [s.accountId, s.callId, s.leadId, s.managerId, s.calledAt, s.business, JSON.stringify(s.steps), s.score, s.maxScore, s.percent, s.orderOk, JSON.stringify(s.client ?? {}), s.leadGrade, s.leadGradeLabel, s.summary, s.strengths, s.missed, JSON.stringify(s.nextStep ?? {}), s.provider, s.model, s.cost ? JSON.stringify(s.cost) : null],
    );
    return Number(rows[0]?.id ?? 0);
  }

  async byCall(accountId: number, callId: number): Promise<ScorecardRow | null> {
    const { rows } = await this.db.query('SELECT * FROM call_scorecards WHERE account_id = $1 AND call_id = $2', [accountId, callId]);
    return rows[0] ? mapRow(rows[0] as Record<string, unknown>) : null;
  }

  /** Оценки по списку звонков (для строки «Оценки звонков» в итоге дня). */
  async forCalls(accountId: number, callIds: number[]): Promise<ScorecardRow[]> {
    if (!callIds.length) return [];
    const { rows } = await this.db.query('SELECT * FROM call_scorecards WHERE account_id = $1 AND call_id = ANY($2::bigint[]) ORDER BY called_at ASC, id ASC', [accountId, callIds]);
    return rows.map((r) => mapRow(r as Record<string, unknown>));
  }

  async forLead(accountId: number, leadId: number, limit = 100): Promise<ScorecardRow[]> {
    const { rows } = await this.db.query('SELECT * FROM call_scorecards WHERE account_id = $1 AND lead_id = $2 ORDER BY called_at DESC, id DESC LIMIT $3', [accountId, leadId, limit]);
    return rows.map((r) => mapRow(r as Record<string, unknown>));
  }

  /** Расшифрованные деловые по длительности звонки без оценки — от старых к новым. */
  /** Неоценённые расшифрованные звонки; ids — только эти звонки (фильтр в запросе, до лимита: ручная оценка и пересборка старого дня). */
  async pendingCalls(accountId: number, o: { minDurationSec: number; since: Date; limit: number; ids?: number[] }): Promise<CallRow[]> {
    const { rows } = await this.db.query(
      `SELECT c.* FROM calls c
        LEFT JOIN call_scorecards s ON s.call_id = c.id
        WHERE c.account_id = $1 AND s.id IS NULL
          AND c.status IN ('transcribed', 'posted', 'analyzed')
          AND c.transcript IS NOT NULL AND NOT (c.transcript ? 'pending')
          AND c.duration_sec >= $2 AND c.called_at >= $3
          AND ($5::bigint[] IS NULL OR c.id = ANY($5::bigint[]))
        ORDER BY c.called_at ASC, c.id ASC LIMIT $4`,
      [accountId, o.minDurationSec, o.since, o.limit, o.ids ?? null],
    );
    return rows.map((r) => mapCall(r as Record<string, unknown>));
  }

  /** Список за период (для будущей сводки РОП и команд): по менеджеру — если задан. */
  async list(accountId: number, o: { since: Date; until: Date; managerId?: number | null; limit?: number }): Promise<ScorecardRow[]> {
    const params: unknown[] = [accountId, o.since, o.until];
    let where = 'account_id = $1 AND called_at >= $2 AND called_at < $3';
    if (o.managerId) {
      params.push(o.managerId);
      where += ` AND manager_id = $${params.length}`;
    }
    params.push(o.limit ?? 500);
    const { rows } = await this.db.query(`SELECT * FROM call_scorecards WHERE ${where} ORDER BY called_at DESC LIMIT $${params.length}`, params);
    return rows.map((r) => mapRow(r as Record<string, unknown>));
  }
}
