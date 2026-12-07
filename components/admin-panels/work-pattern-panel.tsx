"use client";

import { useState, useEffect, useMemo, useCallback } from "react";
import { supabase } from "@/lib/supabase";
import type { WorkPattern, DiaTurnsSlot } from "@/lib/types";
import { DEFAULT_OFFICE_NAME } from "@/lib/types";
import {
  type ElementOp,
  type PatternAnchor,
  applyElementOp,
  isDestructiveOp,
  describeOp,
  validateElementValue,
  shiftFormatWarning,
  findBrokenAnchors,
  parsePgArray,
  toPgArray,
} from "@/lib/work-pattern";
import { cn } from "@/lib/utils";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import {
  Loader2,
  ChevronUp,
  ChevronDown,
  Pencil,
  Trash2,
  Plus,
  Copy,
} from "lucide-react";

interface PatternRow extends WorkPattern {
  userCount: number;
  // 사용 직원의 직책별 인원. 예) "기관사 140명"
  positionSummary: string;
}

interface AnchorRow extends PatternAnchor {
  staff_position: string;
}

const MAX_NAMES = 10;
const SLOTS: DiaTurnsSlot[] = [1, 2];

const slotColumn = (slot: DiaTurnsSlot) => `dia_turns${slot}` as const;

// 선택 키 `${office_name}|${slot}` → 조회 조건
function parsePatternId(id: string): { office: string; slot: DiaTurnsSlot } {
  const at = id.lastIndexOf("|");
  return { office: id.slice(0, at), slot: Number(id.slice(at + 1)) as DiaTurnsSlot };
}

// 교번 목록을 거르는 승무소명은 app_settings.office_name 에서 읽는다
// (예전에는 '동대문승무소' 가 여기 하드코딩되어 있어 다른 승무소 배포에서
//  목록이 조용히 비었다 — migrations.sql 섹션 20 참고).
//
// 한 DB 에 여러 승무소 교번이 섞여 있으면 남의 교번을 실수로 편집했을 때
// 그 승무소 직원 전원의 근무표가 밀리므로, 표시가 아니라 조회 단계에서
// 걸러낸다. 승무소별 Supabase 프로젝트가 분리된 정상 구조에서는 섞일 일이
// 없으므로 office_name 을 비워두면 필터 없이 전체가 보인다.
//
// 교번은 office 행마다 dia_turns1/2 두 칸으로 고정이라 생성·삭제·이름변경은
// 없다. 같은 배열을 seungmuso-dia-manager 도 편집하므로, 저장 직전 재조회
// 비교(낙관적 동시성)가 그쪽 수정도 함께 잡아낸다.

// 앵커 소실 경고 문구: 이름 10명까지 + 외 N명
function formatNames(names: string[]): string {
  if (names.length <= MAX_NAMES) return names.join(", ");
  return `${names.slice(0, MAX_NAMES).join(", ")} 외 ${names.length - MAX_NAMES}명`;
}

