import { Composer } from '/composer.js';
import { act, ACTIVE, AgentMark, AGENTS, api, clock, html, loadEvents, ModelPicker, NAME, progress, Prose, span, STAGE_NAME, Status, store, toast, useEffect, useMemo, useNow, useRef, useState, useStore } from '/lib.js';

const STAGES = Object.keys(STAGE_NAME);
const PHASE = { work: '작업 중', review: '검토 중', fix: '수정 중', merge: '합치는 중' };
const TASK_STATUS = { pending: '대기', running: '진행', done: '완료', failed: '실패', blocked: '선행 작업 대기', skipped: '건너뜀' };

/**
 * 두 에이전트의 실이 갈라지고 만나는 모양으로 단계를 보여 준다.
 * 분석은 각자, 논의에서 교차, 계획·승인은 한 줄, 제작에서 다시 갈라지고, 검증에서 합쳐진다.
 */
function StrandRail({ m }) {
  const now = useNow(ACTIVE.includes(m.status));
  const solo = AGENTS.filter((a) => m.config.agents[a].enabled);
  const X = (i) => i * 100;
  const shape = (up) => {
    const a = up ? 14 : 46;
    const b = up ? 46 : 14;
    const c = up ? 28 : 32; // 합쳐진 구간에서도 두 색이 나란히 보이게 살짝 띄운다
    return [
      `M${X(0)} ${a}H${X(1)}`,
      `M${X(1)} ${a}C${X(1) + 45} ${a} ${X(1) + 55} ${b} ${X(2)} ${b}`,
      `M${X(2)} ${b}C${X(2) + 40} ${b} ${X(2) + 50} ${c} ${X(3)} ${c}`,
      `M${X(3)} ${c}H${X(4)}`,
      `M${X(4)} ${c}C${X(4) + 20} ${c} ${X(4) + 20} ${a} ${X(4) + 40} ${a}H${X(4) + 60}C${X(4) + 80} ${a} ${X(4) + 80} ${c} ${X(5)} ${c}`,
      `M${X(5)} ${c}H${X(6)}`,
    ];
  };
  const state = (s) => m.stages[s].status;
  return html`<section class="rail" aria-label="진행 단계">
    <svg viewBox="0 0 600 60" preserveAspectRatio="none" aria-hidden="true">
      ${['codex', 'claude'].filter((a) => solo.includes(a)).map((a) => shape(a === 'claude').map((d, i) => html`<path key=${a + i} d=${d} class=${`${a} ${state(STAGES[i])}`} />`))}
    </svg>
    <ol>
      ${STAGES.map((s) => {
        const st = m.stages[s];
        const note = {
          done: st.endedAt && span(st.endedAt - st.startedAt),
          active: st.startedAt && span(now - st.startedAt),
          skipped: '생략',
          stopped: '멈춤',
        }[st.status];
        return html`<li key=${s} class=${st.status} aria-current=${st.status === 'active' ? 'step' : null}>
          <b>${STAGE_NAME[s]}</b>
          <small>${s === 'discuss' && st.status === 'active' ? `${m.round + 1}/${m.config.rounds}회차 · ` : ''}${s === 'build' && m.tasks.length && st.status !== 'pending' ? `${m.tasks.filter((t) => ['done', 'skipped'].includes(t.status)).length}/${m.tasks.length} · ` : ''}${note || '\u00a0'}</small>
        </li>`;
      })}
    </ol>
  </section>`;
}

