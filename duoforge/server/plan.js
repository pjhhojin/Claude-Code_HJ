/** 에이전트가 내놓은 작업 계획을 검사한다. 문제 목록을 돌려주며, 비어 있으면 실행 가능하다. */
export function validatePlan(plan, { agents, connectors }) {
  const errors = [];
  const tasks = plan?.tasks;
  if (!Array.isArray(tasks) || !tasks.length) return ['작업이 하나도 없습니다.'];
  const ids = new Set();
  for (const t of tasks) {
    if (!/^[A-Za-z0-9_-]{1,24}$/.test(t.id || '')) errors.push(`작업 id "${t.id}"는 영문·숫자·-·_ 24자 이내여야 합니다.`);
    if (ids.has(t.id)) errors.push(`작업 id "${t.id}"가 중복됩니다.`);
    ids.add(t.id);
    if (!t.title?.trim()) errors.push(`작업 "${t.id}"에 제목이 없습니다.`);
    if (!agents.includes(t.assignee)) errors.push(`작업 "${t.id}"의 담당 "${t.assignee}"은(는) 참여 중인 에이전트(${agents.join(', ')})가 아닙니다.`);
    for (const c of t.tools || []) if (!connectors.includes(c)) errors.push(`작업 "${t.id}"의 도구 "${c}"는 사용할 수 없습니다. 가능한 도구: ${connectors.join(', ') || '없음'}`);
  }
  for (const t of tasks) for (const d of t.depends_on || []) if (!ids.has(d)) errors.push(`작업 "${t.id}"의 선행 작업 "${d}"가 없습니다.`);
  if (!errors.length) {
    const cyc = findCycle(tasks);
    if (cyc) errors.push(`선행 관계가 순환합니다: ${cyc.join(' → ')}`);
  }
  return errors;
}

function findCycle(tasks) {
  const deps = Object.fromEntries(tasks.map((t) => [t.id, t.depends_on || []]));
  const state = {};
  const stack = [];
  const visit = (id) => {
    if (state[id] === 2) return null;
    if (state[id] === 1) return [...stack.slice(stack.indexOf(id)), id];
    state[id] = 1;
    stack.push(id);
    for (const d of deps[id]) {
      const c = visit(d);
      if (c) return c;
    }
    stack.pop();
    state[id] = 2;
    return null;
  };
  for (const t of tasks) {
    const c = visit(t.id);
    if (c) return c;
  }
  return null;
}

export const toTask = (t) => ({
  id: t.id,
  title: t.title.trim(),
  description: t.description || '',
  assignee: t.assignee,
  dependsOn: [...new Set(t.depends_on || [])],
  files: t.files || [],
  tools: [...new Set(t.tools || [])],
  acceptance: t.acceptance || '',
  model: t.model || null, // null이면 미션 설정을 따른다
  effort: t.effort || null,
  status: 'pending',
  phase: null,
  waitingFor: null,
  attempts: 0,
  startedAt: null,
  endedAt: null,
  result: null,
  reviews: [],
  unresolved: [],
  changedFiles: [],
  error: null,
});
