import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import ts from "typescript";
import ExcelJS from "exceljs";

const require = createRequire(import.meta.url);
const root = path.resolve(import.meta.dirname, "..");
const Module = require("node:module");
const resolve = Module._resolveFilename;
Module._resolveFilename = function (name, ...args) {
  return resolve.call(this, name.startsWith("@/") ? path.join(root, name.slice(2)) : name, ...args);
};
Module._extensions[".ts"] = (module, filename) => {
  const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 }, fileName: filename,
  });
  module._compile(outputText, filename);
};
require.cache[path.join(root, "lib/supabase.ts")] = { exports: { supabase: {} } };
const { buildEmployeeMonthCells } = require("../lib/schedule-excel.ts");
const dates = ["2026-10-01", "2026-10-02", "2026-10-03", "2026-10-04"];
const args = {
  staffId: 1,
  maps: {
    dates,
    regularByStaff: new Map(dates.map((d, i) => [`1|${d}`, ["60~", "휴72", "60", "58"][i]])),
    displayByStaff: new Map(dates.map((d, i) => [`1|${d}`, ["60~", "휴72", "휴77", "58"][i]])),
    specialByStaff: new Map(), holidaySet: new Set(),
  },
  jigeunTurns: { dayTurns: ["60~"], nightTurns: ["휴72"] },
  weekendHolidayTurns: [],
};

test("엑셀 안보임은 주간·야간·운휴대기 원래 번호만 숨기고 표기·집계·색상 판정을 보존한다", () => {
  const baseline = buildEmployeeMonthCells(args);
  assert.deepEqual(baseline.cells.map((c) => c.text), ["60~ 지정(주)", "휴72 지(야)비", "60\n휴77", "58"]);
  for (const [key, index, expected] of [
    ["hideDayTurn", 0, "지정(주)"],
    ["hideNightTurn", 1, "지(야)비"],
    ["hideOriginalHolidayTurn", 2, "휴77"],
  ]) {
    const result = buildEmployeeMonthCells({ ...args, visibility: { [key]: true } });
    assert.equal(result.cells[index].text, expected);
    assert.deepEqual(result.totals, baseline.totals);
    result.cells.forEach((cell, i) => {
      const { text, ...metadata } = cell;
      const { text: originalText, ...originalMetadata } = baseline.cells[i];
      assert.deepEqual(metadata, originalMetadata);
      if (i !== index) assert.equal(text, originalText);
    });
  }
});

test("엑셀은 주말·공휴일 운휴 번호 앞에 '운휴'를 붙이고 평일 같은 번호와 집계·색상 판정은 그대로 둔다", () => {
  // 10-01(목) 평일, 10-02(금) 공휴일, 10-03(토), 10-04(일, 운휴대기 치환)
  const d = ["2026-10-01", "2026-10-02", "2026-10-03", "2026-10-04"];
  const regular = ["31", "31", "32", "33"];
  const display = ["31", "31", "32", "휴77"];
  const result = buildEmployeeMonthCells({
    staffId: 1,
    maps: {
      dates: d,
      regularByStaff: new Map(d.map((x, i) => [`1|${x}`, regular[i]])),
      displayByStaff: new Map(d.map((x, i) => [`1|${x}`, display[i]])),
      specialByStaff: new Map([["1|2026-10-03", "지휴"]]),
      holidaySet: new Set(["2026-10-02"]),
    },
    jigeunTurns: { dayTurns: [], nightTurns: [] },
    weekendHolidayTurns: ["31", "32", "33"],
  });
  assert.deepEqual(result.cells.map((c) => c.text), ["31", "운휴31", "운휴32\n지휴", "운휴33\n휴77"]);
  assert.deepEqual(result.cells.map((c) => c.turn), display);
  assert.equal(result.totals.weekendTurnCount, 3);
});

