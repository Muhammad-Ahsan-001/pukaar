-- Pukaar F0 (docs/CONTRACT-PUKAAR.md §3.1): enum additions in their own migration, because a value added with
-- ALTER TYPE ... ADD VALUE cannot be used in the transaction that adds it. Everything here is idempotent.
--   user_role        + command                      (Command Centre: sees all incidents, no admin powers)
--   org_type         + hospital, blood_bank, pharmacy (owned by responder-role accounts)
--   report_category  + accident                     (crime / harassment stays 'safety')
--   attribute_source  new: where a report_attributes fact came from
--   conversation_mode new: Hamdard conversation channel

alter type public.user_role       add value if not exists 'command';
alter type public.org_type        add value if not exists 'hospital';
alter type public.org_type        add value if not exists 'blood_bank';
alter type public.org_type        add value if not exists 'pharmacy';
alter type public.report_category add value if not exists 'accident';

do $$
begin
  if not exists (
    select 1 from pg_type t join pg_namespace n on n.oid = t.typnamespace
    where n.nspname = 'public' and t.typname = 'attribute_source'
  ) then
    create type public.attribute_source as enum ('voice', 'photo', 'text', 'agent_question', 'responder');
  end if;

  if not exists (
    select 1 from pg_type t join pg_namespace n on n.oid = t.typnamespace
    where n.nspname = 'public' and t.typname = 'conversation_mode'
  ) then
    create type public.conversation_mode as enum ('realtime', 'turn', 'text');
  end if;
end
$$;
