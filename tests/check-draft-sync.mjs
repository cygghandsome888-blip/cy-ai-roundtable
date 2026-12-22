import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { canFlushDraft, settleDraftReply } from "../client/src/draftSync.ts";

const draft = { sessionId: 3, draftText: "review", targetMemberIds: [9, 2] };
const reply = { accepted: false, draftRevision: 7, serverDraftText: "review", serverTargetIds: [2, 9] };

test("matching conflict reply acknowledges server revision without discarding useful membership order", () => {
  assert.deepEqual(settleDraftReply(draft, reply, 5), { kind: "synced", revision: 7 });
  assert.deepEqual(settleDraftReply(draft, reply, 9), { kind: "synced", revision: 9 });
  assert.deepEqual(draft.targetMemberIds, [9, 2]);
  assert.deepEqual(reply.serverTargetIds, [2, 9]);
});

test("real conflicts keep the local revision and block only the conflicted save", () => {
  assert.deepEqual(settleDraftReply(draft, { ...reply, serverDraftText: "remote" }, 5), { kind: "conflict", revision: 5 });
  assert.deepEqual(settleDraftReply(draft, { ...reply, serverTargetIds: [2] }, 5), { kind: "conflict", revision: 5 });
  assert.equal(canFlushDraft(draft, new Set(), new Set([3])), false);
  assert.equal(canFlushDraft(draft, new Set([3]), new Set()), false);
  assert.equal(canFlushDraft(draft, new Set([1]), new Set([2])), true);
});

test("app drains newer drafts after equivalent replies and drops stale queued drafts on remote choice", () => {
  const src = readFileSync(new URL("../client/src/App.tsx", import.meta.url), "utf8");
  const flush = src.slice(src.indexOf("const flushDraftSave"), src.indexOf("// 旧版本地排队"));
  assert.match(flush, /canFlushDraft\(pending, draftSaveInFlightRef\.current, draftConflictBlockedRef\.current\)[\s\S]+api\.saveDraft/);
  assert.match(flush, /outcome\.kind === "synced"[\s\S]+pendingDraftSavesRef\.current\.has\(pending\.sessionId\)\) flushDraftSave/);
  assert.match(flush, /draftConflictBlockedRef\.current\.add\(pending\.sessionId\)/);
  const remote = src.slice(src.indexOf('aria-label="使用服务端草稿"'), src.indexOf("}}>用服务端的"));
  assert.match(remote, /pendingDraftSavesRef\.current\.delete\(sessionId\)[\s\S]+draftConflictBlockedRef\.current\.delete\(sessionId\)[\s\S]+setDrafts/);
});
