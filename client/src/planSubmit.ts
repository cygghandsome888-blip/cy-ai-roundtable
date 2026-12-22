// 计划模式提交的防重复与快照清理。
//
// 计划生成是异步请求、等待期间草稿保留（失败不丢输入），
// 所以连按发送/回车可能重复建计划。同步守卫在发送入口
// 先占位：React state（isPending）要等渲染才生效，挡不住
// 同一 tick 内的连按；ref 守卫同步生效。成功回调只清
// 请求发起时的快照：等待期间新输入/新加引用不得被清。

export interface SubmitGuard {
  // 成功占位返回 true；已有请求在途返回 false。
  tryAcquire: () => boolean;
  release: () => void;
  readonly inFlight: boolean;
}

export function createSubmitGuard(): SubmitGuard {
  let inFlight = false;
  return {
    tryAcquire: () => {
      if (inFlight) return false;
      inFlight = true;
      return true;
    },
    release: () => {
      inFlight = false;
    },
    get inFlight() {
      return inFlight;
    },
  };
}

// 成功后清草稿：只清快照那一份。当前草稿与快照相同 → 清空；
// 在快照后又续写了新输入 → 只去掉快照前缀、保留新输入；
// 草稿已被改成别的内容 → 原样保留。
export function clearSubmittedDraft(
  drafts: Record<number, string>,
  sessionId: number,
  snapshot: string,
): Record<number, string> {
  const current = drafts[sessionId] ?? "";
  if (current === snapshot) return { ...drafts, [sessionId]: "" };
  if (snapshot && current.startsWith(snapshot)) {
    return { ...drafts, [sessionId]: current.slice(snapshot.length).replace(/^\n+/, "") };
  }
  return drafts;
}

// 成功后清引用：只清快照里那几条（按 keyOf 认），请求期间
// 新加的同会话引用保留，其它会话引用不动。
export function clearSubmittedQuotes<Q extends { sessionId: number }>(
  quotes: Q[],
  sessionId: number,
  snapshot: Q[],
  keyOf: (quote: Q) => string,
): Q[] {
  if (snapshot.length === 0) return quotes;
  const submittedKeys = new Set(snapshot.map(keyOf));
  return quotes.filter(
    (quote) => quote.sessionId !== sessionId || !submittedKeys.has(keyOf(quote)),
  );
}

// React stores a new selection object for each user choice. Equality by ID
// would clear an intentional re-selection of the same skill during a request.
export function clearSubmittedSelection<T extends object>(current: T | null, submitted: T | null): T | null {
  return current === submitted ? null : current;
}

export function planFeedbackIsCurrent(sessionId: number, displayedSessionId: number | null): boolean {
  return sessionId === displayedSessionId;
}
