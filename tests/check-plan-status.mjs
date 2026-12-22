import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { closedPlanLabel, planStepStatusLabel } from "../client/src/planStatus.ts";

test("settled steps show reply count, not successful verification", () => {
  assert.equal(planStepStatusLabel("done", 2, 0), "已收齐回复（2 条） · 产出未自动验收");
  assert.equal(planStepStatusLabel("done", 0, 0), "步骤已结算 · 产出未自动验收");
  assert.match(closedPlanLabel, /未自动验收/);
});

test("a skipped, failed or active step is not displayed as settled", () => {
  for (const [status, count, label] of [
    ["skipped", 0, "已跳过"],
    ["failed", 1, "失败（待补 1 位成员）"],
    ["failed", 0, "失败"],
    ["running", 0, "执行中"],
    ["pending", 0, "等待执行"],
    ["cancelled", 0, "已取消"],
  ]) {
    assert.equal(planStepStatusLabel(status, 0, count), label);
  }
});

test("both plan views and checkpoints retain the verification distinction", () => {
  const app = readFileSync(new URL("../client/src/App.tsx", import.meta.url), "utf8");
  assert.equal(app.match(/planStepStatusLabel\(step.status,/g)?.length, 2);
  assert.match(app, /item.kind === "plan" \? closedPlanLabel/);
  assert.match(app, /补建自动检查点；回复已归档，系统未自动验收产出/);
  const server = readFileSync(new URL("../server/src/actions.ts", import.meta.url), "utf8");
  assert.match(server, /计划收尾检查点[^"]+系统未自动验收产出/);
  assert.match(server, /计划收尾书签[^"]+系统未自动验收产出/);
});
