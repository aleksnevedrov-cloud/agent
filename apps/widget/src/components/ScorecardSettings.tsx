import type { WidgetSettings } from '../api.ts';
import { Field, linesToList, NumberInput } from './fields.tsx';
import { s } from './styles.ts';

type SC = WidgetSettings['calls']['scorecard'];

/**
 * RFD-AI-AGENT-CALL-SCORECARD: вкладка «Оценка звонков» — шаги скрипта продаж (утверждает заказчик), шкала оценки клиента, пороги.
 * RFD-AI-AGENT-CALL-SCORECARD-ONE: в итоге дня одна оценка за день по 10-балльной шкале и строка «Оценка клиента» по критериям;
 * правила расчёта показаны текстом (раздел 12).
 */
const RULES = [
  'Оценка за день (в итоге дня): по каждому шагу берётся лучший балл среди деловых звонков дня (2 — выполнен, 1 — частично, 0 — нет; ⚪ — не оценивался ни в одном). Балл = 10 × сумма баллов / (2 × число оценённых шагов), округление. Значок: ❌ ниже первого порога, ⚠️ между порогами, ✅ от второго.',
  'Оценка клиента (последняя строка блока): модель отмечает факты — потребность, бюджет, срок, кто решает, действие (замер, визит в салон, пришлёт размеры, заказ) и признак «нецелевой»; за день факты складываются по всем звонкам. Балл считает программа: 0 — ничего не выяснено; 1 — нецелевой; 2 — только потребность; 3 — потребность и часть остальных; 4 — все пять или заказ оформлен. Названия баллов — из шкалы ниже (первая строка — 0).',
  'Полный разбор каждого звонка с цитатами — по ссылке «Полный отчёт»; короткие причины у шагов — в примечании.',
];
export function ScorecardSettings({ value, onChange }: { value: SC; onChange: (patch: Partial<SC>) => void }) {
  return (
    <>
      <Field label="Оценка звонков" hint="Каждый деловой звонок длиннее минимальной длительности разбирается моделью по шагам скрипта: 2 — выполнен, 1 — частично, 0 — нет, «не оценивался» — с причиной. Отдельное примечание на звонок не пишется: отчёт по ссылке в журнале (запись «Оценка звонка»), в итоге дня — блок «Оценка за день» с разбором по шагам и строкой «Оценка клиента».">
        <label style={s.row}>
          <input type="checkbox" checked={value.enabled} onChange={(e) => onChange({ enabled: e.target.checked })} />
          Оценивать звонки
        </label>
      </Field>

      <Field label="Шаги скрипта" hint="По одному шагу в строке, порядок важен (проверяется «порядок шагов»). Черновик для дверей утверждает заказчик; шаг, который не всегда применим (возражения), модель помечает «не оценивался».">
        <textarea style={{ ...s.textarea, minHeight: 220 }} value={value.steps.join('\n')} onChange={(e) => onChange({ steps: linesToList(e.target.value).slice(0, 30) })} />
      </Field>

      <Field label="Как считается оценка">
        <div style={{ fontSize: 13, lineHeight: 1.45, color: '#3A4148', display: 'grid', gap: 6 }}>
          {RULES.map((t) => (
            <div key={t.slice(0, 20)}>{t}</div>
          ))}
        </div>
      </Field>

      <Field label="Шкала оценки клиента" hint="По одному названию в строке: первая строка — 0 баллов, последняя — максимум (по умолчанию 0–4: Не квалифицирован, Нецелевой, Холодный, Отложенный, Квалифицирован).">
        <textarea style={{ ...s.textarea, minHeight: 110 }} value={value.leadGrades.join('\n')} onChange={(e) => onChange({ leadGrades: linesToList(e.target.value).slice(0, 10) })} />
      </Field>

      <Field label="Пороги, %" hint="По проценту выполнения шагов: ниже первого — ❌ (в журнале «ниже порога»), не ниже второго — ✅ («хорошо»), между — ⚠️. Уведомления РОП — отдельным этапом.">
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
