/**
 * Plan execution status and result verification are different things.
 * The current server does not record verification, so these labels must
 * never imply that an output passed a test or was accepted by a reviewer.
 */
export const closedPlanLabel = "计划已收尾 · 产出未自动验收";

export function planStepStatusLabel(
  status: string,
  replyCount: number,
  failedMemberCount: number,
): string {
  switch (status) {
    case "done":
      return replyCount > 0
        ? `已收齐回复（${replyCount} 条） · 产出未自动验收`
        : "步骤已结算 · 产出未自动验收";
    case "skipped": return "已跳过";
    case "failed": return failedMemberCount > 0 ? `失败（待补 ${failedMemberCount} 位成员）` : "失败";
    case "running": return "执行中";
    case "draft": return "草稿";
    case "pending": return "等待执行";
    case "cancelled": return "已取消";
    default: return status;
  }
}
