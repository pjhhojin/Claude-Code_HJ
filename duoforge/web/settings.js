import { AgentCards, WorkOptions } from '/composer.js';
import { act, AgentMark, AGENTS, ago, api, html, NAME, toast, useState, useStore } from '/lib.js';

const INSTALL = {
  claude: { cmd: 'npm install -g @anthropic-ai/claude-code', login: 'claude auth login', url: 'https://code.claude.com/docs' },
  codex: { cmd: 'npm install -g @openai/codex', login: 'codex login', url: 'https://github.com/openai/codex' },
};

function AgentPanel({ id }) {
  const { state } = useStore();
  const a = state.agents[id];
  const [busy, setBusy] = useState(false);
  const run = async (fn, done) => {
    setBusy(true);
    if ((await act(fn)) && done) toast(done);
    setBusy(false);
  };
  const text = { checking: '확인 중', ready: '사용 가능', missing: '설치 필요', login: '로그인 필요', error: '확인 실패' }[a.state];
  return html`<article class=${`panel ${id}`}>
    <header><h3><${AgentMark} id=${id} /> ${NAME[id]}</h3><span class=${`status ${a.state === 'ready' ? 'done' : a.state === 'checking' ? 'off' : 'ask'}`}>${text}</span></header>
    ${a.state === 'missing' && html`<p>PC 터미널에서 설치한 뒤 새로고침해 주세요.</p><pre>${INSTALL[id].cmd}</pre><a href=${INSTALL[id].url} target="_blank" rel="noreferrer">설치 안내</a>`}
    ${a.state === 'login' && html`<p>PC 터미널에서 로그인한 뒤 새로고침해 주세요.</p><pre>${INSTALL[id].login}</pre>`} ${a.error && html`<p class="error-text">${a.error}</p>`}
    ${a.version &&
    html`<dl>
      <dt>버전</dt><dd>${a.version}${a.outdated ? ` → ${a.latest} 나옴` : a.latest ? ' (최신)' : ''}</dd>
      ${a.plan && html`<dt>계정</dt><dd>${a.plan}</dd>`} <dt>모델</dt><dd>${a.models.length}개${a.checkedAt ? ` · ${ago(a.checkedAt)} 확인` : ''}</dd>
      ${a.usage?.windows.map((w) => html`<dt key=${w.label}>${w.label} 한도</dt><dd><meter min="0" max="1" high="0.8" value=${w.used}></meter> ${Math.round(w.used * 100)}% 사용</dd>`)}
    </dl>`}
    ${a.models.length > 0 && html`<details><summary>모델 목록</summary><ul class="models">${a.models.map((m) => html`<li key=${m.id}><b>${m.name}</b>${m.newSince ? html` <em>새 모델</em>` : ''}<small>${m.resolved}${m.alias ? ' · 새 버전이 나오면 자동으로 옮겨 감' : ''}</small></li>`)}</ul></details>`}
    <div class="row">
      <button disabled=${busy} onClick=${() => run(() => api('POST', `agents/${id}/refresh`), '모델 목록을 새로 받았습니다.')}>새로고침</button>
      ${a.outdated && html`<button class="primary" disabled=${busy || a.updating} onClick=${() => run(() => api('POST', `agents/${id}/update`), `${NAME[id]}을(를) 업데이트했습니다.`)}>${a.updating ? '업데이트 중…' : `${a.latest}(으)로 업데이트`}</button>`}
    </div>
  </article>`;
}

function Pairing() {
  const { state } = useStore();
  const [pair, setPair] = useState(null);
  const [base, setBase] = useState('');
  return html`<section>
    <h2>휴대폰 연결</h2>
    <label class="check"><input type="checkbox" checked=${state.settings.lan} onChange=${(e) => act(() => api('PUT', 'settings', { lan: e.target.checked })).then(() => setPair(null))} /> 같은 네트워크의 기기에서 접속 허용</label>
    <p class="hint">연결한 기기는 이 PC에서 작업을 지시할 수 있습니다. 집처럼 믿을 수 있는 네트워크에서만 켜 주세요.</p>
    ${state.settings.lan &&
    html`<label class="field"><span>외부 접속 주소 (Tailscale 등을 쓸 때만)</span><input value=${base} placeholder="https://my-pc.tailnet.ts.net" onInput=${(e) => setBase(e.target.value)} /></label>
      <div class="row"><button class="primary" onClick=${() => act(async () => setPair(await api('POST', 'pairing', { base })))}>연결 QR 만들기</button></div>`}
    ${pair && html`<div class="qr"><img alt="휴대폰 연결 QR 코드" src=${`data:image/svg+xml,${encodeURIComponent(pair.svg)}`} /><div><p>휴대폰 카메라로 찍어 주세요. 5분 동안 한 번만 쓸 수 있습니다.</p><p class="path">${pair.url}</p></div></div>`}
    <h3>연결된 기기</h3>
    <ul class="devices">
      ${state.devices.map((d) => html`<li key=${d.id}><span>${d.name}<small>${ago(d.createdAt)} 연결</small></span><button class="danger" onClick=${() => confirm(`${d.name}의 연결을 끊을까요?`) && act(() => api('DELETE', `devices/${d.id}`))}>끊기</button></li>`)}
    </ul>
  </section>`;
}