export function WorkPatternPanel() {
  const [patterns, setPatterns] = useState<PatternRow[]>([]);
  // app_settings.office_name. 빈 문자열이면 접두사 필터·검증을 적용하지 않는다.
  const [officePrefix, setOfficePrefix] = useState<string>(DEFAULT_OFFICE_NAME);
  const [listLoading, setListLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [usedFilter, setUsedFilter] = useState<"전체" | "사용중" | "미사용">(
    "전체"
  );
  const [sortBy, setSortBy] = useState<"name" | "count">("name");
  const [sortAsc, setSortAsc] = useState(true);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [anchors, setAnchors] = useState<AnchorRow[]>([]);
  const [anchorsLoading, setAnchorsLoading] = useState(false);
  // 낙관적 동시성 기준: 화면에 띄운 시점의 서버 배열
  const [snapshot, setSnapshot] = useState<string[] | null>(null);

  const [pendingOp, setPendingOp] = useState<ElementOp | null>(null);
  const [draftOp, setDraftOp] = useState<ElementOp | null>(null);
  const [elementDraft, setElementDraft] = useState("");

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const selected = patterns.find((p) => p.id === selectedId) ?? null;

  // 교번 목록 + 교번별 사용 직원 수 + 승무소명.
  // coworker_list 전체(약 300행)를 한 번 읽어 클라이언트에서 집계한다.
  // 교번마다 count 를 왕복하는 것보다 싸고 새 RPC/뷰가 필요 없다.
  //
  // 승무소명을 먼저 읽어야 목록 조회 필터를 정할 수 있으므로 설정 조회만
  // 선행시키고, 나머지 둘은 병렬로 받는다(왕복 1회 추가).
  const loadPatterns = useCallback(async () => {
    const setRes = await supabase
      .from("app_settings")
      .select("office_name")
      .eq("id", 1)
      .maybeSingle();
    if (setRes.error) throw setRes.error;
    const prefix =
      ((setRes.data as { office_name: string | null } | null)?.office_name ??
        DEFAULT_OFFICE_NAME).trim();

    // 승무소명이 비어 있으면 필터를 걸지 않는다(한 DB = 한 승무소인 경우).
    let officeQuery = supabase
      .from("office")
      .select("office_name, dia_turns1, dia_turns2");
    if (prefix) officeQuery = officeQuery.eq("office_name", prefix);

    const [officeRes, cwRes] = await Promise.all([
      officeQuery.order("office_name", { ascending: true }),
      supabase
        .from("coworker_list")
        .select("office_name, dia_turns_slot, staff_position"),
    ]);
    if (officeRes.error) throw officeRes.error;
    if (cwRes.error) throw cwRes.error;

    // 교번 키별 직책 → 인원
    const usage = new Map<string, Map<string, number>>();
    for (const row of (cwRes.data ?? []) as {
      office_name: string | null;
      dia_turns_slot: number | null;
      staff_position: string | null;
    }[]) {
      if (!row.office_name || !row.dia_turns_slot) continue;
      const key = `${row.office_name}|${row.dia_turns_slot}`;
      const byPos = usage.get(key) ?? new Map<string, number>();
      const pos = row.staff_position?.trim() || "직책없음";
      byPos.set(pos, (byPos.get(pos) ?? 0) + 1);
      usage.set(key, byPos);
    }

    const rows: PatternRow[] = [];
    for (const o of (officeRes.data ?? []) as Record<string, unknown>[]) {
      const office = String(o.office_name);
      for (const slot of SLOTS) {
        const id = `${office}|${slot}`;
        const byPos = usage.get(id) ?? new Map<string, number>();
        rows.push({
          id,
          office_name: office,
          slot,
          pattern_name: `${office} 교번${slot}`,
          shift_types: parsePgArray(o[slotColumn(slot)]),
          userCount: [...byPos.values()].reduce((a, b) => a + b, 0),
          positionSummary: [...byPos.entries()]
            .map(([pos, n]) => `${pos} ${n}명`)
            .join(" · "),
        });
      }
    }
    return { rows, prefix };
  }, []);

  useEffect(() => {
    let active = true;
    (async () => {
      setListLoading(true);
      try {
        const { rows, prefix } = await loadPatterns();
        if (active) {
          setPatterns(rows);
          setOfficePrefix(prefix);
        }
      } catch (err) {
        if (active)
          setError(err instanceof Error ? err.message : "교번 목록 로딩 실패");
      } finally {
        if (active) setListLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [loadPatterns]);

  // 선택한 교번을 쓰는 직원의 앵커(기준 근무번호) 목록
  useEffect(() => {
    if (!selectedId) {
      setAnchors([]);
      return;
    }
    let active = true;
    (async () => {
      setAnchorsLoading(true);
      try {
        const { office, slot } = parsePatternId(selectedId);
        const { data, error: aErr } = await supabase
          .from("coworker_list")
          .select("staff_id, staff_name, staff_position, reference_shift")
          .eq("office_name", office)
          .eq("dia_turns_slot", slot);
        if (aErr) throw aErr;
        if (active) setAnchors((data ?? []) as AnchorRow[]);
      } catch (err) {
        if (active)
          setError(err instanceof Error ? err.message : "직원 앵커 로딩 실패");
      } finally {
        if (active) setAnchorsLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [selectedId]);

  const selectPattern = (id: string) => {
    const p = patterns.find((x) => x.id === id);
    if (!p) return;
    setSelectedId(id);
    setSnapshot(p.shift_types);
    setError(null);
    setDone(null);
  };

  // 편집 전에 이미 깨져 있는 앵커(기존 파손도 노출할 가치가 있다)
  const preBroken = useMemo(() => {
    if (!selected) return [];
    return findBrokenAnchors(selected.shift_types, anchors);
  }, [selected, anchors]);

  // 확인 대기 중인 연산의 결과 미리보기
  const preview = useMemo(() => {
    if (!pendingOp || !selected) return null;
    const nextArr = applyElementOp(selected.shift_types, pendingOp);
    return { nextArr, broken: findBrokenAnchors(nextArr, anchors) };
  }, [pendingOp, selected, anchors]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return patterns
      .filter((p) => {
        if (q && !p.pattern_name.toLowerCase().includes(q)) return false;
        if (usedFilter === "사용중" && p.userCount === 0) return false;
        if (usedFilter === "미사용" && p.userCount > 0) return false;
        return true;
      })
      .sort((a, b) => {
        const cmp =
          sortBy === "name"
            ? a.pattern_name.localeCompare(b.pattern_name, "ko")
            : a.userCount - b.userCount;
        return sortAsc ? cmp : -cmp;
      });
  }, [patterns, search, usedFilter, sortBy, sortAsc]);

  // ---- 원소 연산 실행 (쓰기 직전 재조회 + 스냅샷 비교) ----
  const doApplyOp = async (op: ElementOp) => {
    if (!selectedId) return;
    setBusy(true);
    setError(null);
    try {
      const { office, slot } = parsePatternId(selectedId);
      const column = slotColumn(slot);
      const { data: fresh, error: rErr } = await supabase
        .from("office")
        .select(column)
        .eq("office_name", office)
        .single();
      if (rErr) throw rErr;

      const freshArr = parsePgArray((fresh as Record<string, unknown>)[column]);
      // 다른 관리자가 먼저 수정했으면 덮어쓰지 않는다
      if (snapshot === null || freshArr.join("\u0000") !== snapshot.join("\u0000")) {
        setPatterns((prev) =>
          prev.map((p) =>
            p.id === selectedId ? { ...p, shift_types: freshArr } : p
          )
        );
        setSnapshot(freshArr);
        setPendingOp(null);
        setError(
          "다른 관리자가 이 교번을 먼저 수정했습니다. 최신 순서로 새로 불러왔으니 다시 시도하세요."
        );
        return;
      }

      // 화면 사본이 아니라 서버에서 방금 읽은 배열에 연산을 적용해 쓴다
      const nextArr = applyElementOp(freshArr, op);
      const { error: uErr } = await supabase
        .from("office")
        .update({ [column]: toPgArray(nextArr) })
        .eq("office_name", office);
      if (uErr) throw uErr;

      setPatterns((prev) =>
        prev.map((p) =>
          p.id === selectedId ? { ...p, shift_types: nextArr } : p
        )
      );
      setSnapshot(nextArr);
      setPendingOp(null);
      const shiftNote = isDestructiveOp(op)
        ? " 이후 근무표가 한 칸씩 밀립니다."
        : "";
      setDone(`${describeOp(op, freshArr)}${shiftNote}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "저장 실패");
    } finally {
      setBusy(false);
    }
  };

  // 연산 요청 → 파괴적이거나 앵커가 깨지면 확인 모달, 아니면 즉시 저장
  const requestOp = (op: ElementOp) => {
    if (!selected) return;
    setError(null);
    setDone(null);
    const nextArr = applyElementOp(selected.shift_types, op);
    const broken = findBrokenAnchors(nextArr, anchors);
    // 앵커 소실 없는 순수 rename 은 확인 없이 저장한다.
    // 130칸 순환의 한 칸 변경까지 모달로 막으면 경고를 무시하는 습관이 생긴다.
    if (!isDestructiveOp(op) && broken.length === 0) {
      void doApplyOp(op);
      return;
    }
    setPendingOp(op);
  };

  // rename/insert 는 값 입력 모달을 먼저 띄운다
  const openDraft = (op: ElementOp) => {
    setError(null);
    setDone(null);
    setDraftOp(op);
    setElementDraft(op.kind === "rename" ? (selected?.shift_types[op.index] ?? "") : "");
  };

  const draftError = validateElementValue(elementDraft);
  const draftWarning = draftError ? null : shiftFormatWarning(elementDraft);

  const confirmDraft = () => {
    if (!draftOp || draftError) return;
    const value = elementDraft.trim();
    const op: ElementOp =
      draftOp.kind === "rename"
        ? { kind: "rename", index: draftOp.index, value }
        : { kind: "insert", index: draftOp.index, value };
    setDraftOp(null);
    requestOp(op);
  };

  const copyOrder = async () => {
    if (!selected) return;
    try {
      await navigator.clipboard.writeText(selected.shift_types.join(", "));
      setDone("현재 근무순서를 클립보드에 복사했습니다.");
    } catch {
      setError("클립보드 복사에 실패했습니다.");
    }
  };

  return (
    <div className="flex flex-1 flex-col min-w-0 gap-5 p-4 overflow-auto sm:p-6">
      <div className="border-b pb-4">
        <p className="text-sm text-muted-foreground">
          {officePrefix ? `${officePrefix} ` : ""}교번1·교번2의 근무순서를
          관리합니다. 직원이 어느 교번을 쓰는지는 직원 정보의 교번 번호로
          정해집니다. 근무순서는{" "}
          <b>순서 자체가 근무표를 만듭니다</b> — 칸을 삽입·삭제·이동하면 이 교번을
          쓰는 직원 전원의 근무표가 이후로 한 칸씩 밀립니다. 되돌리기가 없으니
          위험한 편집 전에는 &quot;현재 순서 복사&quot;로 백업하세요.
        </p>
      </div>

      {done && (
        <p className="text-sm font-medium text-green-600 dark:text-green-400">
          {done}
        </p>
      )}
      {error && <p className="text-destructive text-sm font-medium">{error}</p>}

      {/* 컨트롤 */}
      <div className="flex flex-wrap items-center gap-2">
        <Input
          type="text"
          placeholder="교번 이름 검색"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="h-9 max-w-xs flex-1 min-w-[140px]"
        />
        <div className="flex items-center rounded-md border p-0.5">
          {(["전체", "사용중", "미사용"] as const).map((f) => (
            <button
              key={f}
              type="button"
              onClick={() => setUsedFilter(f)}
              className={cn(
                "rounded px-3 py-1 text-sm font-medium transition-colors",
                usedFilter === f
                  ? "bg-primary text-primary-foreground"
                  : "text-muted-foreground hover:bg-accent"
              )}
            >
              {f}
            </button>
          ))}
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-9"
          onClick={() => {
            if (sortBy === "name") setSortAsc((v) => !v);
            else {
              setSortBy("name");
              setSortAsc(true);
            }
          }}
        >
          이름 {sortBy === "name" ? (sortAsc ? "↑" : "↓") : ""}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-9"
          onClick={() => {
            if (sortBy === "count") setSortAsc((v) => !v);
            else {
              setSortBy("count");
              setSortAsc(false);
            }
          }}
        >
          인원 {sortBy === "count" ? (sortAsc ? "↑" : "↓") : ""}
        </Button>
      </div>

      {/* 교번 목록 */}
      <div className="max-w-3xl divide-y overflow-hidden rounded-md border">
        {listLoading && (
          <p className="text-muted-foreground text-sm text-center py-6">
            교번 목록 로딩 중...
          </p>
        )}
        {!listLoading && filtered.length === 0 && (
          <p className="text-muted-foreground text-sm text-center py-6">
            검색 결과가 없습니다.
          </p>
        )}
        {!listLoading &&
          filtered.map((p) => (
            <button
              type="button"
              key={p.id}
              onClick={() => selectPattern(p.id)}
              className={cn(
                "flex min-h-14 w-full items-center justify-between gap-2 px-4 py-3 text-left text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                selectedId === p.id ? "bg-accent" : "hover:bg-accent/50"
              )}
            >
              <span className="font-medium">{p.pattern_name}</span>
              <span className="text-muted-foreground text-xs whitespace-nowrap">
                {p.shift_types.length}칸 ·{" "}
                {p.userCount > 0 ? (
                  <span className="text-foreground font-medium">
                    {p.positionSummary} 사용중
                  </span>
                ) : (
                  "미사용"
                )}
              </span>
            </button>
          ))}
      </div>

      {/* 선택한 교번 상세 */}
      {selected && (
        <div className="flex flex-col gap-4 rounded-md border bg-secondary/25 p-4 sm:p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-bold">{selected.pattern_name}</h3>
              <p className="text-xs text-muted-foreground">
                {selected.shift_types.length}칸 ·{" "}
                {anchorsLoading ? "직원 확인 중..." : `직원 ${selected.userCount}명`}
              </p>
            </div>
            <div className="flex items-center gap-1">
              <Button
                variant="outline"
                size="sm"
                className="gap-1"
                onClick={copyOrder}
              >
                <Copy className="h-3.5 w-3.5" />
                현재 순서 복사
              </Button>
            </div>
          </div>

          {preBroken.length > 0 && (
            <div className="rounded-md border border-destructive/50 bg-destructive/10 p-2 text-xs">
              <p className="font-semibold text-destructive">
                기준 근무번호가 이 교번에 없는 직원이 있습니다 (근무표 계산 불가)
              </p>
              {preBroken.map((b) => (
                <p key={b.shift} className="text-destructive">
                  {b.shift}: {formatNames(b.names)}
                </p>
              ))}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              size="xs"
              onClick={() => openDraft({ kind: "insert", index: 0, value: "" })}
            >
              맨 앞에 삽입
            </Button>
          </div>

          {selected.shift_types.length === 0 ? (
            <p className="text-muted-foreground text-sm text-center py-6">
              근무순서가 비어 있습니다. &quot;맨 앞에 삽입&quot;으로 첫 칸을
              추가하세요.
            </p>
          ) : (
            <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-2">
              {selected.shift_types.map((v, i) => (
                <div
                  key={`${i}-${v}`}
                  className="rounded-md border p-1.5 flex flex-col gap-1"
                >
                  <span className="text-xs text-muted-foreground">#{i}</span>
                  <span className="font-mono text-sm truncate" title={v}>
                    {v}
                  </span>
                  <div className="flex items-center gap-0.5">
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      title="한 칸 앞으로"
                      disabled={i === 0 || busy}
                      onClick={() =>
                        requestOp({ kind: "move", index: i, delta: -1 })
                      }
                    >
                      <ChevronUp />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      title="한 칸 뒤로"
                      disabled={i === selected.shift_types.length - 1 || busy}
                      onClick={() =>
                        requestOp({ kind: "move", index: i, delta: 1 })
                      }
                    >
                      <ChevronDown />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      title="근무번호 수정"
                      disabled={busy}
                      onClick={() =>
                        openDraft({ kind: "rename", index: i, value: v })
                      }
                    >
                      <Pencil />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      title="이 칸 뒤에 삽입"
                      disabled={busy}
                      onClick={() =>
                        openDraft({ kind: "insert", index: i + 1, value: "" })
                      }
                    >
                      <Plus />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      title="삭제"
                      disabled={busy}
                      onClick={() => requestOp({ kind: "delete", index: i })}
                    >
                      <Trash2 />
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* 값 입력 모달 (rename / insert) */}
      <Dialog
        open={draftOp !== null}
        onOpenChange={(o) => {
          if (!o && !busy) setDraftOp(null);
        }}
      >
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>
              {draftOp?.kind === "rename" ? "근무번호 수정" : "근무번호 삽입"}
            </DialogTitle>
            <DialogDescription>
              {draftOp && selected
                ? draftOp.kind === "rename"
                  ? `#${draftOp.index} 의 근무번호를 바꿉니다. 순환 중 이 한 칸만 바뀝니다.`
                  : draftOp.index === 0
                    ? "맨 앞에 새 칸을 넣습니다. 이후 근무표가 한 칸씩 밀립니다."
                    : `#${draftOp.index - 1} 뒤에 새 칸을 넣습니다. 이후 근무표가 한 칸씩 밀립니다.`
                : null}
            </DialogDescription>
          </DialogHeader>

          <div className="flex flex-col gap-3">
            <label className="flex flex-col gap-1 text-sm">
              <span className="font-medium">근무번호</span>
              <Input
                type="text"
                autoFocus
                value={elementDraft}
                placeholder="예) 56, 52~, 휴22, 대11~"
                onChange={(e) => setElementDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !draftError) confirmDraft();
                }}
                className="h-9 font-mono"
              />
            </label>
            {draftError && elementDraft.length > 0 && (
              <p className="text-destructive text-xs font-medium">
                {draftError}
              </p>
            )}
            {draftWarning && (
              <p className="text-xs font-medium text-amber-600 dark:text-amber-400">
                {draftWarning}
              </p>
            )}
            <div className="grid grid-cols-2 gap-2 pt-1">
              <Button variant="outline" onClick={() => setDraftOp(null)}>
                취소
              </Button>
              <Button onClick={confirmDraft} disabled={draftError !== null}>
                확인
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* 파괴적 연산 확인 모달 */}
      <Dialog
        open={pendingOp !== null}
        onOpenChange={(o) => {
          if (!o && !busy) setPendingOp(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="text-destructive">
              근무표 변경 확인
            </DialogTitle>
            <DialogDescription>
              {pendingOp && selected
                ? describeOp(pendingOp, selected.shift_types)
                : null}
            </DialogDescription>
          </DialogHeader>

          <div className="flex flex-col gap-3 text-sm">
            {selected && selected.userCount > 0 && pendingOp && isDestructiveOp(pendingOp) && (
              <p>
                이 교번을 사용하는{" "}
                <span className="font-semibold text-foreground">
                  {selected.userCount}명
                </span>
                의 근무표가 이후로 한 칸씩 밀립니다. 되돌리기는 없습니다.
              </p>
            )}
            {preview && preview.broken.length > 0 && (
              <div className="rounded-md border border-destructive/50 bg-destructive/10 p-2 text-xs">
                <p className="font-semibold text-destructive">
                  이 직원들의 기준 근무번호가 배열에서 사라져 근무표가 계산되지
                  않습니다
                </p>
                {preview.broken.map((b) => (
                  <p key={b.shift} className="text-destructive">
                    {b.shift}: {formatNames(b.names)}
                  </p>
                ))}
              </div>
            )}
            <div className="grid grid-cols-2 gap-2">
              <Button
                variant="outline"
                disabled={busy}
                onClick={() => setPendingOp(null)}
              >
                취소
              </Button>
              <Button
                variant="destructive"
                disabled={busy}
                onClick={() => pendingOp && doApplyOp(pendingOp)}
              >
                {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : "변경"}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