function Lanes({ m }) {
  const act = Object.entries(m.active);
  const now = useNow(act.length > 0);
  if (!act.length && !m.tasks.some((t) => t.waitingFor)) return null;
  return html`<section class="lanes" aria-label="지금 하는 일">
    ${AGENTS.filter((a) => m.config.agents[a].enabled).map((a) => {
      const mine = act.filter(([, x]) => x.agent === a);
      const waiting = m.tasks.filter((t) => t.assignee === a && t.waitingFor);
      return html`<div key=${a} class=${`lane ${a}`}>
        <h3><${AgentMark} id=${a} /> ${NAME[a]} ${mine.length > 1 ? html`<span class="count">${mine.length}개 동시 진행</span>` : ''}</h3>
        ${mine.map(
          ([k, x]) => html`<div class="now" key=${k}>
            <div><b>${x.label}</b><time>${span(now - x.startedAt)}</time></div>
            <p class="last">${x.last || '생각하는 중…'}</p>
            <small>${x.model}</small>
          </div>`,
        )}
        ${waiting.map((t) => html`<p key=${t.id} class="hint">${t.title}: ${t.waitingFor} 사용 순서를 기다리는 중</p>`)}
        ${!mine.length && !waiting.length && html`<p class="hint">쉬는 중</p>`}
      </div>`;
    })}
  </section>`;
}

/* ---------- 사용자의 응답이 필요한 일 ---------- */

function Request({ m, r }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const send = async (decision, message = text) => {
    setBusy(true);
    await act(() => api('POST', `missions/${m.id}/requests/${r.id}`, { decision, message }));
    setBusy(false);
  };
  const task = m.tasks.find((t) => t.id === r.taskId);
  return html`<article class="request">
    <header>${r.agent && html`<${AgentMark} id=${r.agent} />`}<b>${r.title}</b>${task && html`<small>${task.title}</small>`}</header>
    ${r.detail && r.kind !== 'question' && html`<pre>${r.detail}</pre>`}
    ${r.kind === 'question' && r.detail && r.detail !== r.title && html`<${Prose} text=${r.detail} />`}
    ${r.reason && html`<p class="hint">${r.reason}</p>`}
    ${r.kind === 'choice' && html`<div class="row">${r.options.map((o) => html`<button key=${o.id} class=${o.primary ? 'primary' : ''} disabled=${busy} onClick=${() => send(o.id)}>${o.label}</button>`)}</div>`}
    ${r.kind === 'approval' &&
    html`<input value=${text} placeholder="거절할 때 전할 말 (선택)" aria-label="거절할 때 전할 말" onInput=${(e) => setText(e.target.value)} />
      <div class="row">
        <button class="primary" disabled=${busy} onClick=${() => send('allow')}>이번만 허용</button>
        ${r.canRemember && html`<button disabled=${busy} onClick=${() => send('allow_session')}>이 작업 동안 허용</button>`}
        <button class="danger" disabled=${busy} onClick=${() => send('deny')}>거절</button>
      </div>`}
    ${r.kind === 'question' &&
    html`<form onSubmit=${(e) => (e.preventDefault(), send('answer'))}>
      <textarea rows="2" aria-label="답변" value=${text} onInput=${(e) => setText(e.target.value)}></textarea>
      <div class="row"><button class="primary" disabled=${busy || !text.trim()}>답하기</button></div>
    </form>`}
  </article>`;
}

/* ---------- 작업 ---------- */

function Diff({ m, t }) {
  const [diff, setDiff] = useState(null);
  useEffect(() => void act(async () => setDiff((await api('GET', `missions/${m.id}/tasks/${t.id}/diff`)).diff)), [t.status, t.phase]);
  if (diff === null) return html`<p class="hint">불러오는 중…</p>`;
  if (!diff) return html`<p class="hint">기록된 변경이 없습니다.</p>`;
  const lines = diff.split('\n');
  return html`<pre class="diff">
${lines.slice(0, 3000).map((l, i) => html`<span key=${i} class=${l.startsWith('diff ') ? 'f' : l.startsWith('@@') ? 'h' : /^\+(?!\+\+)/.test(l) ? 'a' : /^-(?!--)/.test(l) ? 'd' : ''}>${l + '\n'}</span>`)}${lines.length > 3000 ? `… ${lines.length - 3000}줄 더 있습니다` : ''}</pre
  >`;
}

