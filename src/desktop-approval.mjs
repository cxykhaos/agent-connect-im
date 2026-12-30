function shorten(text, limit) {
  const chars = Array.from(text);
  return chars.length <= limit ? text : chars.slice(0, limit - 1).join('') + '…';
}

function asObject(value) {
  return value && typeof value === 'object' ? value : undefined;
}

function pick(source, ...keys) {
  if (!source) return undefined;
  for (const key of keys) {
    if (source[key] != null) return source[key];
  }
}

export function describeExecApproval(exec = {}) {
  const operation = exec.operation && typeof exec.operation === 'object' ? exec.operation : exec;
  for (const key of ['command', 'cmd', 'shellCommand', 'executable', 'summary', 'description']) {
    const value = operation[key] ?? exec[key];
    if (typeof value === 'string' && value.trim()) return shorten(value.trim(), 720);
  }
  const cwd = operation.cwd ?? exec.cwd;
  if (typeof cwd === 'string' && cwd.trim()) return '工作目录：' + shorten(cwd.trim(), 720);
  try {
    const brief = JSON.stringify(exec);
    if (brief.length <= 720) return brief;
  } catch {}
  return '（未能解析命令内容）';
}

export function approvalNotice({ approved, fullAccess, permission, detail }) {
  const mode = fullAccess ? '无沙箱' : '沙箱（' + permission + '）';
  const verdict = approved ? '已自动允许执行' : '已自动拒绝执行';
  const hint = approved
    ? (fullAccess ? '\n无需在客户端点批准，桥接已代你确认。' : '')
    : '\n当前为只读沙箱，命令未执行。需要执行时可发 /无沙箱 后重试。';
  return '【审批】' + mode + ' · ' + verdict + '\n' + detail + hint;
}

function questionSource(item = {}) {
  const nested = asObject(item.question);
  if (!nested) return item;
  if (nested.case && nested.value != null) return { [nested.case]: nested.value, ...item };
  return { ...item, ...nested };
}

export function pendingQuestion(item = {}) {
  const source = questionSource(item);
  const execApproval = pick(source, 'execApproval', 'exec_approval');
  if (execApproval) return { kind: 'execApproval', value: execApproval };
  const workspaceHookApproval = pick(source, 'workspaceHookApproval', 'workspace_hook_approval');
  if (workspaceHookApproval) return { kind: 'workspaceHookApproval', value: workspaceHookApproval };
  const mcpElicitation = pick(source, 'mcpElicitation', 'mcp_elicitation');
  if (mcpElicitation) return { kind: 'mcpElicitation', value: mcpElicitation };
  const interactionQuery = pick(source, 'interactionQuery', 'interaction_query');
  if (interactionQuery) return { kind: 'interactionQuery', value: interactionQuery };
}

function queryCase(query = {}) {
  if (query.query?.case) return { name: query.query.case, value: query.query.value, id: query.id };
  const names = [
    ['webSearchRequestQuery', 'web_search_request_query'],
    ['askQuestionInteractionQuery', 'ask_question_interaction_query'],
    ['switchModeRequestQuery', 'switch_mode_request_query'],
    ['createPlanRequestQuery', 'create_plan_request_query'],
    ['setupVmEnvironmentArgs', 'setup_vm_environment_args'],
    ['webFetchRequestQuery', 'web_fetch_request_query'],
    ['prManagementRequestQuery', 'pr_management_request_query'],
    ['mcpAuthRequestQuery', 'mcp_auth_request_query'],
    ['generateImageRequestQuery', 'generate_image_request_query'],
    ['replaceEnvArgs', 'replace_env_args'],
    ['connectScmRequestQuery', 'connect_scm_request_query']
  ];
  for (const [camel, snake] of names) {
    const value = pick(query, camel, snake);
    if (value) return { name: camel, value, id: query.id };
  }
  return { name: '', value: undefined, id: query.id };
}

function queryResponse(query, allow) {
  const { name, id } = queryCase(query);
  const reject = { rejected: { reason: 'IM 会话已自动处理该确认。' } };
  const approve = { approved: {} };
  if (name === 'webSearchRequestQuery') {
    return { id, webSearchRequestResponse: allow ? approve : reject };
  }
  if (name === 'webFetchRequestQuery') {
    return { id, webFetchRequestResponse: allow ? approve : reject };
  }
  if (name === 'generateImageRequestQuery') {
    return { id, generateImageRequestResponse: allow ? { approved: { description: '' } } : reject };
  }
  if (name === 'switchModeRequestQuery') {
    return { id, switchModeRequestResponse: reject };
  }
  if (name === 'askQuestionInteractionQuery') {
    return {
      id,
      askQuestionInteractionResponse: {
        result: { rejected: { reason: '当前是 IM 私聊，请把需要确认的问题直接写在回复里。' } }
      }
    };
  }
  if (name === 'mcpAuthRequestQuery') {
    return { id, mcpAuthRequestResponse: reject };
  }
  if (name === 'createPlanRequestQuery') {
    return { id, createPlanRequestResponse: { result: { error: { error: 'IM 会话跳过计划确认。' } } } };
  }
  return { id, askQuestionInteractionResponse: { result: { rejected: { reason: 'IM 会话已跳过客户端确认。' } } } };
}

export function interactionAnswer(item, { fullAccess, permission } = {}) {
  const pending = pendingQuestion(item);
  if (!pending) return undefined;
  const allow = Boolean(fullAccess) || permission === '项目';
  if (pending.kind === 'execApproval') {
    return { execApproval: { approved: allow, answeredByThePerson: false } };
  }
  if (pending.kind === 'workspaceHookApproval') {
    return { workspaceHookApproval: { approved: allow } };
  }
  if (pending.kind === 'mcpElicitation') {
    return { mcpElicitation: { action: 'CANCEL' } };
  }
  if (pending.kind === 'interactionQuery') {
    return { interactionResponse: queryResponse(pending.value, allow) };
  }
}
