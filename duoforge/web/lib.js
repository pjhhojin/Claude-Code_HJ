import { html, render, useEffect, useMemo, useRef, useState } from '/vendor/preact.js';
export { html, render, useEffect, useMemo, useRef, useState };

export const AGENTS = ['claude', 'codex'];
export const NAME = { claude: 'Claude Code', codex: 'Codex', user: '나' };
export const ACTIVE = ['running', 'paused'];
export const STAGE_NAME = { analyze: '분석', discuss: '논의', plan: '계획', approve: '승인', build: '제작', verify: '검증' };
export const EFFORT_NAME = { auto: '자동', low: '낮음', medium: '보통', high: '높음', xhigh: '매우 높음', max: '최대', ultra: '울트라', persistent: '지속' };
export const ENGINE_NAME = { unity: 'Unity', unreal: 'Unreal', godot: 'Godot', web: '웹', other: '일반' };

export async function api(method, path, body) {
  let r;
  try {
    r = await fetch(`/api/${path}`, {
      method,
      ...(method !== 'GET' && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) }),
    });
  } catch {
    throw new Error('허브와 연결할 수 없습니다. PC에서 DuoForge가 켜져 있는지 확인해 주세요.');
  }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error || `오류 ${r.status}`), { status: r.status });
  return j;
}

/* ---------- 전역 상태 ---------- */

export const store = { state: null, missions: new Map(), events: new Map(), online: false, paired: true, toasts: [] };
const subs = new Set();
export const emit = () => subs.forEach((f) => f());
export function useStore() {
  const [, set] = useState(0);
  useEffect(() => {
    const f = () => set((n) => n + 1);
    subs.add(f);
    return () => subs.delete(f);
  }, []);
  return store;
}

export function toast(text, level = 'info', missionId) {
  if (missionId && !document.hidden && location.hash.startsWith(`#/m/${missionId}`)) return; // 이미 보고 있는 화면
  const t = { id: Math.random(), text, level, missionId };
  store.toasts = [...store.toasts.slice(-2), t];
  emit();
  setTimeout(() => dismiss(t.id), level === 'info' ? 4000 : 8000);
}
export const dismiss = (id) => {
  store.toasts = store.toasts.filter((t) => t.id !== id);
  emit();
};

/** 버튼에서 부르는 작업. 실패하면 토스트로 알리고 false를 돌려준다. */
export async function act(fn) {
  try {
    return (await fn()) ?? true;
  } catch (e) {
    toast(e.message, 'error');
    return false;
  }
}

let retry = 0;
export function connect() {
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  ws.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    if (m.type === 'hello') {
      retry = 0;
      store.online = true;
      store.paired = true;
      store.state = m.state;
      store.missions = new Map(m.missions.map((x) => [x.id, x]));
      for (const id of store.events.keys()) loadEvents(id); // 끊긴 동안 놓친 기록을 채운다
    } else if (m.type === 'state') store.state = m.state;
    else if (m.type === 'mission') store.missions.set(m.mission.id, m.mission);
    else if (m.type === 'mission-deleted') store.missions.delete(m.id);
    else if (m.type === 'event') addEvents(m.missionId, [m.event]);
    else if (m.type === 'toast') return toast(m.text, m.level, m.missionId);
    emit();
  };
  ws.onclose = async () => {
    store.online = false;
    emit();
    // 인증이 풀린 것인지, 허브가 꺼진 것인지 구분한다
    const s = await fetch('/api/ping').then((r) => r.status, () => 0);
    if (s === 401) {
      store.paired = false;
      return emit();
    }
    setTimeout(connect, Math.min(8000, 500 * 2 ** retry++));
  };
}

function addEvents(id, list) {
  if (!store.events.has(id)) return;
  const cur = store.events.get(id);
  const last = cur.at(-1)?.seq || 0;
  const fresh = list.filter((e) => e.seq > last);
  if (fresh.length) store.events.set(id, [...cur, ...fresh].slice(-1500));
}

export async function loadEvents(id) {
  if (!store.events.has(id)) store.events.set(id, []);
  const after = store.events.get(id).at(-1)?.seq || 0;
  await act(async () => {
    const list = await api('GET', `missions/${id}/events?after=${after}`);
    const have = new Map(store.events.get(id).map((e) => [e.seq, e]));
    list.forEach((e) => have.set(e.seq, e));
    store.events.set(id, [...have.values()].sort((a, b) => a.seq - b.seq).slice(-1500));
    emit();
  });
}

/* ---------- 표시 도우미 ---------- */

