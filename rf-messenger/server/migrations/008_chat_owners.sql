-- Видимость чатов в разделе «Rf Messenger» (30.11.2026): менеджер видит свои чаты, администратор — все.
-- Владельцы чата — ответственный за контакт amoCRM, к которому привязан чат, и ответственные открытых сделок
-- этого контакта. Сверяются с amoCRM фоном (connectors, раз в 2 минуты).
ALTER TABLE chats ADD COLUMN amo_contact_id bigint;
ALTER TABLE chats ADD COLUMN owner_user_ids bigint[] NOT NULL DEFAULT '{}';
ALTER TABLE chats ADD COLUMN owners_synced_at timestamptz;
CREATE INDEX chats_owner_user_ids ON chats USING gin (owner_user_ids);
CREATE INDEX chats_owners_sync ON chats (owners_synced_at NULLS FIRST) WHERE amojo_chat_id IS NOT NULL;