function TaskRow({ m, t, range, edit, onEdit, now }) {
  const [open, setOpen] = useState(false);
  const [showDiff, setShowDiff] = useState(false);
  const e = edit || {};
  const assignee = e.assignee || t.assignee;
  const end = t.endedAt || (t.status === 'running' ? now : null);
  const dep = t.dependsOn.map((d) => m.tasks.find((x) => x.id === d)?.title).filter(Boolean);
  const images = t.status === 'done' ? t.changedFiles.filter((f) => f.status !== 'D' && /\.(png|jpe?g|gif|webp)$/i.test(f.path)) : [];
  const text = t.status === 'running' ? (t.waitingFor ? `${t.waitingFor} 대기` : PHASE[t.phase] || '준비 중') : TASK_STATUS[t.status];
  const post = (p, b) => act(() => api('POST', `missions/${m.id}/tasks/${t.id}/${p}`, b));
  const other = AGENTS.find((a) => a !== t.assignee);
  return html`<li class=${`task ${t.status} ${e.remove ? 'removed' : ''}`}>
    <button class="task-head" aria-expanded=${open} onClick=${() => setOpen(!open)}>
      <${AgentMark} id=${assignee} />
      <span class="title">${t.title}${t.tools.map((x) => html`<em key=${x}>${store.state.connectors.find((c) => c.id === x)?.name || x}</em>`)}</span>
      <span class=${`tstatus ${t.status}`}>${text}</span>
    </button>
    ${range &&
    t.startedAt &&
    end &&
    html`<div class="bar" aria-hidden="true"><i class=${`${t.assignee} ${t.status}`} style=${`left:${((t.startedAt - range[0]) / (range[1] - range[0])) * 100}%;width:${Math.max(0.6, ((end - t.startedAt) / (range[1] - range[0])) * 100)}%`}></i></div>`}
    ${t.status === 'failed' &&
    html`<div class="fail">
      <p>${t.error}</p>
      ${ACTIVE.includes(m.status) &&
      html`<div class="row">
        <button class="primary" onClick=${() => post('retry')}>다시 시도</button>
        ${m.config.agents[other].enabled && html`<button onClick=${() => post('retry', { assignee: other })}>${NAME[other]}에게 넘기기</button>`}
        <button onClick=${() => post('skip')}>건너뛰기</button>
      </div>`}
    </div>`}
    ${open &&
    html`<div class="task-body">
      ${onEdit &&
      html`<div class="edit">
        <label class="field"
          ><span>담당</span
          ><select value=${assignee} onChange=${(ev) => onEdit({ ...e, assignee: ev.target.value, model: '', effort: '' })}>
            ${AGENTS.filter((a) => m.config.agents[a].enabled).map((a) => html`<option key=${a} value=${a}>${NAME[a]}</option>`)}
          </select></label
        >
        <${ModelPicker} agent=${assignee} inherit model=${e.model || ''} effort=${e.effort || ''} onChange=${(v) => onEdit({ ...e, ...v })} />
        <label class="field"><span>작업 지시</span><textarea rows="5" value=${e.description ?? t.description} onInput=${(ev) => onEdit({ ...e, description: ev.target.value })}></textarea></label>
        <label class="check"><input type="checkbox" checked=${!!e.remove} onChange=${(ev) => onEdit({ ...e, remove: ev.target.checked })} /> 이 작업 빼기</label>
      </div>`}
      ${!onEdit && html`<${Prose} text=${t.description} />`}
      <dl>
        ${t.acceptance && html`<dt>완료 기준</dt><dd>${t.acceptance}</dd>`} ${dep.length > 0 && html`<dt>선행 작업</dt><dd>${dep.join(', ')}</dd>`}
        ${t.files.length > 0 && html`<dt>담당 파일</dt><dd class="path">${t.files.join(', ')}</dd>`} ${t.result && html`<dt>결과</dt><dd>${t.result.summary}</dd><dt>확인한 것</dt><dd>${t.result.checks}</dd>`}
        ${t.reviews.map((r, i) => html`<dt key=${'t' + i}>${NAME[r.agent]}의 검토</dt><dd key=${'d' + i}>${r.verdict === 'approve' ? '통과. ' : '수정 요청. '}${r.message}${r.issues.length > 0 && html`<ul>${r.issues.map((x) => html`<li>${x.file && html`<code>${x.file}</code> `}${x.detail}</li>`)}</ul>`}</dd>`)}
        ${t.unresolved.length > 0 && html`<dt class="warn">남은 지적</dt><dd>${t.unresolved.map((x) => x.detail).join(' / ')}</dd>`}
      </dl>
      ${images.length > 0 && html`<div class="shots">${images.slice(0, 12).map((f) => html`<a key=${f.path} target="_blank" href=${`/api/missions/${m.id}/image?path=${encodeURIComponent(f.path)}`}><img loading="lazy" alt=${f.path} src=${`/api/missions/${m.id}/image?path=${encodeURIComponent(f.path)}`} /></a>`)}</div>`}
      ${t.changedFiles.length > 0 &&
      html`<details onToggle=${(ev) => setShowDiff(ev.target.open)}>
        <summary>바뀐 파일 ${t.changedFiles.length}개</summary>
        <ul class="files">${t.changedFiles.map((f) => html`<li key=${f.path}><b>${{ A: '추가', M: '수정', D: '삭제', R: '이동' }[f.status] || f.status}</b> ${f.path}</li>`)}</ul>
        ${showDiff && html`<${Diff} m=${m} t=${t} />`}
      </details>`}
    </div>`}
  </li>`;
}

