-- 이 웹(지근·지휴 관리)은 '원래 근무' 만 보여준다.
--
-- 교번달력 앱이 동대문 DB 의 get_schedule_by_range 를 덮어쓰기 함수로 바꿨다.
-- 원본은 get_schedule_by_range_base 로 이름이 바뀌었고, 새 get_schedule_by_range 는
-- 앱 사용자가 올린 교체·충당·근태(app_turn_overrides)를 turn 에 덮어쓴다.
-- (DiaCalendar2 레포 docs/supabase/app_turn_overrides.sql)
--
-- 그 덮어쓴 결과는 앱·다른 화면에서 계속 쓰므로 그대로 둔다. 이 웹만 원본을
-- 읽도록, 원본을 JSON 배열 하나로 돌려주는 래퍼를 추가한다.
-- (get_schedule_by_range_json 과 같은 이유: 스칼라 반환은 max-rows 대상이 아니라
--  계산 1회·왕복 1회로 끝난다.)
--
-- get_schedule_by_range_base 가 없는 DB(덮어쓰기를 적용하지 않은 승무소)에서는
-- 아무것도 만들지 않는다. 그런 DB 에서는 get_schedule_by_range 자체가 원본이다.
-- 재실행해도 안전하다.
begin;
do $$
declare
  arg_types text;
begin
  select pg_get_function_identity_arguments(p.oid)
    into arg_types
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public'
     and p.proname = 'get_schedule_by_range_base';

  if arg_types is null then
    raise notice 'get_schedule_by_range_base 가 없어 건너뜁니다(이 DB 는 덮어쓰기 미적용).';
    return;
  end if;

  execute format($f$
    create or replace function public.get_schedule_by_range_base_json(%s)
    returns json
    language sql
    stable
    set search_path = public
    as $body$
      select coalesce(json_agg(t), '[]'::json)
      from public.get_schedule_by_range_base(p_start_date, p_end_date) t
    $body$
  $f$, arg_types);

  execute format(
    'grant execute on function public.get_schedule_by_range_base_json(%s) to anon, authenticated',
    arg_types
  );
end
$$;

notify pgrst, 'reload schema';
commit;

-- 확인 (읽기 전용): 오늘 이후 교체가 있는 직원의 turn 이 두 결과에서 달라야 한다.
-- select public.get_schedule_by_range_base_json(current_date, current_date) -> 0;
