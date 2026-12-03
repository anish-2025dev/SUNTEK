-- Immutability and last-owner safety triggers (V4 §6 part 7, owner decision 5).

create or replace function umbrella.reject_append_only_mutation() returns trigger
language plpgsql as $$
begin
  raise exception 'append-only table %.% cannot be %', tg_table_schema, tg_table_name, tg_op
    using errcode = 'restrict_violation';
end $$;

create or replace trigger subscription_history_immutable
  before update or delete on umbrella.subscription_history
  for each row execute function umbrella.reject_append_only_mutation();
create or replace trigger audit_events_immutable
  before update or delete on umbrella.audit_events
  for each row execute function umbrella.reject_append_only_mutation();
create or replace trigger legal_hold_history_immutable
  before update or delete on umbrella.legal_hold_history
  for each row execute function umbrella.reject_append_only_mutation();
create or replace trigger agreement_acceptances_immutable
  before update or delete on umbrella.agreement_acceptances
  for each row execute function umbrella.reject_append_only_mutation();

-- Published/retired agreements are immutable, except the single published -> retired transition.
create or replace function umbrella.protect_published_agreement() returns trigger
language plpgsql as $$
begin
  if old.status <> 'draft' then
    if tg_op = 'UPDATE'
       and old.status = 'published' and new.status = 'retired'
       and (to_jsonb(new) - 'status') = (to_jsonb(old) - 'status') then
      return new;
    end if;
    raise exception 'published/retired agreement is immutable' using errcode = 'restrict_violation';
  end if;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end $$;

create or replace trigger published_agreement_immutable
  before update or delete on umbrella.product_agreements
  for each row execute function umbrella.protect_published_agreement();

-- Advisory lock key shared by the trigger and the membership service.
create or replace function umbrella.org_owner_lock_key(org uuid) returns bigint
language sql immutable as $$ select hashtextextended('umbrella.org-owner:' || org::text, 0) $$;

-- At least one active owner always remains. The org-scoped advisory lock serialises concurrent
-- demotions so two transactions can never each see "one other owner" and both proceed.
create or replace function umbrella.guard_last_active_owner() returns trigger
language plpgsql as $$
declare
  remaining integer;
begin
  if old.is_owner and old.status = 'active'
     and (tg_op = 'DELETE' or not new.is_owner or new.status <> 'active') then
    perform pg_advisory_xact_lock(umbrella.org_owner_lock_key(old.organization_id));
    select count(*) into remaining
      from umbrella.organization_memberships
     where organization_id = old.organization_id
       and membership_id <> old.membership_id
       and is_owner and status = 'active';
    if remaining = 0 then
      raise exception 'cannot remove or demote final active organization owner'
        using errcode = 'check_violation';
    end if;
  end if;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end $$;

create or replace trigger organization_memberships_last_owner
  before update or delete on umbrella.organization_memberships
  for each row execute function umbrella.guard_last_active_owner();

-- Keep products.updated_at honest.
create or replace function umbrella.touch_updated_at() returns trigger
language plpgsql as $$
begin
  new.updated_at := now();
  return new;
end $$;

create or replace trigger products_touch_updated_at
  before update on umbrella.products
  for each row execute function umbrella.touch_updated_at();
