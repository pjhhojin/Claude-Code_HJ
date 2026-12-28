// Codex의 구조화 출력은 모든 속성이 required이고 additionalProperties가 false여야 한다.
const obj = (properties) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const str = (description) => ({ type: 'string', description });
const bool = (description) => ({ type: 'boolean', description });
const list = (items, description) => ({ type: 'array', items, ...(description && { description }) });
const oneOf = (values, description) => ({ type: 'string', enum: values, ...(description && { description }) });

export const PROPOSAL = obj({
  message: str('파트너와 사용자에게 보이는 대화체 의견. 3~8문장. 무엇을 어떻게 만들지, 왜 그렇게 나누는지.'),
  approach: str('기술 접근과 구조'),
  tasks: list(
    obj({
      title: str('작업 이름'),
      detail: str('할 일과 결과물'),
      suggested_agent: oneOf(['claude', 'codex']),
      can_run_parallel: bool('다른 작업과 동시에 진행할 수 있는지'),
    }),
  ),
  risks: list(str('위험 요소와 대비책')),
});

export const DISCUSS = obj({
  message: str('파트너에게 하는 말. 동의하는 점과 다르게 보는 점을 근거와 함께 대화체로.'),
  agree: bool('현재 합의안대로 진행해도 좋으면 true'),
  open_issues: list(str('아직 합의가 필요한 쟁점')),
});

export const plan = (agents, connectors) =>
  obj({
    summary: str('사용자가 읽을 계획 요약. 2~5문장.'),
    decisions: list(str('논의 끝에 정한 핵심 결정')),
    tasks: list(
      obj({
        id: str('짧은 영문 id. 예: player-move'),
        title: str('작업 이름'),
        description: str('담당자가 이것만 읽고 작업할 수 있을 만큼 구체적인 지시. 인터페이스·경로·이름 규칙 포함.'),
        assignee: oneOf(agents),
        depends_on: list(str('선행 작업 id')),
        files: list(str('만들거나 고칠 파일·폴더 경로')),
        tools: list(connectors.length ? oneOf(connectors) : str('사용 가능한 도구가 없으므로 비워 둔다')),
        acceptance: str('완료 판단 기준'),
      }),
    ),
  });

export const PLAN_CHECK = obj({
  approve: bool('이 계획으로 시작해도 좋으면 true'),
  message: str('파트너에게 하는 말'),
  changes: list(str('꼭 필요한 수정 사항. 없으면 빈 배열')),
});

export const TASK_RESULT = obj({
  status: oneOf(['done', 'blocked'], '사용자의 결정이나 조치 없이는 진행할 수 없을 때만 blocked'),
  summary: str('한 일 요약. 2~5문장.'),
  handoff: str('다음 작업자가 알아야 할 것: 공개 인터페이스, 파일 위치, 주의점'),
  checks: str('실제로 실행해 확인한 내용. 확인하지 못했으면 그 사실과 이유.'),
  question: str('blocked일 때 사용자에게 할 질문. 아니면 빈 문자열'),
});

export const REVIEW = obj({
  verdict: oneOf(['approve', 'request_changes']),
  message: str('작성자에게 하는 말. 1~4문장.'),
  issues: list(
    obj({
      severity: oneOf(['critical', 'major', 'minor']),
      file: str('파일 경로. 없으면 빈 문자열'),
      detail: str('문제와 고치는 방법'),
    }),
  ),
});

export const VERIFY = obj({
  ok: bool('요청한 것이 동작하는 상태로 합쳐졌으면 true'),
  summary: str('사용자에게 드리는 최종 보고. 무엇이 만들어졌는지.'),
  how_to_run: str('실행하거나 확인하는 방법'),
  checks: list(obj({ name: str('확인 항목'), result: oneOf(['pass', 'fail', 'not_run']), detail: str('근거') })),
  remaining: list(str('남은 문제나 다음에 하면 좋은 일')),
});