function Tasks({ m }) {
  const planReq = m.requests.find((r) => r.kind === 'plan');
  const [edits, setEdits] = useState({});
  const [revise, setRevise] = useState('');
  const [busy, setBusy] = useState(false);
  const running = m.tasks.some((t) => t.status === 'running');
  const now = useNow(running);
  useEffect(() => setEdits({}), [planReq?.id]);
  const range = useMemo(() => {
    const s = m.tasks.filter((t) => t.startedAt);
    if (!s.length) return null;
    const from = Math.min(...s.map((t) => t.startedAt));
    return [from, Math.max(from + 1000, ...s.map((t) => t.endedAt || (t.status === 'running' ? now : 0)))];
  }, [m.tasks, now]);
  if (!m.tasks.length) return html`<p class="empty">아직 작업이 없습니다. 분석과 논의가 끝나면 두 에이전트가 나눈 작업이 여기에 나타납니다.</p>`;
  const run = async (fn) => {
    setBusy(true);
    await act(fn);
    setBusy(false);
  };
  return html`<div class="tasks">
    ${m.plan && html`<div class="plan"><${Prose} text=${m.plan.summary} />${m.plan.decisions.length > 0 && html`<ul>${m.plan.decisions.map((d) => html`<li key=${d}>${d}</li>`)}</ul>`}</div>`}
    <ol class="task-list">
      ${m.tasks.map((t) => html`<${TaskRow} key=${t.id} m=${m} t=${t} now=${now} range=${range} edit=${planReq && edits[t.id]} onEdit=${planReq && ((e) => setEdits({ ...edits, [t.id]: e }))} />`)}
    </ol>
    ${planReq &&
    html`<div class="approve">
      <p>작업을 누르면 담당과 모델, 지시를 바꿀 수 있습니다.</p>
      <button class="primary big" disabled=${busy} onClick=${() => run(() => api('POST', `missions/${m.id}/approve`, { edits: Object.entries(edits).map(([id, e]) => ({ id, ...e })) }))}>이 계획으로 제작 시작</button>
      <form onSubmit=${(e) => (e.preventDefault(), run(() => api('POST', `missions/${m.id}/requests/${planReq.id}`, { decision: 'revise', message: revise }).then(() => setRevise(''))))}>
        <input value=${revise} placeholder="계획에서 바꾸고 싶은 점" aria-label="계획에서 바꾸고 싶은 점" onInput=${(e) => setRevise(e.target.value)} />
        <button disabled=${busy || !revise.trim()}>다시 짜기</button>
      </form>
    </div>`}
  </div>`;
}

