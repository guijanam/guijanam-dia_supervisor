-- get_schedule_by_range 결과를 JSON 배열 하나로 돌려주는 래퍼.
--
-- 기존 RPC 는 '전 직원 × 기간' 을 행 집합으로 돌려줘서 PostgREST max-rows(1000)
-- 에 걸린다. 그래서 클라이언트가 1000행씩 페이지를 나눠 받는데, 페이지마다
-- RPC 전체가 처음부터 다시 계산되고(OFFSET 은 앞 행을 계산한 뒤 버린다)
-- 요청도 순차라, 한 달 조회(약 1만 행)가 RPC 11회 + 왕복 11회가 됐다.
--
-- 스칼라(json) 반환은 max-rows 대상이 아니므로 한 번 계산·한 번 왕복으로 끝난다.
-- 원본 RPC 는 그대로 두고 감싸기만 하므로 근무 계산 로직에는 영향이 없다.
--
-- 원본 RPC 의 인자 타입(date/text)이 저장소에 기록돼 있지 않아서, 실제 정의를
-- 읽어 같은 타입으로 래퍼를 만든다. 승무소별 DB 에 그대로 실행해도 된다.
begin;
do $$
declare
  arg_types text;
begin
  select pg_get_function_identity_arguments(p.oid)
    into strict arg_types
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public'
     and p.proname = 'get_schedule_by_range';

  execute format($f$
    create or replace function public.get_schedule_by_range_json(%s)
    returns json
    language sql
    stable
    set search_path = public
    as $body$
      select coalesce(json_agg(t), '[]'::json)
      from public.get_schedule_by_range(p_start_date, p_end_date) t
    $body$
  $f$, arg_types);

  execute format(
    'grant execute on function public.get_schedule_by_range_json(%s) to anon, authenticated',
    arg_types
  );
end
$$;

notify pgrst, 'reload schema';
commit;
