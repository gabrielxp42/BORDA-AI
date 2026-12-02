begin;

create or replace function public.create_installment_agreement(
  p_client_id uuid,
  p_transactions jsonb,
  p_orders jsonb
)
returns void
language plpgsql
security invoker
set search_path = ''
as $$
declare
  owner_id uuid := auth.uid();
  locked_orders integer;
begin
  if owner_id is null or coalesce(jsonb_array_length(p_orders), 0) = 0
      or coalesce(jsonb_array_length(p_transactions), 0) = 0 then
    raise exception 'Informe os pedidos e as parcelas do acordo.';
  end if;

  perform 1
  from public.orders o
  join jsonb_to_recordset(p_orders) as proposed(id uuid) on proposed.id = o.id
  where o.user_id = owner_id and o.client_id = p_client_id
  order by o.id
  for update of o;
  get diagnostics locked_orders = row_count;

  if locked_orders <> jsonb_array_length(p_orders) or exists (
    select 1
    from jsonb_to_recordset(p_orders) as proposed(id uuid, expected_notes text, expected_status text, expected_amount numeric)
    join public.orders o on o.id = proposed.id
    where o.notes is distinct from proposed.expected_notes
      or o.payment_status::text is distinct from proposed.expected_status
      or o.total_amount is distinct from proposed.expected_amount
      or o.payment_status::text in ('paid', 'in_agreement')
      or coalesce(o.notes, '') ~* '"agreementId"|\[ACORDO COMERCIAL|\[ACORDO_ATIVO|Vinculado ao Acordo'
  ) or exists (
    select 1
    from public.financial_transactions t
    cross join jsonb_to_recordset(p_orders) as proposed(id uuid)
    where t.user_id = owner_id and t.type = 'income'
      and (t.category = 'Parcela de Acordo' or t.notes like '%"agreementId"%')
      and case when pg_input_is_valid(t.notes, 'jsonb') then
        (t.notes::jsonb->'associatedOrderIds') ? proposed.id::text
      end
  ) then
    raise exception 'Os pedidos mudaram ou já fazem parte de um acordo. Atualize a lista.';
  end if;

  insert into public.financial_transactions (
    user_id, type, amount, description, category, payment_method, date, due_date, status, notes
  )
  select owner_id, 'income', t.amount, t.description, t.category, t.payment_method,
    t.date, t.due_date, t.status, t.notes
  from jsonb_populate_recordset(null::public.financial_transactions, p_transactions) t;

  update public.orders o
  set payment_status = 'in_agreement', notes = proposed.notes
  from jsonb_to_recordset(p_orders) as proposed(id uuid, notes text)
  where o.id = proposed.id and o.user_id = owner_id and o.client_id = p_client_id;
  get diagnostics locked_orders = row_count;

  if locked_orders <> jsonb_array_length(p_orders) then
    raise exception 'Não foi possível vincular todos os pedidos ao acordo.';
  end if;
end;
$$;

revoke execute on function public.create_installment_agreement(uuid, jsonb, jsonb) from public, anon;
grant execute on function public.create_installment_agreement(uuid, jsonb, jsonb) to authenticated;

create or replace function public.settle_installment(
  p_id uuid,
  p_amount numeric,
  p_date date,
  p_paid_at timestamptz,
  p_method text,
  p_operator text,
  p_with_discount boolean default false
)
returns text
language plpgsql
security invoker
set search_path = ''
as $$
declare
  parcel public.financial_transactions%rowtype;
  meta jsonb;
  agreement_id text;
  received numeric;