/* ---------- 논의 · 기록 · 결과 ---------- */

const KIND = { proposal: '제안', plan: '계획', check: '계획 확인', user: '지시' };
function Discussion({ m }) {
  if (!m.discussion.length) return html`<p class="empty">두 에이전트가 프로젝트를 살펴보고 있습니다. 각자의 제안이 나오면 여기서 논의가 시작됩니다.</p>`;
  return html`<ol class="talk">
    ${m.discussion.map((d) => {
      const task = d.taskId && m.tasks.find((t) => t.id === d.taskId);
      const label = d.kind === 'reply' ? `논의 ${d.round}회차` : d.kind === 'review' ? `검토: ${task?.title || ''}` : KIND[d.kind];
      const verdict = d.agree === undefined ? null : d.kind === 'review' ? (d.agree ? '통과' : '수정 요청') : d.agree ? '동의' : '이견 있음';
      return html`<li key=${d.id} class=${d.agent}>
        <header><${AgentMark} id=${d.agent} /><b>${NAME[d.agent]}</b><span>${label}</span><time>${clock(d.ts)}</time></header>
        <${Prose} text=${d.text} />
        ${d.issues?.length > 0 && html`<ul>${d.issues.map((i) => html`<li key=${i}>${i}</li>`)}</ul>`} ${verdict && html`<span class=${`verdict ${d.agree ? 'yes' : 'no'}`}>${verdict}</span>`}
      </li>`;
    })}
  </ol>`;
}

