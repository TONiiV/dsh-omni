/** Dictionaries for the Subagents settings section. */

/** English copy for the Subagents section. */
export const en = {
  nav: 'Subagents',
  intro: 'Products this deployment can delegate a task to. Each one runs its own agent loop under its own account; the model it uses comes from its Host configuration.',
  loading: 'Loading providers…',
  unavailable: 'Could not read the subagent providers.',
  empty: 'No subagent providers are registered.',
  inheritsContext: 'Sees the parent conversation',
  isolatedContext: 'Runs without the parent conversation',
  refresh: 'Refresh models',
  refreshing: 'Refreshing…',
  refreshUnsupported: 'This product publishes no model list — set its model in the configuration file.',
  modelsEmpty: 'The provider reported no models it can serve.',
  modelsHeading: 'Models',
  contextWindow: 'Context',
  maxTokens: 'Max output',
  test: 'Test connection',
  testing: 'Testing…',
  testUnsupported: 'This provider cannot be tested.',
  testPassed: 'Working',
  testFailed: 'Not working',
  testDuration: '{ms} ms',
  // Both confirmations exist because these probes are billed work. Neither
  // states a task count: the roster reports whether a provider can be asked,
  // not how many candidates its Host configuration lists, so a number here
  // would be invented. The copy names the unit of cost instead.
  confirmRefreshTitle: 'Refresh {provider} models?',
  confirmRefreshBody: 'This product publishes no model list, so it is asked by running a real task for each configured candidate. That uses your {provider} account.',
  confirmTestTitle: 'Test {provider}?',
  confirmTestBody: 'This runs one real task against your {provider} account.',
  confirmRun: 'Run it',
  confirmCancel: 'Cancel',
  // The dialog's dismiss affordance is labelled apart from the footer
  // button so the two controls are not two identical 'Cancel' targets.
  confirmClose: 'Close',
}

/** Chinese copy for the Subagents section. */
export const zh: Record<SubagentsKey, string> = {
  nav: '子任务',
  intro: '本部署可以委派任务的产品。每个都在各自的账户下运行自己的 agent 循环；使用哪个模型由它的宿主配置决定。',
  loading: '正在加载提供方……',
  unavailable: '无法读取子任务提供方。',
  empty: '没有注册任何子任务提供方。',
  inheritsContext: '能看到父会话对话',
  isolatedContext: '不带父会话对话运行',
  refresh: '刷新模型',
  refreshing: '正在刷新……',
  refreshUnsupported: '该产品不公布模型列表 —— 请在配置文件中设置它的模型。',
  modelsEmpty: '该提供方未报告任何可用模型。',
  modelsHeading: '模型',
  contextWindow: '上下文',
  maxTokens: '最大输出',
  test: '测试连接',
  testing: '正在测试……',
  testUnsupported: '该提供方不支持测试。',
  testPassed: '可用',
  testFailed: '不可用',
  testDuration: '{ms} 毫秒',
  confirmRefreshTitle: '刷新 {provider} 的模型？',
  confirmRefreshBody: '该产品不公布模型列表，因此只能对每个已配置的候选项运行一次真实任务来询问。这会消耗你的 {provider} 账户额度。',
  confirmTestTitle: '测试 {provider}？',
  confirmTestBody: '这会在你的 {provider} 账户上运行一次真实任务。',
  confirmRun: '执行',
  confirmCancel: '取消',
  confirmClose: '关闭',
}

/** Dictionary keys this section owns. */
export type SubagentsKey = keyof typeof en
