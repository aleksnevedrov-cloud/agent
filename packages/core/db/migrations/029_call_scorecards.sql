-- RFD-AI-AGENT-CALL-SCORECARD: оценка каждого делового звонка по шагам скрипта продаж (один вызов модели на звонок после
-- расшифровки). Итог дня и анализ отказа не меняются. Только добавление.
CREATE TABLE IF NOT EXISTS call_scorecards (
  id              bigserial PRIMARY KEY,
  account_id      bigint NOT NULL,
  call_id         bigint NOT NULL UNIQUE,
  lead_id         bigint,
  manager_id      bigint,
  called_at       timestamptz NOT NULL,
  -- false — делового разговора нет (ошиблись номером, автоответчик): шаги не оцениваются, процентов нет.
  business        boolean NOT NULL DEFAULT true,
  -- Шаги скрипта: [{n, title, score: 0|1|2|null, evidence, reason}] — score null = не оценивался (reason — почему).
  steps           jsonb NOT NULL DEFAULT '[]'::jsonb,
  score           integer,
  max_score       integer,
  percent         integer,
  order_ok        boolean,
  -- Блок «Клиент»: {money, term, need, interest, readiness: {found, score, quote}}.
  client          jsonb NOT NULL DEFAULT '{}'::jsonb,
  lead_grade      integer,
  lead_grade_label text,
  summary         text NOT NULL DEFAULT '',
  strengths       text NOT NULL DEFAULT '',
  missed          text NOT NULL DEFAULT '',
  -- Встреча / следующий шаг: {planned, date, text}.
  next_step       jsonb NOT NULL DEFAULT '{}'::jsonb,
  provider        text,
  model           text,
  cost            jsonb,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS call_scorecards_lead ON call_scorecards (account_id, lead_id, called_at DESC);
CREATE INDEX IF NOT EXISTS call_scorecards_manager ON call_scorecards (account_id, manager_id, called_at DESC);
