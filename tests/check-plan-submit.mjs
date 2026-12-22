import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { clearSubmittedDraft, clearSubmittedSelection, createSubmitGuard, planFeedbackIsCurrent } from "../client/src/planSubmit.ts";

test("plan success only clears the original manual skill selection by identity", () => {
  const submitted = { sessionId: 1, skillId: 7 };
  assert.equal(clearSubmittedSelection(submitted, submitted), null);
  for (const next of [
    { sessionId: 1, skillId: 7 }, { sessionId: 1, skillId: 8 }, { sessionId: 2, skillId: 7 }, null,
  ]) assert.equal(clearSubmittedSelection(next, submitted), next);
  assert.equal(clearSubmittedSelection(submitted, null), submitted);
});

test("plan draft and feedback rules remain scoped even after navigation", () => {
  const drafts = { 1: "original\nadditional", 2: "new session" };
  assert.deepEqual(clearSubmittedDraft(drafts, 1, "original"), {1: "additional", 2: "new session"});
  assert.equal(planFeedbackIsCurrent(1, 1), true);
  assert.equal(planFeedbackIsCurrent(1, 2), false);
  assert.equal(planFeedbackIsCurrent(1, null), false);
  const lock = createSubmitGuard();
  assert.equal(lock.tryAcquire(), true);
  assert.equal(lock.tryAcquire(), false);
  lock.release();
  assert.equal(lock.tryAcquire(), true);
});

test("React wiring uses the submitted selection and gates stale notices, errors, and focus", () => {
  const app = readFileSync(new URL("../client/src/App.tsx", import.meta.url), "utf8");
  const submit = app.slice(app.indexOf("const skillSnapshot"), app.indexOf("// 等待生成（或上一条还在发送）"));
  assert.match(submit, /clearSubmittedSelection\(prev, skillSnapshot\)/);
  assert.match(submit, /planFeedbackIsCurrent\(planSessionId, displayedSessionIdRef\.current\)[\s\S]+refocusComposer\(planSessionId\)/);
  assert.doesNotMatch(submit, /onError:|setPendingSkill\(null\)/);
  assert.match(submit, /onSettled:[\s\S]+planSubmitGuardRef\.current\.release/);
  const mutation = app.slice(app.indexOf("const createPlan = useMutation"), app.indexOf("const controlPlan"));
  assert.equal((mutation.match(/planFeedbackIsCurrent\(args\.sessionId, displayedSessionIdRef\.current\)/g) ?? []).length, 2);
  assert.match(mutation, /void invalidate\(\)/);
  const focus = app.slice(app.indexOf("const refocusComposer"), app.indexOf("const steerSubmit"));
  assert.match(focus, /setTimeout\([\s\S]+planFeedbackIsCurrent\(expectedSessionId, displayedSessionIdRef\.current\)/);
});
