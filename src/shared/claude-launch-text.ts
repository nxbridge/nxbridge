
export const CLAUDE_LAUNCH_DIAGNOSTICS={
  missingHandle:{zh:'Claude 启动后台时没有返回能对上的会话编号，启动记录先留着。',
    en:'Claude did not return a matching background session ID. The launch record was kept.'},
  manualOutcomeUnknown:{zh:'上次手动审批后台的启动结果不明，未重复启动。',
    en:'The previous manual-approval background launch outcome is unknown. No duplicate was started.'},
  manualReplacementUnverified:{zh:'还没确认原来的后台已经退出、新的后台已经启动，所以先没恢复原会话。',
    en:'The original background exit and replacement start remain unverified. The original session was not resumed.'},
  manualCopyPending:{zh:'新开的后台还没确认身份，所以先没恢复原会话。',
    en:'The new background session identity remains unverified. The original session was not resumed.'},
  identityUnverified:{zh:'还没确认后台 Claude 的会话身份。',
    en:'The background Claude session identity is still unverified.'},
  pending:{zh:'上次启动后台 Claude 的结果还在核对，核对完之前不会重复启动。',
    en:'Previous background Claude launch is still being verified; no duplicate start until then.'},
  unresolved:{zh:'上次启动后台 Claude 的结果一直没能确认。为免同一会话同时跑两份，nxbridge 不再自动重试，原来的记录保留。',
    en:'The previous background Claude launch outcome is still unverified. nxbridge kept the record and stopped automatic retries to avoid a second copy.'},
};
export const CLAUDE_UNRESOLVED_LAUNCH_NOTICE=CLAUDE_LAUNCH_DIAGNOSTICS.unresolved.zh;