const PATHS = { claudePath: 'Claude Code 실행 파일', codexPath: 'Codex 실행 파일', unityPath: 'Unity 실행 파일', blenderPath: 'Blender 실행 파일' };

export function SettingsView() {
  const { state } = useStore();
  const s = state.settings;
  const [defaults, setDefaults] = useState(s.defaults);
  const [paths, setPaths] = useState(() => Object.fromEntries(Object.keys(PATHS).map((k) => [k, s[k]])));
  const save = async (patch) => (await act(() => api('PUT', 'settings', patch))) && toast('저장했습니다.');
  return html`<div class="page">
    <h1>설정</h1>
    <section>
      <h2>에이전트와 모델</h2>
      <div class="panels">${AGENTS.map((a) => html`<${AgentPanel} key=${a} id=${a} />`)}</div>
      <label class="check"><input type="checkbox" checked=${s.autoUpdateCli} onChange=${(e) => act(() => api('PUT', 'settings', { autoUpdateCli: e.target.checked }))} /> 쉬는 동안 Claude Code와 Codex를 자동으로 최신 버전으로 유지</label>
      <p class="hint">모델 목록은 두 프로그램에서 직접 받아 옵니다. 한 시간마다 새로 확인하고, 새 모델이 보이면 알려 드립니다.</p>
    </section>
    <${Pairing} />
    <section>
      <h2>새 미션의 기본값</h2>
      <${AgentCards} value=${defaults.agents} onChange=${(agents) => setDefaults({ ...defaults, agents })} />
      <${WorkOptions} value=${defaults} onChange=${setDefaults} />
      <div class="row"><button class="primary" onClick=${() => save({ defaults })}>기본값 저장</button></div>
    </section>
    <section>
      <h2>실행 파일 경로</h2>
      <p class="hint">비워 두면 자동으로 찾습니다.</p>
      ${Object.entries(PATHS).map(([k, n]) => html`<label key=${k} class="field"><span>${n}</span><input value=${paths[k]} placeholder="자동" onInput=${(e) => setPaths({ ...paths, [k]: e.target.value })} /></label>`)}
      <div class="row"><button onClick=${() => save(paths)}>경로 저장</button></div>
    </section>
  </div>`;
}

/* ---------- 제작 도구 ---------- */

const GUIDE = {
  unity: ['Unity 프로젝트를 등록하고 아래에서 "브리지 설치"를 누릅니다.', 'Unity 에디터에서 그 프로젝트를 열고 메뉴 Window > MCP for Unity를 엽니다.', '창에서 서버를 시작해 연결 상태가 되면 준비가 끝납니다.'],
  blender: ['PC 터미널에서 uvx mcp-for-blender install-addon 을 실행합니다.', 'Blender의 Edit > Preferences > Add-ons에서 MCP for Blender를 켭니다.', 'Blender가 켜져 있으면 자동으로 연결됩니다.'],
};

