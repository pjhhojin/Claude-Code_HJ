import { act, AGENTS, api, AgentMark, html, ModelPicker, NAME, toast, useEffect, useMemo, useState, useStore } from '/lib.js';

export function AgentCards({ value, onChange }) {
  const { state } = useStore();
  const set = (id, patch) => onChange({ ...value, [id]: { ...value[id], ...patch } });
  return html`<div class="agent-cards">
    ${AGENTS.map((id) => {
      const a = value[id];
      const info = state.agents[id];
      const problem = { missing: '설치되어 있지 않습니다', login: 'PC에서 로그인이 필요합니다', error: '상태를 확인하지 못했습니다' }[info.state];
      return html`<fieldset key=${id} class=${`agent-card ${id} ${a.enabled ? '' : 'off'}`}>
        <legend>
          <label class="check"><input type="checkbox" checked=${a.enabled} onChange=${(e) => set(id, { enabled: e.target.checked })} /><${AgentMark} id=${id} /> ${NAME[id]}</label>
        </legend>
        ${problem && a.enabled && html`<p class="problem">${problem}. <a href="#/settings">설정에서 확인</a></p>`}
        <${ModelPicker} agent=${id} model=${a.model} effort=${a.effort} disabled=${!a.enabled} onChange=${(v) => set(id, v)} />
      </fieldset>`;
    })}
  </div>`;
}

export function WorkOptions({ value, onChange }) {
  const set = (k) => (e) => onChange({ ...value, [k]: e.target.type === 'checkbox' ? e.target.checked : isNaN(e.target.value) ? e.target.value : Number(e.target.value) });
  const both = AGENTS.every((a) => value.agents[a].enabled);
  return html`<div class="options">
    <label><span>논의</span
      ><select value=${value.rounds} disabled=${!both} onChange=${set('rounds')}>
        <option value="0">생략하고 바로 계획</option>
        ${[1, 2, 3, 4, 5].map((n) => html`<option value=${n} key=${n}>최대 ${n}회 (합의하면 일찍 끝냄)</option>`)}
      </select></label
    >
    <label><span>교차 검토</span
      ><select value=${value.reviewRounds} onChange=${set('reviewRounds')}>
        <option value="0">생략</option>
        ${[1, 2, 3].map((n) => html`<option value=${n} key=${n}>검토 후 최대 ${n}회 수정</option>`)}
      </select></label
    >
    <label><span>동시 작업</span
      ><select value=${value.concurrency} onChange=${set('concurrency')}>
        ${[1, 2, 3, 4, 6, 8, 12].map((n) => html`<option value=${n} key=${n}>최대 ${n}개</option>`)}
      </select></label
    >
    <label><span>계획·검증 담당</span
      ><select value=${value.lead} disabled=${!both} onChange=${set('lead')}>
        ${AGENTS.map((a) => html`<option value=${a} key=${a}>${NAME[a]}</option>`)}
      </select></label
    >
    <label><span>명령 실행 권한</span
      ><select value=${value.permission} onChange=${set('permission')}>
        <option value="ask">나에게 물어보기</option>
        <option value="auto">자동 심사, 애매하면 물어보기</option>
        <option value="full">모두 허용 (제한 없음)</option>
      </select></label
    >
    <label class="check wide"><input type="checkbox" checked=${value.autoApprove} onChange=${set('autoApprove')} /> 계획을 확인하지 않고 바로 제작 시작</label>
    ${value.permission === 'full' && html`<p class="problem wide">에이전트가 이 PC의 모든 파일과 명령에 제한 없이 접근합니다.</p>`}
  </div>`;
}

export function Composer({ project, parent, onCreated }) {
  const { state } = useStore();
  const [text, setText] = useState('');
  const [config, setConfig] = useState(() => structuredClone(parent ? pickConfig(parent.config) : state.settings.defaults));
  const [tools, setTools] = useState(() => state.connectors.filter((c) => c.enabled && (!parent || parent.config.connectors.includes(c.id))).map((c) => c.id));
  const [git, setGit] = useState(null);
  const [commit, setCommit] = useState(true);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setGit(null);
    let on = true;
    api('GET', `projects/${project.id}/status`).then((s) => on && setGit(s), () => {});
    return () => (on = false);
  }, [project.id]);

  const connectors = state.connectors.filter((c) => c.enabled);
  const summary = useMemo(() => {
    const p = { ask: '권한은 물어보기', auto: '권한은 자동 심사', full: '권한 제한 없음' }[config.permission];
    return `논의 ${config.rounds ? `${config.rounds}회` : '생략'} · 검토 ${config.reviewRounds ? '함' : '생략'} · 동시 ${config.concurrency}개 · ${p}`;
  }, [config]);

  const submit = async (e) => {
    e?.preventDefault();
    if (busy) return;
    if (!text.trim()) return toast('무엇을 만들지 적어 주세요.', 'error');
    setBusy(true);
    const m = await act(() => api('POST', 'missions', { projectId: project.id, prompt: text, parentId: parent?.id, config: { ...config, connectors: tools, onDirty: commit ? 'commit' : 'ask' } }));
    setBusy(false);
    if (m) {
      setText('');
      onCreated(m);
    }
  };

  return html`<form class="composer" onSubmit=${submit}>
    <textarea
      rows="4"
      aria-label="지시"
      placeholder=${parent ? '이 결과에 이어서 무엇을 할까요?' : `${project.name}에서 무엇을 만들까요?`}
      value=${text}
      onInput=${(e) => setText(e.target.value)}
      onKeyDown=${(e) => e.key === 'Enter' && (e.ctrlKey || e.metaKey) && submit(e)}
    ></textarea>
    <${AgentCards} value=${config.agents} onChange=${(agents) => setConfig({ ...config, agents })} />
    ${connectors.length > 0 &&
    html`<div class="tool-row" role="group" aria-label="사용할 도구">
      ${connectors.map(
        (c) => html`<label key=${c.id} class="chip"
          ><input type="checkbox" checked=${tools.includes(c.id)} onChange=${(e) => setTools(e.target.checked ? [...tools, c.id] : tools.filter((x) => x !== c.id))} />
          ${c.name}<small>${c.status?.online ? '연결됨' : '꺼짐'}</small></label
        >`,
      )}
    </div>`}
    <details>
      <summary>진행 방식 <span>${summary}</span></summary>
      <${WorkOptions} value=${config} onChange=${setConfig} />
    </details>
    ${git?.dirtyCount > 0 &&
    html`<label class="check notice"
      ><input type="checkbox" checked=${commit} onChange=${(e) => setCommit(e.target.checked)} /> 커밋하지 않은 변경 ${git.dirtyCount}개를 <b>${git.branch}</b>에 커밋하고 시작합니다</label
    >`}
    <div class="row end">
      <span class="hint keys">Ctrl+Enter</span>
      <button class="primary" disabled=${busy}>${busy ? '보내는 중…' : '제작 지시'}</button>
    </div>
  </form>`;
}