export function useNow(on) {
  const [, set] = useState(0);
  useEffect(() => {
    if (!on) return;
    const t = setInterval(() => set((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [on]);
  return Date.now();
}

export function span(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}초`;
  if (s < 3600) return `${Math.floor(s / 60)}분 ${s % 60}초`;
  return `${Math.floor(s / 3600)}시간 ${Math.floor((s % 3600) / 60)}분`;
}
export function ago(ts) {
  const m = Math.floor((Date.now() - ts) / 60000);
  if (m < 1) return '방금';
  if (m < 60) return `${m}분 전`;
  if (m < 1440) return `${Math.floor(m / 60)}시간 전`;
  return new Date(ts).toLocaleDateString('ko-KR');
}
export const clock = (ts) => new Date(ts).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });

/** `코드`와 **굵게**만 처리하는 가벼운 본문 표시. HTML로 해석하지 않는다. */
export function Prose({ text, class: cls = '' }) {
  const parts = String(text || '').split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/);
  return html`<div class=${`prose ${cls}`}>
    ${parts.map((p) => (p.length > 2 && p[0] === '`' ? html`<code>${p.slice(1, -1)}</code>` : p.startsWith('**') && p.length > 4 ? html`<strong>${p.slice(2, -2)}</strong>` : p))}
  </div>`;
}

/** 미션의 현재 상태를 한마디로 */
export function missionStatus(m) {
  if (m.requests.length) return { key: 'ask', text: m.requests.some((r) => r.kind === 'plan') ? '계획 승인 대기' : '답을 기다리는 중' };
  if (m.status === 'paused') return { key: 'paused', text: '일시정지' };
  if (m.status === 'running') {
    if (m.stage === 'build' && !Object.keys(m.active).length && m.tasks.some((t) => t.status === 'failed') && !m.tasks.some((t) => t.status === 'running')) return { key: 'ask', text: '실패한 작업 확인 필요' };
    return { key: 'running', text: `${STAGE_NAME[m.stage]} 중` };
  }
  return {
    done: { key: 'done', text: m.git?.outcome === 'applied' ? '반영됨' : m.git?.outcome === 'discarded' ? '되돌림' : '완료' },
    failed: { key: 'failed', text: '멈춤: 오류' },
    cancelled: { key: 'off', text: '중지함' },
    interrupted: { key: 'ask', text: '중단됨' },
  }[m.status];
}

export function progress(m) {
  if (m.status === 'done') return 1;
  const w = { analyze: 0.08, discuss: 0.08, plan: 0.06, approve: 0.03, build: 0.63, verify: 0.12 };
  let p = 0;
  for (const [k, v] of Object.entries(w)) {
    const s = m.stages[k].status;
    if (s === 'done' || s === 'skipped') p += v;
    else if (k === 'build' && m.tasks.length) p += (v * m.tasks.filter((t) => ['done', 'skipped'].includes(t.status)).length) / m.tasks.length;
  }
  return p;
}

export function Status({ m }) {
  const s = missionStatus(m);
  return html`<span class=${`status ${s.key}`}>${s.text}</span>`;
}

export function AgentMark({ id }) {
  return html`<i class=${`mark ${id}`} aria-hidden="true"></i>`;
}

/** 모델 + 추론 강도 선택. inherit을 주면 "미션 설정 따름" 항목이 생긴다. */
export function ModelPicker({ agent, model, effort, onChange, inherit = false, disabled = false }) {
  const { state } = useStore();
  const [typing, setTyping] = useState(false);
  const info = state.agents[agent];
  const listed = model === 'auto' || !model || info.models.some((x) => x.id === model);
  const cur = info.models.find((x) => x.id === model) || (model === 'auto' || !model ? info.models.find((x) => x.resolved === info.autoModel) : null);
  const auto = info.models.find((x) => x.resolved === info.autoModel)?.name || info.autoModel;
  const efforts = cur?.efforts || [];
  const pick = (v) => {
    setTyping(v === '__custom');
    if (v === '__custom') return;
    const next = info.models.find((x) => x.id === v);
    onChange({ model: v, effort: !effort || effort === 'auto' || !next || next.efforts.includes(effort) ? effort : 'auto' });
  };
  return html`<div class="picker">
    <label
      ><span>모델</span>
      <select value=${typing ? '__custom' : model || ''} disabled=${disabled} onChange=${(e) => pick(e.target.value)}>
        ${inherit && html`<option value="">미션 설정 따름</option>`}
        <option value="auto">자동${auto ? ` (현재 ${auto})` : ''}</option>
        ${info.models.map((x) => html`<option value=${x.id} key=${x.id}>${x.name}${x.newSince ? ' · 새 모델' : ''}</option>`)}
        ${!listed && html`<option value=${model}>${model} (직접 입력)</option>`}
        <option value="__custom">직접 입력…</option>
      </select></label
    >
    <label
      ><span>추론 강도</span>
      <select value=${effort || (inherit ? '' : 'auto')} disabled=${disabled || (!efforts.length && listed)} onChange=${(e) => onChange({ model, effort: e.target.value })}>
        ${inherit && html`<option value="">미션 설정 따름</option>`}
        <option value="auto">자동</option>
        ${(efforts.length ? efforts : listed ? [] : ['low', 'medium', 'high']).map((x) => html`<option value=${x} key=${x}>${EFFORT_NAME[x] || x}</option>`)}
      </select></label
    >
    ${typing && html`<input class="hint" aria-label="모델 ID" placeholder="모델 ID를 적고 Enter" onKeyDown=${(e) => e.key === 'Enter' && e.preventDefault()} onChange=${(e) => e.target.value.trim() && pick(e.target.value.trim())} />`}
    ${cur?.description && !typing && !inherit && html`<p class="hint">${cur.description}</p>`}
    ${!listed && !inherit && html`<p class="hint">목록에 없는 모델입니다. 계정에서 쓸 수 있는지 확인해 주세요.</p>`}
  </div>`;
}
