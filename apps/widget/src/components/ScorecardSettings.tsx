import type { WidgetSettings } from '../api.ts';
import { Field, linesToList, NumberInput } from './fields.tsx';
import { s } from './styles.ts';

type SC = WidgetSettings['calls']['scorecard'];

/**
 * RFD-AI-AGENT-CALL-SCORECARD: вкладка «Оценка звонков» — шаги скрипта продаж (утверждает заказчик), шкала оценки лида, пороги.
 * Оценка считается по каждому деловому звонку после расшифровки; отчёт — по ссылке из журнала, в итоге дня — строка с процентами.
 */
export function ScorecardSettings({ value, onChange }: { value: SC; onChange: (patch: Partial<SC>) => void }) {
  return (
    <>
      <Field label="Оценка звонков по скрипту" hint="Каждый деловой звонок длиннее минимальной длительности разбирается моделью по шагам скрипта: 2 — выполнен, 1 — частично, 0 — нет, «не оценивался» — с причиной. Примечание в сделку не пишется: отчёт по ссылке в журнале (запись «Оценка звонка»), в итоге дня — строка «Оценки звонков».">
        <label style={s.row}>
          <input type="checkbox" checked={value.enabled} onChange={(e) => onChange({ enabled: e.target.checked })} />
          Оценивать звонки
        </label>
      </Field>

      <Field label="Шаги скрипта" hint="По одному шагу в строке, порядок важен (проверяется «порядок шагов»). Черновик для дверей утверждает заказчик; шаг, который не всегда применим (возражения), модель помечает «не оценивался».">
        <textarea style={{ ...s.textarea, minHeight: 220 }} value={value.steps.join('\n')} onChange={(e) => onChange({ steps: linesToList(e.target.value).slice(0, 30) })} />
      </Field>

      <Field label="Шкала оценки лида" hint="По одному названию в строке: первая строка — 0 баллов, последняя — максимум.">
        <textarea style={{ ...s.textarea, minHeight: 110 }} value={value.leadGrades.join('\n')} onChange={(e) => onChange({ leadGrades: linesToList(e.target.value).slice(0, 10) })} />
      </Field>

      <Field label="Пороги, %" hint="Ниже первого — «ниже порога», не ниже второго — «хороший звонок» (пометки в журнале; уведомления РОП — отдельным этапом).">
        <div style={s.row}>
          <span>Плохой звонок ниже</span>
          <NumberInput value={value.lowThresholdPct} min={0} max={100} onChange={(x) => onChange({ lowThresholdPct: x ?? 71 })} />
          <span>Хороший от</span>
          <NumberInput value={value.goodThresholdPct} min={0} max={100} onChange={(x) => onChange({ goodThresholdPct: x ?? 80 })} />
        </div>
      </Field>
    </>
  );
}