function Connector({ c }) {
  const { state } = useStore();
  const [busy, setBusy] = useState(false);
  const units = state.projects.filter((p) => p.engine === 'unity');
  const [pid, setPid] = useState(units[0]?.id || '');
  const run = async (fn, done) => {
    setBusy(true);
    const r = await act(fn);
    if (r && done) toast(typeof done === 'function' ? done(r) : done);
    setBusy(false);
  };
  const s = c.status;
  const st = !c.enabled ? ['off', '사용 안 함'] : s?.server === 'error' ? ['failed', '오류'] : s?.online ? ['done', '연결됨'] : ['ask', '꺼짐'];
  return html`<article class="panel">
    <header><h3>${c.name}</h3><span class=${`status ${st[0]}`}>${st[1]}</span></header>
    <p>${c.purpose}</p>
    ${s?.note && html`<p class="hint">${s.note}</p>`} ${s?.error && html`<p class="error-text">${s.error}</p>`}
    ${c.builtin && html`<dl><dt>프로그램</dt><dd class="path">${c.exe || '찾지 못함. 설정에서 경로를 지정할 수 있습니다.'}</dd></dl>`}
    ${s?.tools?.length > 0 && html`<details><summary>도구 ${s.tools.length}개</summary><p class="path">${s.tools.join(', ')}</p></details>`}
    ${GUIDE[c.id] && html`<details open=${c.enabled && !s?.online}><summary>연결 방법</summary><ol>${GUIDE[c.id].map((g) => html`<li key=${g}>${g}</li>`)}</ol><a href=${c.homepage} target="_blank" rel="noreferrer">${c.homepage}</a></details>`}
    ${c.id === 'unity' && units.length > 0 && html`<label class="field"><span>Unity 프로젝트</span><select value=${pid} onChange=${(e) => setPid(e.target.value)}>${units.map((p) => html`<option key=${p.id} value=${p.id}>${p.name}</option>`)}</select></label>`}
    <div class="row">
      <button disabled=${busy || !c.enabled} onClick=${() => run(() => api('POST', `connectors/${c.id}/test`), (r) => (r.server === 'ok' ? `MCP 서버가 응답했습니다. 도구 ${r.tools.length}개` : '연결하지 못했습니다.'))}>${busy ? '확인 중…' : '연결 확인'}</button>
      ${c.exe && (c.id !== 'unity' || pid) && html`<button disabled=${busy} onClick=${() => run(() => api('POST', `connectors/${c.id}/launch`, { projectId: c.id === 'unity' ? pid : undefined }), `PC에서 ${c.name}을(를) 열었습니다.`)}>PC에서 열기</button>`}
      ${c.id === 'unity' && pid && html`<button disabled=${busy} onClick=${() => run(() => api('POST', `projects/${pid}/unity-bridge`), (r) => (r.already ? '이미 설치되어 있습니다.' : '추가했습니다. Unity 에디터로 돌아가면 내려받습니다.'))}>브리지 설치</button>`}
      <button onClick=${() => act(() => api('PUT', 'connectors', { id: c.id, enabled: !c.enabled }))}>${c.enabled ? '사용 안 함' : '사용'}</button>
      ${!c.builtin && html`<button class="danger" onClick=${() => confirm(`${c.name}을(를) 삭제할까요?`) && act(() => api('DELETE', `connectors/${c.id}`))}>삭제</button>`}
    </div>
  </article>`;
}

function AddConnector() {
  const blank = { name: '', id: '', target: '', purpose: '', env: '', exclusive: true, mainWorkspace: false };
  const [f, setF] = useState(blank);
  const set = (k) => (e) => setF({ ...f, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value });
  const submit = async (e) => {
    e.preventDefault();
    const t = f.target.trim();
    const words = (t.match(/"[^"]*"|\S+/g) || []).map((w) => w.replace(/^"|"$/g, ''));
    const pairs = Object.fromEntries(f.env.split('\n').map((l) => l.trim()).filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim()]));
    const server = /^https?:/.test(t) ? { url: t, headers: pairs } : { command: words[0], args: words.slice(1), env: pairs };
    if (await act(() => api('PUT', 'connectors', { ...f, server }))) {
      toast(`${f.name || f.id}을(를) 추가했습니다. 연결 확인을 눌러 보세요.`);
      setF(blank);
    }
  };
  return html`<details class="panel">
    <summary>다른 도구 추가 (Godot, Unreal, Figma 등 MCP 서버)</summary>
    <form onSubmit=${submit}>
      <label class="field"><span>이름</span><input value=${f.name} placeholder="Godot" onInput=${set('name')} /></label>
      <label class="field"><span>ID (영문 소문자)</span><input required value=${f.id} placeholder="godot" pattern="[a-z][a-z0-9_\\-]+" onInput=${set('id')} /></label>
      <label class="field"><span>실행 명령 또는 URL</span><input required value=${f.target} placeholder="npx -y some-mcp-server" onInput=${set('target')} /></label>
      <label class="field"><span>어떤 일에 쓰는지 (에이전트가 읽고 판단합니다)</span><input value=${f.purpose} onInput=${set('purpose')} /></label>
      <label class="field"><span>환경 변수 또는 HTTP 헤더 (한 줄에 이름=값)</span><textarea rows="2" value=${f.env} onInput=${set('env')}></textarea></label>
      <label class="check"><input type="checkbox" checked=${f.exclusive} onChange=${set('exclusive')} /> 한 번에 한 작업만 사용</label>
      <label class="check"><input type="checkbox" checked=${f.mainWorkspace} onChange=${set('mainWorkspace')} /> 에디터가 프로젝트 폴더를 직접 엶</label>
      <p class="hint">이 명령은 이 PC에서 실행됩니다. 믿을 수 있는 서버만 추가해 주세요.</p>
      <div class="row"><button class="primary">추가</button></div>
    </form>
  </details>`;
}

export function ToolsView() {
  const { state } = useStore();
  return html`<div class="page">
    <h1>제작 도구</h1>
    <p class="lead">두 에이전트가 작업 중에 직접 조작할 프로그램입니다. 에디터가 하나뿐인 도구는 허브가 순서를 정해 줍니다.</p>
    ${!state.system.uv && html`<p class="problem">Unity와 Blender 연결에는 uv가 필요합니다. <a href="https://docs.astral.sh/uv/getting-started/installation/" target="_blank" rel="noreferrer">설치 안내</a></p>`}
    <div class="panels">${state.connectors.map((c) => html`<${Connector} key=${c.id} c=${c} />`)}</div>
    <${AddConnector} />
  </div>`;
}
