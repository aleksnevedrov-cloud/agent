-- RFD-AI-AGENT-CALL-SCORECARD-ONE (раздел 11): шаг «Программирование разговора» исключён из скрипта — убираем его из
-- сохранённых настроек аккаунтов (в старых оценках он остаётся в steps и при выводе пропускается). Только данные.
UPDATE widget_settings w
SET settings = jsonb_set(
  w.settings,
  '{calls,scorecard,steps}',
  COALESCE((SELECT jsonb_agg(x) FROM jsonb_array_elements(w.settings #> '{calls,scorecard,steps}') x WHERE (x #>> '{}') NOT ILIKE 'Программирование разговора%'), '[]'::jsonb)
)
WHERE jsonb_typeof(w.settings #> '{calls,scorecard,steps}') = 'array';
