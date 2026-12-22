import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { mergeRecoveredQuotes, settleLocalQueue } from "../client/src/queueRecovery.ts";

const quote = (sessionId, messageId) => ({ sessionId, messageId });
const keyOf = x => String(x.messageId);

test("recovery keeps other sessions' quotes and deduplicates only within the target", () => {
  const other = Array.from({ length: 8 }, (_, i) => quote(2, i));
  const current = [...other, quote(1, 4)];
  const result = mergeRecoveredQuotes(current, [quote(1, 4), quote(1, 2), quote(1, 2)], 1, 8, keyOf);
  assert.deepEqual(result, [...current, quote(1, 2)]);
  assert.equal(current.length, 9);
});

test("overflow or a foreign quote rejects an entire copy", () => {
  const current = [quote(1, 1), quote(1, 2)];
  assert.equal(mergeRecoveredQuotes(current, [quote(1, 3), quote(1, 4)], 1, 3, keyOf), null);
  assert.equal(mergeRecoveredQuotes(current, [quote(2, 1)], 1, 3, keyOf), null);
  assert.deepEqual(current, [quote(1, 1), quote(1, 2)]);
});

test("out-of-order acknowledgments settle only the identified local row", () => {
  const first = { sessionId: 1, key: "same", status: "sending", error: "", content: "keep me" };
  const second = { sessionId: 2, key: "same", status: "sending", error: "", content: "remove me" };
  const afterSecond = settleLocalQueue([first, second], second);
  assert.deepEqual(afterSecond, [first]);
  assert.deepEqual(settleLocalQueue(afterSecond, first, "offline"), [
    { ...first, status: "failed", error: "offline" },
  ]);
});

test("hook-level callbacks settle concurrent rows; overflow cannot consume a recovery row", () => {
  const app = readFileSync(new URL("../client/src/App.tsx", import.meta.url), "utf8");
  const hook = app.slice(app.indexOf("const enqueueSend = useMutation"), app.indexOf("const cancelQueuedSend"));
  assert.equal((hook.match(/settleLocalQueue\(prev, \{ sessionId: args\.sessionId, key \}/g) ?? []).length, 2);
  assert.match(hook, /onSettled:[\s\S]+retryingLocalQueueRef\.current\.delete/);
  const restore = app.slice(app.indexOf('aria-label={`复制排队失败内容'), app.indexOf("}}>复制回输入框"));
  assert.match(restore, /mergeRecoveredQuotes[\s\S]+if \(!recovered\)[\s\S]+return;[\s\S]+setDrafts[\s\S]+setLocalQueueRows/);
  assert.doesNotMatch(restore, /enqueueSend|api\./);
});