function exportFunction(name, deps) {
  const file = "components/admin-calendar.tsx";
  const source = readFileSync(path.join(root, file), "utf8");
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let initializer;
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(ast) === name) initializer = node.initializer;
    ts.forEachChild(node, visit);
  }
  visit(ast);
  assert.ok(initializer);
  const { outputText } = ts.transpileModule(`const run = ${initializer.getText(ast)};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
  });
  return new Function(...Object.keys(deps), `${outputText}\nreturn run;`)(...Object.values(deps));
}

test("숨김은 지근·지휴 신청 표기를 지우지 않고 연휴 치환 배지도 남긴다", () => {
  const maps = {
    ...args.maps,
    displayByStaff: new Map(args.maps.displayByStaff).set(`1|${dates[2]}`, "지(야)~"),
    specialByStaff: new Map([[`1|${dates[0]}`, "지근"], [`1|${dates[1]}`, "지휴"]]),
  };
  const baseline = buildEmployeeMonthCells({ ...args, maps });
  const hidden = buildEmployeeMonthCells({ ...args, maps, visibility: { hideDayTurn: true, hideNightTurn: true, hideOriginalHolidayTurn: true } });
  assert.deepEqual(hidden.cells.map((c) => c.text), ["지정(주)", "지휴", "지(야)~", "58"]);
  assert.deepEqual(hidden.totals, baseline.totals);
});

test("분기 신청현황 시트의 근무번호에도 같은 숨김 선택을 적용한다", () => {
  const { getTurnDisplay } = require("../lib/schedule-utils.ts");
  const { getJigeunKind, getJigeunExcelBadgeLabel } = require("../lib/types.ts");
  const run = exportFunction("buildRequestRoster", { getTurnDisplay, getJigeunKind, getJigeunExcelBadgeLabel, jigeunTurns: args.jigeunTurns });
  const maps = { ...args.maps, specialByStaff: new Map(dates.map((date) => [`1|${date}`, "지근"])) };
  const employees = [{ staff_id: 1, staff_name: "테스트직원" }];
  const roster = run(maps, employees, { hideDayTurn: true, hideNightTurn: true, hideOriginalHolidayTurn: true });
  assert.deepEqual(dates.map((date) => roster.get(date).지근[0]), ["테스트직원(지정(주))", "테스트직원(지(야)비)", "테스트직원(휴77)", "테스트직원(58)"]);
});

test("월간·분기 실제 xlsx 다운로드에 선택한 표시 옵션을 전달하고 배경색·합계를 유지한다", async () => {
  const { monthRestTotal } = require("../lib/schedule-excel.ts");
  const { getTurnExcelFill, getDayName, getDayExcelColor } = require("../lib/schedule-utils.ts");
  const { DEFAULT_EXCEL_FILL_COLORS } = require("../lib/types.ts");
  for (const quarterly of [false, true]) {
    const files = [];
    const run = exportFunction(quarterly ? "exportQuarterExcel" : "exportExcel", {
      ExcelJS, POSITIONS: ["기관사"], monthValue: "2026-10", quarterInfo: { year: 2026, quarter: 4 },
      holidayTurnRules: [], excelHolidayTurnRules: [], resolveExcelHolidayTurnRules: require("../lib/types.ts").resolveExcelHolidayTurnRules, jigeunTurns: args.jigeunTurns, excelNightTurns: [], resolveExcelJigeunTurns: require("../lib/types.ts").resolveExcelJigeunTurns, weekendHolidayTurns: [], excelColors: DEFAULT_EXCEL_FILL_COLORS,
      buildMonthMaps: async () => args.maps,
      fetchExportEmployees: async () => [{ staff_id: 1, staff_name: "테스트직원", employee_number: "00123", staff_position: "기관사" }],
      quarterMonths: () => ["10", "11", "12"].map((month) => ({ start: `2026-${month}-01` })),
      buildEmployeeMonthCells, monthRestTotal, getDayName, getDayExcelColor, getTurnExcelFill,
      buildRequestRoster: () => new Map(),
      downloadWorkbook: async (wb) => {
        const loaded = new ExcelJS.Workbook();
        await loaded.xlsx.load(await wb.xlsx.writeBuffer());
        files.push(loaded);
      },
    });
    await run();
    await run({ hideDayTurn: true, hideNightTurn: true, hideOriginalHolidayTurn: true });
    const column = quarterly ? 5 : 3;
    const original = files[0].getWorksheet("기관사");
    const hidden = files[1].getWorksheet("기관사");
    assert.deepEqual([0, 1, 2, 3].map((i) => hidden.getCell(2, column + i).value), ["지정(주)", "지(야)비", "휴77", "58"]);
    assert.equal(hidden.getCell("B2").value, original.getCell("B2").value);
    for (let i = 0; i < 4; i++) assert.deepEqual(hidden.getCell(2, column + i).fill, original.getCell(2, column + i).fill);
  }
});

test("엑셀에서만 야간 지정근무 휴71을 지정(야)로 표시한다", () => {
  const { getJigeunBadgeLabel } = require("../lib/types.ts");
  const maps = {
    ...args.maps,
    regularByStaff: new Map(args.maps.regularByStaff).set(`1|${dates[3]}`, "휴71"),
    displayByStaff: new Map(args.maps.displayByStaff).set(`1|${dates[3]}`, "휴71"),
  };
  const jigeunTurns = { dayTurns: ["60~"], nightTurns: ["휴71", "휴72"] };
  const shown = buildEmployeeMonthCells({ ...args, maps, jigeunTurns });
  assert.deepEqual(shown.cells.map((c) => c.text), ["60~ 지정(주)", "휴72 지(야)비", "60\n휴77", "휴71 지정(야)"]);
  const hidden = buildEmployeeMonthCells({ ...args, maps, jigeunTurns, visibility: { hideNightTurn: true } });
  assert.equal(hidden.cells[3].text, "지정(야)");
  assert.equal(getJigeunBadgeLabel("night", "휴71"), "지(야)");
});

test("주간 지정근무는 엑셀에서만 지정(주)로 표시한다", () => {
  const { getJigeunBadgeLabel, getJigeunExcelBadgeLabel } = require("../lib/types.ts");
  assert.equal(getJigeunExcelBadgeLabel("day", "60~"), "지정(주)");
  assert.equal(getJigeunBadgeLabel("day", "60~"), "지(주)");
});

test("지근 신청 칸은 엑셀에서 근무번호 없이 지정(주)로만 표시한다", () => {
  const maps = {
    ...args.maps,
    regularByStaff: new Map(args.maps.regularByStaff).set(`1|${dates[3]}`, "휴11"),
    displayByStaff: new Map(args.maps.displayByStaff).set(`1|${dates[3]}`, "휴11"),
    specialByStaff: new Map([[`1|${dates[1]}`, "지근"], [`1|${dates[3]}`, "지근"]]),
  };
  const result = buildEmployeeMonthCells({ ...args, maps });
  assert.equal(result.cells[1].text, "지정(주)");
  assert.equal(result.cells[3].text, "지정(주)");
  assert.equal(result.cells[3].special, "지근");
  assert.equal(result.totals.jigeunCount, 2);
});

test("엑셀용 운휴대기 규칙이 비면 화면 규칙을, 있으면 엑셀 규칙을 쓴다", () => {
  const { resolveExcelHolidayTurnRules } = require("../lib/types.ts");
  const screen = [{ from: ["58", "58~"], to: ["휴73", "휴74"] }];
  const excel = [{ from: ["58", "58~"], to: ["휴75", "휴76"] }];
  assert.equal(resolveExcelHolidayTurnRules(screen, []), screen);
  assert.equal(resolveExcelHolidayTurnRules(screen, excel), excel);
});

test("월간·분기 근무표 엑셀은 엑셀용 운휴대기 규칙으로 근무를 치환한다", async () => {
  const { DEFAULT_EXCEL_FILL_COLORS } = require("../lib/types.ts");
  const { resolveExcelHolidayTurnRules } = require("../lib/types.ts");
  const screenRules = [{ from: ["58", "58~"], to: ["휴73", "휴74"] }];
  const excelRules = [{ from: ["58", "58~"], to: ["휴75", "휴76"] }];
  for (const quarterly of [false, true]) {
    for (const [excelHolidayTurnRules, expected] of [[excelRules, excelRules], [[], screenRules]]) {
      const received = [];
      const run = exportFunction(quarterly ? "exportQuarterExcel" : "exportExcel", {
        ExcelJS, POSITIONS: ["기관사"], monthValue: "2026-10", quarterInfo: { year: 2026, quarter: 4 },
        holidayTurnRules: screenRules, excelHolidayTurnRules, resolveExcelHolidayTurnRules,
        jigeunTurns: args.jigeunTurns, excelNightTurns: [], resolveExcelJigeunTurns: require("../lib/types.ts").resolveExcelJigeunTurns, weekendHolidayTurns: [], excelColors: DEFAULT_EXCEL_FILL_COLORS,
        buildMonthMaps: async (_month, rules) => { received.push(rules); return args.maps; },
        fetchExportEmployees: async () => [],
        quarterMonths: () => ["10", "11", "12"].map((month) => ({ start: `2026-${month}-01` })),
        buildEmployeeMonthCells, monthRestTotal: () => 0, getDayName: () => "일", getDayExcelColor: () => null,
        getTurnExcelFill: () => null, buildRequestRoster: () => new Map(), downloadWorkbook: async () => {},
      });
      await run();
      assert.ok(received.length > 0);
      for (const rules of received) assert.equal(rules, expected);
    }
  }
});

test("엑셀용 야간 지정근무가 비면 화면 값을, 있으면 엑셀 값을 쓰고 주간은 화면 값을 유지한다", () => {
  const { resolveExcelJigeunTurns } = require("../lib/types.ts");
  const screen = { dayTurns: ["60~"], nightTurns: ["휴72"] };
  assert.deepEqual(resolveExcelJigeunTurns(screen, []), screen);
  assert.deepEqual(resolveExcelJigeunTurns(screen, ["58"]), { dayTurns: ["60~"], nightTurns: ["58"] });
});

test("월간·분기 근무표 엑셀은 엑셀용 야간 지정근무로 표기·배경색을 정한다", async () => {
  const types = require("../lib/types.ts");
  const { monthRestTotal } = require("../lib/schedule-excel.ts");
  const { getTurnExcelFill, getDayName, getDayExcelColor } = require("../lib/schedule-utils.ts");
  const screen = { dayTurns: ["60~"], nightTurns: ["휴72"] };
  for (const quarterly of [false, true]) {
    const files = [];
    const rosterTurns = [];
    const run = exportFunction(quarterly ? "exportQuarterExcel" : "exportExcel", {
      ExcelJS, POSITIONS: ["기관사"], monthValue: "2026-10", quarterInfo: { year: 2026, quarter: 4 },
      holidayTurnRules: [], excelHolidayTurnRules: [], resolveExcelHolidayTurnRules: types.resolveExcelHolidayTurnRules,
      jigeunTurns: screen, excelNightTurns: ["58"], resolveExcelJigeunTurns: types.resolveExcelJigeunTurns,
      weekendHolidayTurns: [], excelColors: types.DEFAULT_EXCEL_FILL_COLORS,
      buildMonthMaps: async () => args.maps,
      fetchExportEmployees: async () => [{ staff_id: 1, staff_name: "테스트직원", employee_number: "00123", staff_position: "기관사" }],
      quarterMonths: () => ["10", "11", "12"].map((month) => ({ start: `2026-${month}-01` })),
      buildEmployeeMonthCells, monthRestTotal, getDayName, getDayExcelColor, getTurnExcelFill,
      buildRequestRoster: (_maps, _employees, _visibility, turns) => { rosterTurns.push(turns); return new Map(); },
      downloadWorkbook: async (wb) => {
        const loaded = new ExcelJS.Workbook();
        await loaded.xlsx.load(await wb.xlsx.writeBuffer());
        files.push(loaded);
      },
    });
    await run();
    const ws = files[0].getWorksheet("기관사");
    const column = quarterly ? 5 : 3;
    // 휴72는 화면에서만 야간 지정근무, 58은 엑셀에서만 야간 지정근무.
    assert.equal(ws.getCell(2, column + 1).value, "휴72");
    assert.equal(ws.getCell(2, column + 3).value, "58 지(야)");
    assert.equal(ws.getCell(2, column + 3).fill.fgColor.argb, types.DEFAULT_EXCEL_FILL_COLORS.designated);
    if (quarterly) for (const turns of rosterTurns) assert.deepEqual(turns, { dayTurns: ["60~"], nightTurns: ["58"] });
  }
});
