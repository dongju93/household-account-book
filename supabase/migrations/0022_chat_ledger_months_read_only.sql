-- 0022_chat_ledger_months_read_only.sql
-- Make the chat ledger read strictly read-only.
--
-- 0021 called materialize_recurring for every month a question touched. For an
-- editor that inserts recurring occurrences into `transactions`, so merely
-- asking the chat about a month (including one five years back) wrote rows to
-- the ledger — breaking the "no AI feature mutates the ledger" invariant.
--
-- The read now sums only the rows that already exist. Months where an active
-- recurring item has no occurrence yet are still reported in `incompleteMonths`
-- (now for every caller, not just viewers), and the answer flags them as
-- 고정항목미반영 instead of silently under-counting.
--
-- Signature, grants, and the returned document shape are unchanged.

create or replace function public.chat_ledger_months(p_ledger uuid, p_months date[], p_today date)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_months date[];
begin
  if not public.is_ledger_member(p_ledger, 'viewer') then
    raise exception 'Not a member of this ledger' using errcode = '42501';
  end if;
  if p_today is null or p_months is null
    or cardinality(p_months) not between 1 and 24
    or exists (
      select 1 from unnest(p_months) m
      where m is null or extract(day from m) <> 1 or m > date_trunc('month', p_today)::date
    ) then
    raise exception 'Invalid chat month window' using errcode = '22023';
  end if;

  select array_agg(distinct m order by m) into v_months from unnest(p_months) m;

  return jsonb_build_object(
    'rows', coalesce((
      with spend as (
        select date_trunc('month', t.txn_date)::date as month, t.category_id, sum(t.amount) as amount
        from public.transactions t
        where t.ledger_id = p_ledger
          and t.txn_date >= v_months[1]
          and t.txn_date < (v_months[cardinality(v_months)] + interval '1 month')::date
          -- The current month is month-to-date: future-dated rows (including
          -- recurring occurrences whose day has not arrived) are not spent yet.
          and t.txn_date <= p_today
          and date_trunc('month', t.txn_date)::date = any (v_months)
        group by 1, 2
      ),
      -- Same resolution as applyCategoryMonthTargets: a 'custom' month row
      -- overrides the category's global budget/goal; otherwise the global applies.
      targets as (
        select m.month, c.id as category_id,
          coalesce(
            cmt.custom_amount,
            case c.type when 'expense' then c.budget_amount when 'saving' then c.goal_amount end
          ) as target
        from unnest(v_months) as m(month)
        join public.categories c
          on c.ledger_id = p_ledger and c.is_active and c.type in ('expense', 'saving')
        left join public.category_month_targets cmt
          on cmt.ledger_id = p_ledger and cmt.category_id = c.id
          and cmt.month = m.month and cmt.source = 'custom'
      ),
      keys as (
        select month, category_id from spend
        union
        select month, category_id from targets where target > 0
      )
      select jsonb_agg(
        jsonb_build_object(
          'month', to_char(k.month, 'YYYY-MM'),
          'category', c.name,
          'type', c.type,
          'amount', coalesce(s.amount, 0),
          'target', tg.target
        )
        order by k.month, c.type, c.sort_order, c.name
      )
      from keys k
      join public.categories c on c.id = k.category_id
      left join spend s on s.month = k.month and s.category_id = k.category_id
      left join targets tg on tg.month = k.month and tg.category_id = k.category_id
    ), '[]'::jsonb),
    -- Mirrors findMissingRecurringOccurrences: an active, in-range, non-skipped
    -- recurring item with no materialized occurrence. Non-empty for any month
    -- no screen has opened yet, since this read never materializes.
    'incompleteMonths', coalesce((
      select jsonb_agg(to_char(m, 'YYYY-MM') order by m)
      from unnest(v_months) m
      where exists (
        select 1 from public.recurring_items r
        where r.ledger_id = p_ledger
          and r.is_active
          and r.start_month <= m
          and (r.end_month is null or r.end_month >= m)
          and not exists (
            select 1 from public.recurring_skips s
            where s.recurring_id = r.id and s.occurrence_month = m
          )
          and not exists (
            select 1 from public.transactions t
            where t.recurring_id = r.id and t.occurrence_month = m and t.source = 'recurring'
          )
      )
    ), '[]'::jsonb)
  );
end;
$$;

revoke all on function public.chat_ledger_months(uuid, date[], date) from public, anon;
grant execute on function public.chat_ledger_months(uuid, date[], date) to authenticated;
