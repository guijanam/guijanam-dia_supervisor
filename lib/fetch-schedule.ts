// get_schedule_by_range RPC 호출 래퍼.
//
// 이 RPC 는 '전 직원 × 조회기간' 을 한 번에 돌려준다. 직원 261명 기준으로
// 한 달(연휴 짝 판정용 앞뒤 패딩 5일 포함 = 최대 41일)이면 1만 행을 넘긴다.
//   261명 × 41일 ≈ 10,700행
// 예전 호출부는 .range(0, 10000) 을 썼는데, PostgREST 의 range 는 초과분을
// 에러 없이 잘라 버린다. 그래서 staff_id 가 뒤쪽인 직원(244번째 이후)의
// 근무가 화면에서 조용히 사라졌다 — 달력이 '정상 로딩된 빈 화면' 이 됐다.
//
// 이를 1000행 페이지를 순차로 끝까지 받는 방식으로 고쳤더니 느려졌다.
// 페이지마다 RPC 가 처음부터 전체를 다시 계산하고(OFFSET 은 앞 행을 계산한 뒤
// 버린다) 요청도 하나씩 기다려서, 한 달 조회가 RPC 11회 + 왕복 11회가 됐다.
//
// 그래서 지금은:
//  1. get_schedule_by_range_json RPC(JSON 배열 하나를 반환)를 먼저 쓴다.
//     스칼라 반환은 max-rows 대상이 아니라 계산 1회·왕복 1회로 끝난다.
//     (supabase/migrations/20261208000000_schedule_by_range_json.sql)
//  2. 그 함수가 아직 없는 DB 라면 페이지네이션으로 받되, 첫 페이지에서 전체
//     행 수를 알아내 나머지 페이지를 병렬로 요청한다. 왕복 2회 수준.
//
// 원래 근무만 읽는다:
//  교번달력 앱이 DB 의 get_schedule_by_range 를 '앱 사용자의 교체·충당·근태를
//  덮어쓴 결과' 로 바꿨다(원본은 get_schedule_by_range_base 로 이름 변경).
//  그 결과는 다른 곳에서 계속 쓰지만, 이 웹(관리자·사용자 달력, 엑셀)은 원래
//  근무만 보여줘야 한다. 그래서 _base 계열을 먼저 쓰고, _base 가 없는 DB
//  (덮어쓰기 미적용 — 그때는 get_schedule_by_range 가 곧 원본)에서만 기존 함수로
//  내려간다. (supabase/migrations/20261214000000_schedule_base_json.sql)
import { supabase } from "@/lib/supabase";
import type { ScheduleRecord } from "@/lib/types";

// PostgREST 기본 max-rows 가 1000 인 배포가 흔하므로 그보다 크게 잡지 않는다.
const PAGE_SIZE = 1000;

// 무한 루프·과도한 병렬 요청 방지용 상한.
const MAX_PAGES = 100;

// 시도 순서. 앞의 것이 DB 에 없으면 다음으로 내려간다.
//  json=true  : JSON 배열 하나를 반환하는 래퍼(한 번에 받음)
//  json=false : 행 집합을 반환하는 원 함수(페이지로 나눠 받음)
const SOURCES = [
  { fn: "get_schedule_by_range_base_json", json: true },
  { fn: "get_schedule_by_range_base", json: false },
  { fn: "get_schedule_by_range_json", json: true },
  { fn: "get_schedule_by_range", json: false },
] as const;

// DB 에 없다고 한 번 확인한 함수는 다시 시도하지 않는다.
const unavailable = new Set<string>();

function isMissingFunction(error: { code?: string } | null): boolean {
  // PGRST202: 스키마 캐시에 함수가 없음. 42883: undefined_function.
  return error?.code === "PGRST202" || error?.code === "42883";
}

class MissingFunctionError extends Error {}

/**
 * 지정 기간의 원래 근무순서(교체·충당·근태 미반영)를 전 직원분 모두 가져온다.
 * 행 수 제한에 잘리지 않는다.
 */
export async function fetchScheduleByRange(
  startDate: string,
  endDate: string
): Promise<ScheduleRecord[]> {
  const params = { p_start_date: startDate, p_end_date: endDate };

  for (const [i, src] of SOURCES.entries()) {
    const isLast = i === SOURCES.length - 1;
    if (!isLast && unavailable.has(src.fn)) continue;
    try {
      return src.json
        ? await fetchJson(src.fn, params)
        : await fetchPaginated(src.fn, params);
    } catch (e) {
      if (!(e instanceof MissingFunctionError) || isLast) throw e;
      unavailable.add(src.fn);
    }
  }
  throw new Error("unreachable");
}

type RangeParams = { p_start_date: string; p_end_date: string };

async function fetchJson(fn: string, params: RangeParams) {
  const { data, error } = await supabase.rpc(fn, params);
  if (error) throw isMissingFunction(error) ? new MissingFunctionError(fn) : error;
  return (data ?? []) as ScheduleRecord[];
}

async function fetchPaginated(
  fn: string,
  params: RangeParams
): Promise<ScheduleRecord[]> {
  // 페이지 사이에 행 순서가 바뀌면 중복·누락이 생기므로 순서를 고정한다.
  const page = (from: number, withCount = false) =>
    supabase
      .rpc(fn, params, withCount ? { count: "exact" } : {})
      .order("staff_id", { ascending: true })
      .order("date", { ascending: true })
      .range(from, from + PAGE_SIZE - 1);

  const first = await page(0, true);
  if (first.error) {
    throw isMissingFunction(first.error)
      ? new MissingFunctionError(fn)
      : first.error;
  }
  const all = (first.data ?? []) as ScheduleRecord[];

  const total = first.count ?? all.length;
  const pageCount = Math.min(Math.ceil(total / PAGE_SIZE), MAX_PAGES);
  if (pageCount <= 1) return all;

  const rest = await Promise.all(
    Array.from({ length: pageCount - 1 }, (_, i) => page((i + 1) * PAGE_SIZE))
  );
  for (const r of rest) {
    if (r.error) throw r.error;
    all.push(...((r.data ?? []) as ScheduleRecord[]));
  }
  return all;
}
