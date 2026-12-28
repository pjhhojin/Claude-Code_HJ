# DuoForge

Claude Code와 Codex가 함께 게임을 만드는 제작 허브입니다. PC에서 켜 두고 PC 앱, 브라우저, 휴대폰에서 같은 화면으로 지시하고 지켜봅니다.

## 무엇을 하나요

지시를 하나 보내면 다음 순서로 진행됩니다.

| 단계 | 하는 일 |
| --- | --- |
| 분석 | 두 에이전트가 각자 프로젝트를 읽고 제안합니다 (읽기 전용) |
| 논의 | 서로의 안을 번갈아 검토하고, 합의하면 끝냅니다 |
| 계획 | 작업을 나누고 담당과 선행 관계를 정합니다. 상대가 한 번 더 확인합니다 |
| 승인 | 계획을 보고 담당, 모델, 지시를 바꾸거나 다시 짜게 할 수 있습니다 (생략 가능) |
| 제작 | 서로 독립적인 작업은 동시에 진행합니다. 끝난 작업은 상대가 검토한 뒤 합칩니다 |
| 검증 | 합쳐진 결과를 실행해 보고, 확인한 것과 못 한 것을 나눠 보고합니다 |

- **모델 지정**: 지시할 때마다 에이전트별 모델과 추론 강도를 고릅니다. 계획 화면에서는 작업별로도 바꿀 수 있습니다.
- **최신화**: 모델 목록은 설치된 Claude Code와 Codex에서 직접 받아 옵니다. 코드에 적힌 모델 이름이 없습니다. 한 시간마다 다시 확인하고, 두 CLI는 쉬는 동안 자동으로 업데이트합니다(설정에서 끌 수 있음).
- **개입**: 진행 중에 추가 지시를 보내면 일하고 있는 에이전트에게 바로 전달됩니다. 일시정지, 멈춤, 이어서 진행, 실패한 작업을 상대에게 넘기기도 됩니다.
- **중단 복구**: 허브나 PC가 꺼져도 끝난 작업은 남고, 멈춘 단계부터 이어 갑니다.

## 준비물

1. [Node.js](https://nodejs.org) 20.11 이상, [git](https://git-scm.com)
2. Claude Code: `npm install -g @anthropic-ai/claude-code` 후 `claude auth login`
3. Codex: `npm install -g @openai/codex` 후 `codex login`
4. Unity나 Blender를 연결하려면 [uv](https://docs.astral.sh/uv/getting-started/installation/)

사용량은 각자 로그인한 계정에서 나갑니다. 둘 중 하나만 있어도 혼자 진행하는 방식으로 쓸 수 있습니다.

## 실행

```bash
cd duoforge
npm install

npm start          # 허브를 켜고 브라우저로 열기
npm run demo       # 계정 없이 가짜 에이전트로 화면 체험
```

PC 앱으로 쓰려면:

```bash
npm run desktop:install
npm run desktop          # 앱으로 실행
npm run desktop:build    # 지금 쓰는 운영체제용 설치 파일 만들기 (desktop/dist)
```

PC 앱은 창을 닫아도 트레이에 남아 휴대폰 접속을 유지합니다. 완전히 끄려면 트레이 메뉴에서 종료를 누릅니다.

## 휴대폰 연결

1. PC의 **설정 > 휴대폰 연결**에서 접속을 켜고 QR을 만듭니다.
2. 같은 와이파이의 휴대폰으로 QR을 찍습니다.
3. 브라우저 메뉴에서 **홈 화면에 추가**하면 앱처럼 열립니다.

작업은 PC에서 돌아가므로 PC와 허브가 켜져 있어야 합니다.

**밖에서 쓰려면** 공유기 포트를 여는 대신 [Tailscale](https://tailscale.com)을 권합니다. PC와 휴대폰에 설치하고 PC에서 `tailscale serve 4870`을 실행한 뒤, 나온 `https://…ts.net` 주소를 휴대폰 연결 화면의 "외부 접속 주소"에 넣고 QR을 만드세요.

## Unity와 Blender

**도구** 화면에서 연결 상태를 확인하고 PC의 프로그램을 열 수 있습니다.

- **Unity**: [MCP for Unity](https://github.com/CoplayDev/unity-mcp). "브리지 설치"를 누르면 프로젝트에 패키지가 추가됩니다. 에디터의 `Window > MCP for Unity`에서 서버를 시작하면 연결됩니다.
- **Blender**: [MCP for Blender](https://github.com/ahujasid/mcp-for-blender). `uvx mcp-for-blender install-addon` 후 Blender의 애드온 설정에서 켭니다.
- **그 밖의 도구**: Godot, Unreal 등 MCP 서버가 있는 프로그램은 실행 명령이나 URL로 추가할 수 있습니다.

둘 다 Unity Technologies나 Blender 재단이 아닌 커뮤니티가 만든 오픈소스입니다.

에디터는 하나뿐이므로 같은 도구를 쓰는 작업은 허브가 순서대로 돌립니다. Unity 작업은 에디터가 연 실제 프로젝트 폴더에서, 나머지는 작업마다 따로 만든 git 작업 폴더에서 진행합니다.

## 내 파일은 어떻게 되나요

- 모든 결과는 `duoforge/…` 브랜치에 쌓입니다. **반영**을 누르기 전에는 원래 브랜치가 바뀌지 않습니다.
- 제작 중에는 프로젝트 폴더가 그 브랜치로 전환되어 있습니다. 끝나면 반영하거나 되돌리기를 눌러 주세요.
- 되돌려도 결과 브랜치는 지우지 않습니다. 중단된 작업의 변경은 `git stash`에 보관합니다.
- 에이전트들의 중간 커밋에는 저장소의 커밋 훅을 실행하지 않습니다.

## 권한과 보안

| 권한 | 동작 |
| --- | --- |
| 나에게 물어보기 | 명령과 외부 도구 사용을 PC나 휴대폰에서 승인합니다 |
| 자동 심사 (기본) | 각 CLI의 자동 심사가 판단하고, 애매하면 물어봅니다 |
| 모두 허용 | 제한이 없습니다. 이 PC의 모든 파일에 접근할 수 있습니다 |

- 허브에 연결된 기기는 이 PC에서 명령을 실행시킬 수 있습니다. 믿는 기기만 연결하고, 잃어버린 기기는 설정에서 바로 끊으세요.
- 기본은 이 PC에서만 접속할 수 있고, 휴대폰 접속은 직접 켜야 열립니다. 연결 코드는 5분 동안 한 번만 쓸 수 있습니다.
- 와이파이 직접 접속(http)은 암호화되지 않습니다. 공용 와이파이에서는 켜지 말고 Tailscale을 쓰세요.
- 설정과 기록은 `~/.duoforge`에 저장됩니다(`DUOFORGE_HOME`으로 변경 가능).

## 구조

```
server/
  engine.js        미션 진행: 단계, 병렬 실행, 검토, 병합, 복구
  hub.js           프로젝트·미션·설정 관리
  models.js        모델 목록과 CLI 버전 최신화
  connectors.js    Unity, Blender, 사용자 MCP 도구
  locks.js git.js  에디터 순서 조정, 작업 폴더와 병합
  http.js auth.js  화면 제공, 실시간 전송, 기기 인증
  agents/          Claude Code(Agent SDK), Codex(app-server) 연결과 프롬프트
web/               PC와 휴대폰이 함께 쓰는 화면 (빌드 단계 없음)
desktop/           Electron 앱
```

`npm test`로 테스트를 실행합니다.
