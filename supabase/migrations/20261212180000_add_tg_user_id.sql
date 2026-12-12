-- Store the Telegram account that submitted a field event.
alter table public.field_events
  add column if not exists tg_user_id bigint;