begin
  select case when pg_input_is_valid(t.notes, 'jsonb') then t.notes::jsonb->>'agreementId' end
  into agreement_id
  from public.financial_transactions t
  where t.id = p_id and t.user_id = auth.uid();

  -- Different installments of the same agreement may be received concurrently.
  if agreement_id is not null then
    perform pg_advisory_xact_lock(hashtextextended(auth.uid()::text || ':' || agreement_id, 0));
  end if;

  select * into parcel
  from public.financial_transactions t
  where t.id = p_id and t.user_id = auth.uid() and t.type = 'income'
  for update;

  if not found then raise exception 'Lançamento não encontrado.'; end if;
  begin
    meta := coalesce(parcel.notes::jsonb, '{}'::jsonb);
  exception when invalid_text_representation then
    meta := '{}'::jsonb;
  end;
  if jsonb_typeof(meta) is distinct from 'object' then meta := '{}'::jsonb; end if;
  if parcel.status = 'paid' then raise exception 'Este lançamento já foi recebido.'; end if;

  received := round(coalesce(p_amount, parcel.amount), 2);
  if received <= 0 or received > parcel.amount or p_date is null or p_paid_at is null then
    raise exception 'Confira o valor ou a data do recebimento.';
  end if;

  if received < parcel.amount and coalesce(p_with_discount, false) then
    meta := meta || jsonb_build_object('discountAmount', parcel.amount - received);
  elsif received < parcel.amount then
    insert into public.financial_transactions (
      user_id, type, amount, description, category, payment_method, date, due_date, status, notes, order_id
    ) values (
      parcel.user_id, parcel.type, parcel.amount - received, parcel.description, parcel.category,
      parcel.payment_method, parcel.date, parcel.due_date, 'pending', parcel.notes, parcel.order_id
    );
    meta := meta || jsonb_build_object('partialReceipt', true);
  end if;

  update public.financial_transactions
  set amount = received, status = 'paid', date = p_date, payment_method = coalesce(p_method, parcel.payment_method),
    updated_at = now(),
    notes = (meta || jsonb_strip_nulls(jsonb_build_object('paidAt', p_paid_at, 'paidByOperator', p_operator)))::text
  where id = parcel.id;

  if agreement_id is not null and not exists (
    select 1 from public.financial_transactions t
    where t.user_id = parcel.user_id and t.type = 'income' and t.status is distinct from 'paid'
      and t.notes like '%' || agreement_id || '%'
      and case when pg_input_is_valid(t.notes, 'jsonb') then t.notes::jsonb->>'agreementId' = agreement_id end
  ) then
    with linked_orders as (
      select o.id, o.payment_status, o.created_at,
        btrim(regexp_replace(o.notes, '<!--PAYMENT_METADATA:.*?-->', '')) as clean_notes,
        substring(o.notes from '<!--PAYMENT_METADATA:(.*?)-->') as meta_text
      from public.orders o
      where o.user_id = parcel.user_id and o.notes like '%' || agreement_id || '%'
    ), parsed_orders as (
      select *, case when pg_input_is_valid(meta_text, 'jsonb') then meta_text::jsonb end as payment_meta
      from linked_orders
    ), settled_orders as (
      select p.id, p.clean_notes, p.payment_meta || jsonb_strip_nulls(jsonb_build_object(
        'agreementOriginalDeposit', coalesce(p.payment_meta->'agreementOriginalDeposit', deposit.entry->'amount',
          case when p.payment_status = 'in_agreement' then p.payment_meta->'depositAmount' end, '0'::jsonb),
        'agreementOriginalPaidAt', coalesce(p.payment_meta->'agreementOriginalPaidAt', deposit.entry->'timestamp',
          p.payment_meta->'paidAt', to_jsonb(p.created_at)),
        'agreementSettledAt', p_paid_at, 'paidAt', p_paid_at, 'paidByOperator', p_operator
      )) as updated_meta
      from parsed_orders p
      left join lateral (
        select entry
        from jsonb_array_elements(case when jsonb_typeof(p.payment_meta->'history') = 'array'
          then p.payment_meta->'history' else '[]'::jsonb end) with ordinality as h(entry, position)
        where entry->>'status' = 'half_paid'
        order by position desc limit 1
      ) deposit on true
      where p.payment_meta->>'agreementId' = agreement_id and p.payment_meta->>'agreementSettledAt' is null
    )
    update public.orders o
    set payment_status = 'paid', payment_method = coalesce(p_method, o.payment_method, 'pix'),
      notes = concat_ws(E'\n\n', nullif(s.clean_notes, ''), '<!--PAYMENT_METADATA:' || s.updated_meta::text || '-->')
    from settled_orders s
    where o.id = s.id and o.user_id = parcel.user_id;
  end if;

  return agreement_id;
end;
$$;

revoke execute on function public.settle_installment(uuid, numeric, date, timestamptz, text, text, boolean) from public, anon;
grant execute on function public.settle_installment(uuid, numeric, date, timestamptz, text, text, boolean) to authenticated;

commit;