const pickConfig = ({ agents, lead, rounds, reviewRounds, concurrency, autoApprove, permission }) => ({ agents, lead, rounds, reviewRounds, concurrency, autoApprove, permission });

/** 휴대폰에서도 PC의 폴더를 고를 수 있는 탐색기 */
export function AddProject({ onDone }) {
  const [dir, setDir] = useState(null);
  const [fresh, setFresh] = useState('');
  const [needGit, setNeedGit] = useState(false);
  const [busy, setBusy] = useState(false);
  const [typed, setTyped] = useState('');
  const open = (p) =>
    act(async () => {
      const d = await api('GET', `fs${p ? `?path=${encodeURIComponent(p)}` : ''}`);
      setDir(d);
      setTyped(d.path);
    });
  useEffect(() => void open(), []);
  useEffect(() => setNeedGit(false), [dir?.path, fresh]);
  if (!dir) return html`<p class="hint">폴더를 불러오는 중…</p>`;
  const join = (n) => (dir.path.endsWith(dir.sep) ? dir.path + n : dir.path + dir.sep + n);
  const target = fresh.trim() ? join(fresh.trim()) : dir.path;
  const add = async (initGit) => {
    setBusy(true);
    try {
      const p = await api('POST', 'projects', { path: target, create: !!fresh.trim(), initGit });
      toast(`${p.name} 프로젝트를 등록했습니다.`);
      onDone(p);
    } catch (e) {
      if (e.status === 409) setNeedGit(true);
      else toast(e.message, 'error');
    }
    setBusy(false);
  };
  return html`<div class="add-project">
    <h2>프로젝트 추가</h2>
    ${dir.drives?.length > 1 &&
    html`<div class="row drives" role="group" aria-label="드라이브">
      ${dir.drives.map((d) => html`<button key=${d} type="button" aria-pressed=${dir.path.toUpperCase().startsWith(d)} onClick=${() => open(d)}>${d.slice(0, 2)}</button>`)}
    </div>`}
    <form class="path-form" onSubmit=${(e) => (e.preventDefault(), open(typed))}>
      <input class="path" aria-label="폴더 경로" value=${typed} spellcheck="false" autocapitalize="off" onInput=${(e) => setTyped(e.target.value)} />
      <button>이동</button>
    </form>
    <ul class="dirs">
      ${dir.parent && html`<li><button type="button" onClick=${() => open(dir.parent)}>↑ 상위 폴더</button></li>`}
      ${dir.dirs.map((d) => html`<li key=${d}><button type="button" onClick=${() => open(join(d))}>${d}</button></li>`)}
      ${!dir.dirs.length && html`<li class="hint">하위 폴더가 없습니다.</li>`}
    </ul>
    <label class="field"><span>새 폴더를 만들려면 이름 입력</span><input value=${fresh} placeholder="예: my-game" onInput=${(e) => setFresh(e.target.value.replace(/[\\/]/g, ''))} /></label>
    <p class="hint">등록할 폴더: <b class="path">${target}</b></p>
    ${needGit
      ? html`<div class="notice">
          <p>git으로 관리되지 않는 폴더입니다. 두 에이전트가 동시에 작업하고 결과를 되돌리려면 git이 필요합니다. <b>${target}</b>에 git 저장소를 만들고 지금 있는 파일을 첫 커밋으로 저장할까요?</p>
          <div class="row"><button class="primary" type="button" disabled=${busy} onClick=${() => add(true)}>git 저장소로 만들고 등록</button></div>
        </div>`
      : html`<div class="row"><button class="primary" type="button" disabled=${busy} onClick=${() => add(!!fresh.trim())}>${fresh.trim() ? '새 폴더로 등록' : '이 폴더 등록'}</button><button type="button" onClick=${() => onDone()}>취소</button></div>`}
  </div>`;
}