const TYPE = { text: '말', command: '명령', file: '파일', read: '읽기', mcp: '도구', tool: '도구', system: '허브', warn: '주의', error: '오류' };
function Log({ m }) {
  const { events } = useStore();
  const [who, setWho] = useState('');
  const box = useRef();
  const stick = useRef(true);
  useEffect(() => void loadEvents(m.id), [m.id]);
  const list = (events.get(m.id) || []).filter((e) => !who || e.agent === who || e.taskId === who);
  useEffect(() => {
    if (stick.current && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [list.length]);
  return html`<div class="log-wrap">
    <label class="field inline"
      ><span>보기</span
      ><select value=${who} onChange=${(e) => setWho(e.target.value)}>
        <option value="">전체</option>
        ${AGENTS.map((a) => html`<option key=${a} value=${a}>${NAME[a]}</option>`)} ${m.tasks.map((t) => html`<option key=${t.id} value=${t.id}>${t.title}</option>`)}
      </select></label
    >
    <div class="log" ref=${box} onScroll=${(e) => (stick.current = e.target.scrollHeight - e.target.scrollTop - e.target.clientHeight < 40)}>
      ${!list.length && html`<p class="empty">아직 기록이 없습니다.</p>`}
      ${list.map((e) => {
        const line = html`<time>${clock(e.ts)}</time>${e.agent ? html`<${AgentMark} id=${e.agent} />` : html`<i class="mark"></i>`}<span class="type">${TYPE[e.type] || e.type}</span><span class="msg">${e.text}</span>`;
        return e.detail ? html`<details key=${e.seq} class=${`entry ${e.type}`}><summary>${line}</summary><pre>${e.detail}</pre></details>` : html`<div key=${e.seq} class=${`entry ${e.type}`}>${line}</div>`;
      })}
    </div>
  </div>`;
}

const CHECK = { pass: '통과', fail: '실패', not_run: '확인 못 함' };
function Report({ m, project }) {
  const [busy, setBusy] = useState(false);
  const finish = async (outcome) => {
    if (outcome === 'discard' && !confirm(`${m.git.base} 브랜치로 돌아갑니다. 만든 결과는 ${m.git.branch} 브랜치에 남습니다. 되돌릴까요?`)) return;
    setBusy(true);
    if (await act(() => api('POST', `missions/${m.id}/finish`, { outcome }))) toast(outcome === 'apply' ? `${m.git.base}에 반영했습니다.` : `${m.git.base}(으)로 되돌렸습니다.`);
    setBusy(false);
  };
  const usage = AGENTS.map((a) => ({ a, tokens: Object.values(m.usage).filter((u) => u.agent === a).reduce((n, u) => n + u.tokens, 0), cost: Object.values(m.usage).filter((u) => u.agent === a).reduce((n, u) => n + (u.costUsd || 0), 0) })).filter((u) => u.tokens);
  const idle = !ACTIVE.includes(m.status);
  return html`<div class="report">
    ${m.report
      ? html`<p class=${`verdict ${m.report.ok ? 'yes' : 'no'}`}>${m.report.ok ? '통합 검증 통과' : '통합 검증에서 문제가 남았습니다'}</p>
          <${Prose} text=${m.report.summary} />
          ${m.report.how_to_run && html`<h3>실행 방법</h3><${Prose} text=${m.report.how_to_run} />`}
          ${m.report.checks.length > 0 && html`<h3>확인한 항목</h3><ul class="checks">${m.report.checks.map((c, i) => html`<li key=${i} class=${c.result}><b>${CHECK[c.result]}</b><span>${c.name}<small>${c.detail}</small></span></li>`)}</ul>`}
          ${m.report.remaining.length > 0 && html`<h3>남은 일</h3><ul>${m.report.remaining.map((r) => html`<li key=${r}>${r}</li>`)}</ul>`}`
      : html`<p class="empty">통합 검증이 끝나면 최종 보고가 여기에 나타납니다.</p>`}
    ${idle &&
    m.git &&
    !m.git.outcome &&
    html`<div class="finish">
      <p>결과는 <code>${m.git.branch}</code> 브랜치에 있습니다. <code>${m.git.base}</code>에는 아직 반영하지 않았습니다.</p>
      <div class="row"><button class="primary" disabled=${busy} onClick=${() => finish('apply')}>${m.git.base}에 반영</button><button disabled=${busy} onClick=${() => finish('discard')}>${m.git.base}(으)로 되돌리기</button></div>
    </div>`}
    ${usage.length > 0 && html`<p class="hint">사용량: ${usage.map((u) => `${NAME[u.a]} ${Math.round(u.tokens / 1000).toLocaleString()}천 토큰${u.cost ? ` (API 요금 환산 약 $${u.cost.toFixed(2)})` : ''}`).join(' · ')}</p>`}
    ${idle && project && html`<h3>이어서 지시</h3><${Composer} key=${m.id} project=${project} parent=${m} onCreated=${(n) => (location.hash = `#/m/${n.id}`)} />`}
  </div>`;
}

/* ---------- 화면 ---------- */

function ResumeBox({ m }) {
  const [agents, setAgents] = useState(m.config.agents);
  return html`<div class="resume">
    ${m.error && html`<p class="error-text">${m.error}</p>`}
    <p>${STAGE_NAME[m.stage]} 단계에서 멈췄습니다. 끝난 일은 그대로 두고 이어서 진행합니다.</p>
    <details>
      <summary>모델이나 참여 에이전트 바꾸기</summary>
      ${AGENTS.map(
        (a) => html`<fieldset key=${a} class=${`agent-card ${a}`}>
          <legend><label class="check"><input type="checkbox" checked=${agents[a].enabled} onChange=${(e) => setAgents({ ...agents, [a]: { ...agents[a], enabled: e.target.checked } })} /><${AgentMark} id=${a} /> ${NAME[a]}</label></legend>
          <${ModelPicker} agent=${a} model=${agents[a].model} effort=${agents[a].effort} disabled=${!agents[a].enabled} onChange=${(v) => setAgents({ ...agents, [a]: { ...agents[a], ...v } })} />
        </fieldset>`,
      )}
    </details>
    <div class="row"><button class="primary" onClick=${() => act(() => api('POST', `missions/${m.id}/resume`, { agents }))}>이어서 진행</button></div>
  </div>`;
}

export function MissionView({ id, tab }) {
  const { missions, state } = useStore();
  const m = missions.get(id);
  const [note, setNote] = useState('');
  if (!m) return html`<p class="empty">없는 미션입니다. <a href="#/">처음으로</a></p>`;
  const project = state.projects.find((p) => p.id === m.projectId);
  const active = ACTIVE.includes(m.status);
  const planning = ['analyze', 'discuss', 'plan'].includes(m.stage);
  tab ||= m.status === 'done' ? 'report' : planning ? 'talk' : 'tasks';
  const post = (p, b) => act(() => api('POST', `missions/${m.id}/${p}`, b));
  const asks = m.requests.filter((r) => r.kind !== 'plan');
  const tabs = [
    ['tasks', '작업', m.tasks.length || ''],
    ['talk', '논의', m.discussion.length || ''],
    ['log', '기록', ''],
    ['report', '결과', ''],
  ];
  return html`<div class="mission">
    <header class="mission-head">
      <div>
        <p class="crumb"><a href="#/">${project?.name || '삭제된 프로젝트'}</a></p>
        <h1>${m.title}</h1>
        <div class="row"><${Status} m=${m} /><span class="hint">${Math.round(progress(m) * 100)}%</span></div>
      </div>
      ${active &&
      html`<div class="row">
        <button onClick=${() => post('pause', { on: m.status !== 'paused' })}>${m.status === 'paused' ? '다시 진행' : '일시정지'}</button>
        <button class="danger" onClick=${() => confirm('미션을 멈출까요? 끝난 작업은 남고, 나중에 이어서 진행할 수 있습니다.') && post('cancel')}>멈춤</button>
      </div>`}
    </header>
    ${m.prompt !== m.title && html`<details class="prompt"><summary>지시 전문</summary><${Prose} text=${m.prompt} /></details>`}
    <${StrandRail} m=${m} />
    ${asks.map((r) => html`<${Request} key=${r.id} m=${m} r=${r} />`)} ${!active && m.status !== 'done' && !m.git?.outcome && html`<${ResumeBox} key=${m.status} m=${m} />`}
    <${Lanes} m=${m} />
    <nav class="tabs" aria-label="미션 내용">${tabs.map(([k, n, c]) => html`<a key=${k} href=${`#/m/${m.id}/${k}`} aria-current=${tab === k ? 'page' : null}>${n}${c && html` <small>${c}</small>`}</a>`)}</nav>
    <div class="tab-body">
      ${tab === 'tasks' && html`<${Tasks} m=${m} />`} ${tab === 'talk' && html`<${Discussion} m=${m} />`} ${tab === 'log' && html`<${Log} m=${m} />`}
      ${tab === 'report' && html`<${Report} m=${m} project=${project} />`}
    </div>
    ${active &&
    !m.requests.some((r) => r.kind === 'plan') &&
    html`<form
      class="note"
      onSubmit=${async (e) => {
        e.preventDefault();
        if (note.trim() && (await post('note', { text: note }))) setNote('');
      }}
    >
      <input value=${note} placeholder="진행 중인 작업에 추가 지시" aria-label="추가 지시" onInput=${(e) => setNote(e.target.value)} />
      <button class="primary" disabled=${!note.trim()}>전달</button>
    </form>`}
    ${!active && (m.git?.outcome || !m.git) && html`<p class="row end"><button class="danger" onClick=${() => confirm('이 미션의 기록을 지울까요? 프로젝트 파일은 바뀌지 않습니다.') && act(() => api('DELETE', `missions/${m.id}`)).then((ok) => ok && (location.hash = '#/'))}>미션 기록 삭제</button></p>`}
  </div>`;
}
