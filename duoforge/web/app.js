import { AddProject, Composer } from '/composer.js';
import { act, ACTIVE, ago, api, connect, dismiss, ENGINE_NAME, html, missionStatus, progress, render, Status, toast, useEffect, useState, useStore } from '/lib.js';
import { MissionView } from '/mission.js';
import { SettingsView, ToolsView } from '/settings.js';

const PROJECT_KEY = 'duoforge.project';

function useHash() {
  const [h, set] = useState(location.hash);
  useEffect(() => {
    const f = () => {
      set(location.hash);
      if (!/^#\/m\/[\w-]+\//.test(location.hash)) scrollTo(0, 0);
    };
    addEventListener('hashchange', f);
    return () => removeEventListener('hashchange', f);
  }, []);
  return h.replace(/^#\/?/, '').split('/');
}

const sorted = (missions, pid) => [...missions.values()].filter((m) => !pid || m.projectId === pid).sort((a, b) => b.createdAt - a.createdAt);

function MissionList({ list, current }) {
  return html`<ul class="mission-list">
    ${list.map(
      (m) => html`<li key=${m.id}>
        <a href=${`#/m/${m.id}`} aria-current=${current === m.id ? 'page' : null}>
          <span class="title">${m.title}</span>
          <span class="meta"><${Status} m=${m} /><time>${ago(m.createdAt)}</time></span>
          ${ACTIVE.includes(m.status) && html`<progress max="1" value=${progress(m)}></progress>`}
        </a>
      </li>`,
    )}
  </ul>`;
}

function Home() {
  const { state, missions } = useStore();
  const [pid, setPid] = useState(() => localStorage.getItem(PROJECT_KEY));
  const [adding, setAdding] = useState(false);
  const project = state.projects.find((p) => p.id === pid) || state.projects[0];
  const pick = (id) => {
    localStorage.setItem(PROJECT_KEY, id);
    setPid(id);
  };
  if (adding || !project) {
    return html`<div class="page">
      ${!project && html`<h1>어떤 게임을 만들까요?</h1><p class="lead">게임 프로젝트 폴더를 고르면 Claude Code와 Codex가 함께 작업을 시작할 수 있습니다.</p>`}
      ${!state.system.git && html`<p class="problem">git이 설치되어 있지 않습니다. <a href="https://git-scm.com" target="_blank" rel="noreferrer">git-scm.com</a>에서 설치한 뒤 허브를 다시 켜 주세요.</p>`}
      <${AddProject}
        onDone=${(p) => {
          setAdding(false);
          if (p) pick(p.id);
        }}
      />
    </div>`;
  }
  const list = sorted(missions, project.id);
  const active = list.find((m) => ACTIVE.includes(m.status));
  return html`<div class="page">
    <div class="project-bar">
      <label
        ><span class="sr">프로젝트</span
        ><select value=${project.id} onChange=${(e) => (e.target.value === '__add' ? setAdding(true) : pick(e.target.value))}>
          ${state.projects.map((p) => html`<option key=${p.id} value=${p.id}>${p.name}</option>`)}
          <option value="__add">+ 프로젝트 추가</option>
        </select></label
      >
      <span class="hint path">${ENGINE_NAME[project.engine]} · ${project.path}</span>
      <button class="quiet" onClick=${() => confirm(`${project.name}을(를) 목록에서 뺄까요? 폴더와 파일은 그대로 남습니다.`) && act(() => api('DELETE', `projects/${project.id}`))}>목록에서 빼기</button>
    </div>
    ${active
      ? html`<a class="active-card" href=${`#/m/${active.id}`}><${Status} m=${active} /><b>${active.title}</b><progress max="1" value=${progress(active)}></progress><span class="hint">눌러서 진행 상황을 확인하고 추가 지시를 보낼 수 있습니다.</span></a>`
      : html`<${Composer} key=${project.id} project=${project} onCreated=${(m) => (location.hash = `#/m/${m.id}`)} />`}
    ${list.length > 0 && html`<h2>지난 지시</h2><${MissionList} list=${list} />`}
  </div>`;
}

function Pairing() {
  return html`<main class="gate"><img src="/icons/icon.svg" alt="" width="72" height="72" />
    <h1>이 기기는 아직 연결되지 않았습니다</h1>
    <p>PC의 DuoForge에서 설정 > 휴대폰 연결을 열고, 표시된 QR 코드를 이 기기로 찍어 주세요.</p>
    <p class="hint">PC에서 이 화면이 보이면 터미널에 표시된 접속 주소로 다시 열거나 DuoForge를 다시 실행해 주세요.</p>
  </main>`;
}

function App() {
  const s = useStore();
  const [view, id, tab] = useHash();
  const waiting = [...s.missions.values()].filter((m) => missionStatus(m).key === 'ask' && ACTIVE.includes(m.status)).length;
  useEffect(() => {
    document.title = waiting ? `(${waiting}) DuoForge` : 'DuoForge';
  }, [waiting]);
  if (!s.paired) return html`<${Pairing} />`;
  if (!s.state) return html`<main class="gate"><img src="/icons/icon.svg" alt="" width="72" height="72" /><p>허브에 연결하는 중…</p></main>`;
  const nav = [
    ['', '#/', '제작', waiting],
    ['tools', '#/tools', '도구'],
    ['settings', '#/settings', '설정'],
  ];
  const here = view === 'm' ? '' : view || '';
  return html`<div class="shell">
    <aside>
      <a class="brand" href="#/"><img src="/icons/icon.svg" alt="" width="28" height="28" /> DuoForge${s.state.system.demo && html`<small>데모</small>`}</a>
      <nav class="main-nav" aria-label="주 메뉴">
        ${nav.map(([k, href, n, badge]) => html`<a key=${k} href=${href} aria-current=${here === k ? 'page' : null}>${n}${badge ? html`<b class="badge" aria-label=${`응답 필요 ${badge}건`}>${badge}</b>` : ''}</a>`)}
      </nav>
      <div class="side-list"><${MissionList} list=${sorted(s.missions).slice(0, 30)} current=${view === 'm' ? id : null} /></div>
    </aside>
    <main>
      ${!s.online && html`<p class="offline" role="status">허브와 연결이 끊겼습니다. 다시 연결하는 중…</p>`}
      ${view === 'm' ? html`<${MissionView} key=${id} id=${id} tab=${tab} />` : view === 'tools' ? html`<${ToolsView} />` : view === 'settings' ? html`<${SettingsView} />` : html`<${Home} />`}
    </main>
    <div class="toasts" role="status" aria-live="polite">
      ${s.toasts.map((t) => html`<div key=${t.id} class=${`toast ${t.level}`}>${t.missionId ? html`<a href=${`#/m/${t.missionId}`} onClick=${() => dismiss(t.id)}>${t.text}</a>` : html`<span>${t.text}</span>`}<button aria-label="닫기" onClick=${() => dismiss(t.id)}>×</button></div>`)}
    </div>
  </div>`;
}

function deviceName() {
  const u = navigator.userAgent;
  const os = /Electron/.test(u) ? 'PC 앱' : /iPhone/.test(u) ? 'iPhone' : /iPad/.test(u) ? 'iPad' : /Android/.test(u) ? 'Android' : /Mac/.test(u) ? 'Mac' : /Windows/.test(u) ? 'Windows' : 'Linux';
  const br = /Electron/.test(u) ? '' : /Edg\//.test(u) ? 'Edge' : /Firefox\//.test(u) ? 'Firefox' : /Chrome\//.test(u) ? 'Chrome' : /Safari\//.test(u) ? 'Safari' : '';
  return [os, br].filter(Boolean).join(' · ');
}

const code = /^#pair=([\w-]+)$/.exec(location.hash)?.[1];
if (code) {
  history.replaceState(null, '', '/'); // 1회용 코드를 주소창과 방문 기록에 남기지 않는다
  // 이미 연결된 기기면 코드를 쓰지 않는다. 켤 때마다 기기 목록이 늘어나지 않게 한다.
  const known = await fetch('/api/ping').then((r) => r.ok, () => false);
  if (!known) await api('POST', 'pair', { code, name: deviceName() }).catch((e) => toast(e.message, 'error'));
}
render(html`<${App} />`, document.getElementById('app'));
connect();
