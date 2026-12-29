/* eslint-disable no-console -- консольная утилита: вывод для заказчика */
import { loadEnv } from '@core/shared';
import { callReportUrl, formatScorecardText, runCallsDemo, runRefusalDemo, runScorecards } from '@core/calls';
import { buildCallsDeps } from './calls-deps.ts';

/**
 * Итог дня по одной сделке (RFD-AI-AGENT-CALLS-DEMO, DAY-FULL): звонки сделки и её контактов за день, расшифровка
 * (асинхронный SpeechKit, ожидание до 5 минут), лента дня из всех источников и итог тем же кодом, что calls-day-summary.
 * Без --post ничего не пишет в amoCRM и таблицы итогов — печатает хронологию (первые 30 записей), итог и стоимость.
 *
 *   docker compose exec worker node apps/worker/dist/calls-demo.js --lead <id сделки> [--date ГГГГ-ММ-ДД] [--post] [--account <id>]
 *
 * --rebuild (RFD-AI-AGENT-CALL-SCORECARD-DAYNOTE): текст итога за уже закрытый день заново, по всей ленте дня, с блоком
 * «Оценка по скрипту»; ничего не пишет (с --post не сочетается).
 *
 * С --refusal (RFD-AI-AGENT-REFUSAL-ANALYSIS) — анализ сделки при отказе за всю её жизнь: без --post только вывод, с --post —
 * примечание в сделку и строки в задачу администратора (один раз на переход).
 *
 *   docker compose exec worker node apps/worker/dist/calls-demo.js --lead <id сделки> --refusal [--post] [--full-timeline]
 *
 * --scorecard (RFD-AI-AGENT-CALL-SCORECARD): оценить по скрипту ещё не оценённые расшифрованные звонки сделки и напечатать отчёты
 * со ссылками (ничего в amoCRM не пишет; оценки сохраняются в call_scorecards, как и в плановом задании).
 *
 *   docker compose exec worker node apps/worker/dist/calls-demo.js --lead <id сделки> --scorecard
 *
 * --full-timeline (RFD-AI-AGENT-REFUSAL-REUSE): дни с готовым итогом дня передать полной лентой, как до правки, — для сравнения
 * старого и нового анализа по одной сделке.
 */
const args = parseArgs(process.argv.slice(2));
const leadId = Number(args.lead);
if (!Number.isInteger(leadId) || leadId <= 0) fail('укажите --lead <id сделки>');
const date = typeof args.date === 'string' ? args.date : undefined;
if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) fail('--date в формате ГГГГ-ММ-ДД');

const env = loadEnv();
const { deps, close } = buildCallsDeps(env);
try {
  const accounts = args.account ? [Number(args.account)] : await deps.accountIds();
  const accountId = accounts[0];
  if (!accountId) fail('подключённых аккаунтов нет');
  if (accounts.length > 1) console.log(`Аккаунтов несколько, берём ${accountId}; другой — --account <id>`);
  if (args.scorecard === true) {
    const calls = await deps.calls.list(accountId, { leadId, limit: 100 });
    if (!calls.length) fail(`у сделки ${leadId} нет звонков в таблице calls`);
    const r = await runScorecards(deps, accountId, { ids: calls.map((c) => c.id), limit: 100, publicUrl: env.PUBLIC_URL, secret: env.AMO_CLIENT_SECRET });
    console.log(`Оценено сейчас: ${r.scored} (не деловых ${r.nonBusiness}, ошибок ${r.errors}), стоимость ${Math.round(r.costRub * 100) / 100} ₽\n`);
    for (const c of calls) {
      const sc = await deps.scorecards.byCall(accountId, c.id);
      if (!sc) {
        console.log(`Звонок ${c.id}: оценки нет (${c.status}${c.durationSec < (await deps.settingsFor(accountId)).calls.minDurationSec ? ', короче минимума' : ''})\n`);
        continue;
      }
      console.log(formatScorecardText(sc, c));
      console.log(`Отчёт: ${callReportUrl(env.PUBLIC_URL, env.AMO_CLIENT_SECRET, accountId, c.id)}\n`);
    }
    await close();
    process.exit(0);
  }
  if (args.refusal === true) {
    const r = await runRefusalDemo(deps, { accountId, leadId, post: args.post === true, reuseDaySummaries: args['full-timeline'] !== true, out: (line) => console.log(line) });
    console.log(`\nИтого: записей ленты ${r.items} (в разбор ${r.used}), звонков ${r.calls}, без расшифровки ${r.notReady}${r.posted ? `, опубликовано: примечание ${r.posted.noteId}${r.posted.taskUpdated ? `, задача ${r.posted.taskId}` : ''}` : r.already ? ', уже было опубликовано' : ''}`);
    await close();
    process.exit(0);
  }
  const r = await runCallsDemo(deps, { accountId, leadId, date, post: args.post === true, rebuild: args.rebuild === true, out: (line) => console.log(line) });
  console.log(`\nИтого: день ${r.day || '—'}, звонков ${r.calls}, расшифровано ${r.transcribed}, не готово ${r.notReady}, записей ленты ${r.items} (новых ${r.newItems})${r.posted ? `, опубликовано: итог ${r.posted.summaryId}${r.posted.noteId ? `, примечание ${r.posted.noteId}` : ''}` : ''}`);
} finally {
  await close();
}

function parseArgs(argv: string[]): Record<string, string | true> {
  const out: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? '';
    if (!a.startsWith('--')) continue;
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      out[a.slice(2)] = next;
      i++;
    } else out[a.slice(2)] = true;
  }
  return out;
}

function fail(msg: string): never {
  console.error(`Ошибка: ${msg}`);
  process.exit(1);
}
