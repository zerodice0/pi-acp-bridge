# pi-acp-bridge 설계

상태: **승인됨(2026-12-09).** 실행 구조(4.1절 C': 구성원마다 도구 호스트, `agy acp`는 자동 실행되는 공유 브로커에서 공유)와 8절의 Q1~Q8 결정, 사전 실측(P0) 결과를 반영한 이 문서를 사용자가 승인했습니다. 구현은 7절의 단계 계획을 따릅니다. 승인 뒤 pi-team 계약 검토를 반영해 5절의 공개 계약을 구체화했고(호스트 실행 인자, `end` 횟수, resume 입력, usage 형식, 도구·지시 업데이트), 새로 생긴 Q9~Q11도 모두 정해졌습니다.

이 문서에서 「실측」은 pi 1.8.0과 Antigravity CLI(`agy`) 1.5.27을 Linux 호스트에서 직접 실행해 확인한 사실이고, 「미확인」은 아직 실행해 보지 않은 사실입니다. 경로는 `~`, `<cwd>`, `<run>` 같은 자리표시자로 적습니다.

## 1. 목표와 범위

### 1.1 목표

1. pi에서 Antigravity 구독을 쓰되, `agy`를 pi의 모델 provider로 감싸지 않고 **pi의 하위 에이전트**로 부립니다.
2. 가장 중요한 쓰임은 pi-team의 구성원(서브 태스크)입니다. 팀장은 기존 역할과 나란히 놓인 `agy` 역할을 필요할 때만 고릅니다.
3. `agy`는 자기 도구(파일 읽기·편집, 터미널 등)를 그대로 쓰고, pi 쪽 도구 가운데 허용된 것(교훈 검색·기록, 팀 우편 등)을 MCP로 함께 씁니다.
4. 연결은 `agy -p` 단발 실행이 아니라 ACP(`agy acp`)로 합니다. 실행 중 steer, 중단, 재개, 승인 정책을 지원해야 하기 때문입니다.

### 1.2 pi-acp-bridge가 맡는 일

1. **ACP 실행기:** 호스트 전체에서 공유하는 `agy acp`를 공유 브로커로 자동 실행하고, 구성원별 세션을 관리합니다. `session/new`(cwd, mcpServers), `session/prompt`, 실행 중 steer, `session/cancel`, `session/load`·`session/resume`, `session/set_mode`, 승인 요청 응답, usage 기록, 이벤트 로그를 맡습니다. 구조는 ACP 범용으로 두되 처음에는 `agy`만 지원합니다.
2. **도구 게이트웨이:** 허용된 pi 도구를 MCP로 외부 에이전트에 제공하고, 호출자가 넘긴 정책으로 승인 요청에 답합니다.
3. **헤드리스 호스트와 공유 브로커:** 구성원마다 도구를 실행하는, 모델을 부르지 않는 pi 프로세스와, `agy acp`를 가진 호스트 전체의 브로커 프로세스입니다. 이 항목은 원래 합의한 두 가지에 더해 이 문서가 정한 것입니다(4.1절, 4.10절).
4. **공개 계약:** 다른 확장과는 `pi.events`로만 통신하고, 이벤트 데이터에 계약 버전을 넣습니다(5절).

### 1.3 하지 않는 일

- `registerProvider`로 `agy`를 pi 모델처럼 감싸지 않습니다. pi의 에이전트 루프가 `agy`에게 한 턴씩 추론을 시키는 구조를 만들지 않습니다.
- Antigravity의 OAuth 토큰이나 자격 증명 파일을 읽지 않습니다. 인증은 `agy`가 스스로 처리합니다.
- `agy` 실행 파일, 설정, 플러그인을 고치지 않고, `--dangerously-skip-permissions`를 쓰지 않습니다.
- pi-team, pi-autolearn 같은 특정 확장의 기능을 이 패키지에 넣지 않습니다. 다른 확장은 이 패키지를 import하지 않고 규약(4.7절)만 맞춥니다.

## 2. 약관 전제

[Google Antigravity 추가 약관](https://antigravity.google/terms/)은 다음을 금지합니다.

- Antigravity가 제공한 자격 증명(OAuth 토큰 등)을 공식 런타임 밖의 외부 소프트웨어에서 직접 쓰는 것
- 런타임을 수정·우회하거나, 하네스를 외부 에이전트 루프나 추론 백엔드의 raw model proxy로 쓰는 것
- 개인 이용권(entitlement)을 여러 사용자가 공유·풀링·재판매하는 것

같은 약관은 수정하지 않은 하네스를 지원되는 인터페이스로 실행하는 것, 다른 하네스의 도구나 하위 에이전트로 부르는 것, 헤드리스 모드, ACP, MCP, rules, plugins를 명시적으로 허용합니다.

이 설계는 다음 방식으로 허용 범위 안에 머뭅니다.

- `agy`는 작업 하나(brief)를 받아 자기 루프로 끝까지 수행하고 결과를 돌려주는 하위 에이전트입니다. pi 모델 목록에 나타나지 않고, pi의 대화 기록을 `agy`에게 넘겨 다음 응답을 받아 오는 일을 하지 않습니다.
- pi는 ACP 클라이언트이자 MCP 도구 제공자입니다. 이는 편집기가 `agy acp`를 띄우는 공식 사용 방식과 같은 구조입니다.
- `agy acp` 하나가 여러 세션을 처리하는 것은 `agy acp`의 기본 동작입니다(`--process-per-session` 기본값 false). 편집기가 에이전트 탭을 여러 개 여는 것과 같습니다.

공유 브로커가 이용권 공유 금지와 모델 프록시 금지에 걸리지 않도록 다음을 지킵니다.

1. 브로커와 그 소켓은 같은 OS 사용자만 접근합니다. 네트워크(tailnet 포함)로 열지 않고, 다른 호스트는 각자 자기 `agy` 로그인을 씁니다.
2. 수정하지 않은 `agy`가 작업 하나를 자기 루프로 끝까지 수행합니다. 다른 확장에 공개하는 계약(5절)은 작업(run) 단위뿐이고, 프롬프트를 넣으면 답만 돌려주는 API는 두지 않으며, pi 모델 목록에 `agy`를 등록하지 않습니다. 브로커와 호스트 사이의 내부 프로토콜은 세션 단위 ACP 요청을 전달하지만, 이 패키지 밖에는 공개하지 않습니다.
3. 사용량 제한에 걸리면 자동 재시도를 반복하지 않고, 여러 계정을 번갈아 쓰지 않습니다. 약관이 금지하는 서비스 남용을 피하기 위해서입니다. 동시 실행 상한은 두지 않습니다(2026-12-09 사용자 결정, 4.8절). 동시 실행이 많아지면 `agy`의 사용량 제한이 먼저 걸리고, 브리지는 그 제한을 우회하지 않습니다.

그 밖에 알아 둘 점은 다음과 같습니다. 아래는 2026-12-09에 [약관](https://antigravity.google/terms/), [모델 문서](https://antigravity.google/docs/models.md), [플랜 문서](https://antigravity.google/docs/plans.md), [Anthropic Commercial Terms](https://www.anthropic.com/legal/commercial-terms) 원문을 읽고 정리한 해석이며, 법률 검토는 아닙니다.

- 약관상 Google은 대화 내용(Interactions)을 기록해 개선과 학습에 쓰고, 사람이 검토할 수도 있습니다. agy 구성원에게 준 지시, 저장소 코드, MCP로 넘긴 도구 결과도 여기에 들어갑니다. README에 이 사실과 Antigravity 설정에서 데이터 사용을 끄는 방법을 안내합니다.
- 유료 플랜에서 AI Credit Overages가 Always이면 구성원이 기본 할당량을 다 쓴 뒤 유료 크레딧을 씁니다. README에 자동화 전에 Never로 두라고 안내합니다.
- agy에서 Claude 모델(유료 Google AI Pro·Ultra)을 고르면 Anthropic Commercial Terms가 함께 적용됩니다. 그 사용 제한은 경쟁 제품을 만들거나 경쟁 모델을 학습시키는 것, 재판매, 리버스 엔지니어링이므로, 코딩 작업을 맡기는 하위 에이전트 사용은 여기에 해당하지 않는다고 봅니다. 설계는 run의 모델 ID만 바꾸면 되므로 모델에 따라 달라지지 않습니다.

## 3. 실측으로 확인한 사실과 미확인 사항

### 3.1 agy ACP (agy 1.5.27)

| 항목 | 결과 |
|---|---|
| `initialize` | `loadSession`, 세션 `resume`·`close`·`load`·`list`·`fork`, `mcpCapabilities.http: true`, `_meta.antigravity.systemPrompt.append: true`를 선언합니다. `sse`는 선언하지 않습니다. |
| `session/new` | `cwd`와 stdio `mcpServers`(command, args, env)를 받습니다. 모드는 `default`, `accept-edits`, `auto`, `plan`이고 `session/set_mode`로 바꿉니다. 모델과 추론 강도(`thought_level`)는 설정 항목(`session/set_config_option`)으로 바꿉니다. |
| MCP 도구 호출 | `session/new`로 넘긴 stdio MCP 서버의 도구를 `agy`가 실제로 호출했습니다(실측). HTTP MCP는 선언만 확인했습니다(미확인). |
| 승인 | MCP 도구와 터미널 명령은 실행 전에 `session/request_permission` 요청이 옵니다. MCP 도구는 `rawInput`에 `ServerName`, `ToolName`, `Arguments`가, 터미널은 `kind: "execute"`와 `rawInput.CommandLine`이 들어 있고 `locations`는 없습니다. 옵션은 `allow`(`allow_once`)와 `deny`(`reject_once`)입니다. `deny`로 답하면 명령이 실행되지 않고 도구 호출이 `failed`로 끝납니다(P0 실측). **작업 폴더 안의 파일 편집(`edit_file`, `kind: "edit"`)은 `default`와 `plan` 모드 모두에서 승인 요청 없이 바로 적용됐습니다**(P0 실측). 편집 경로는 `tool_call` 알림의 `locations`와 `rawInput.Path`로 옵니다. 작업 폴더 밖 편집의 승인 여부는 미확인입니다. |
| steer | 승인 대기 중에는 두 번째 `session/prompt`가 `-32603`(“answer it or send session/cancel, then send this prompt again”)으로 거부됩니다. 승인 대기가 아닐 때는 실행 중인 턴에 steer로 들어갑니다. 이때 **첫 prompt가 steer 직후 `end_turn`으로 응답하고, 턴은 steer prompt 아래에서 이어져 그 prompt가 나중에 따로 응답합니다.** 두 응답은 서로 다른 usage를 가집니다(P0 실측). |
| 취소 | `session/cancel`을 id 없는 알림으로 보내면 진행 중인 `session/prompt`가 `stopReason: "cancelled"`로 끝납니다(실측). |
| 재개 | 다른 프로세스에서 같은 `sessionId`, `cwd`, `mcpServers`로 `session/load`(이전 기록 재생)와 `session/resume`(재생 없음)이 성공했습니다. `mcpServers`의 환경 변수 값을 바꿔도 되고, 바꾼 값으로 MCP 서버가 새로 뜹니다. 같은 프로세스에서 `session/close`한 세션도 `session/resume`으로 다시 열립니다(P0 실측). |
| usage | `session/prompt` 응답에 입력·출력·캐시·추론 토큰이 오고, 취소한 턴에도 옵니다. `usage_update` 알림은 컨텍스트 점유량이며 계정 할당량이 아닙니다. |
| 할당량 | `agy usage --json`이 모델 그룹별 주간 잔여 비율(`remaining_fraction`)과 재설정 시각을 돌려줍니다. 프롬프트를 보내지 않는 명령입니다. 가장 낮은 추론 강도의 짧은 시험 프롬프트 몇 번만으로도 주간 잔여 비율이 눈에 띄게 줄었고, 도구를 한두 번 부르는 짧은 턴도 수만 토큰 규모였습니다. |
| `plan` 모드 | 읽기 전용 경계가 아닙니다. `plan`에서도 작업 폴더 안의 파일 편집이 승인 없이 적용됐습니다. 터미널 명령은 승인 요청이 와서 거부할 수 있었습니다(P0 실측). |
| 시스템 프롬프트 추가 | `session/new`의 `params._meta.antigravity.systemPrompt.append`에 문자열을 넣으면 지시가 반영됩니다(P0 실측). |
| 질문(elicitation) | `initialize`에 `clientCapabilities.elicitation: {"form": {}}`를 선언하면 `elicitation/create`(form 모드, `requestedSchema`에 선택지)가 옵니다. `{"action":"decline"}`으로 답하면 에이전트가 질문을 건너뛰고 턴을 마칩니다(P0 실측). |
| 권한 규칙 | 작업 폴더의 `.agents/settings.json`에 둔 허용 규칙은 ACP 승인 요청을 없애지 못했습니다. `agy --settings <파일> acp`로 넘긴 규칙도 마찬가지였습니다. 정확한 파일 경로의 `write_file` 거부 규칙을 넣어도 작업 폴더 안 편집은 승인 없이 적용됐고, 허용 규칙을 넣은 경로에도 승인 요청이 왔습니다(P0 실측). 작업 폴더 밖의 새 파일 쓰기는 `kind: "edit"`, `rawInput.Path`, `locations`가 담긴 승인 요청이 옵니다. 사용자 전역 설정의 규칙이 ACP에 적용되는지는 미확인입니다. |
| MCP 서버 이름 | 같은 프로세스에서 다른 세션이 같은 이름의 MCP 서버를 넘기면 `agy`가 뒤의 이름을 `<이름>_<난수>`로 바꿔 부릅니다(P0 실측). |
| 주의 | `agy plugin <하위 명령> --help`는 도움말 대신 명령을 실행합니다. 도움말은 `agy help <명령>`으로 봅니다. |

### 3.2 pi 1.8.0의 도구 실행 (모델 호출 없이 실측)

| 질문 | 결과 |
|---|---|
| 이벤트 처리기에서 `ctx.executeTool()`을 쓸 수 있는가 | **없습니다.** `session_start`, `tool_call`, `tool_result`, `tool_execution_*` 처리기의 ctx에 `executeTool`과 `tools`가 없고, `pi.events` 콜백은 데이터 인자 하나만 받습니다. `executeTool`은 도구 `execute()`의 ctx에만 있습니다. |
| 도구 ctx를 저장해 두었다가 나중에 쓰면 | 호출은 성공하지만 그 ctx를 만든 세션(cwd, 세션 ID) 기준으로 실행됩니다. 결과가 기록(`nestedCalls`)에 남지 않고, 첫 지연 호출의 ID가 이미 쓴 중첩 호출 ID와 겹쳤습니다. `/reload` 뒤에는 `stale` 예외가 납니다. 지원되는 사용법이 아닙니다. |
| 모델을 부르지 않은 pi 프로세스에서 다른 확장의 도구를 실행할 수 있는가 | **됩니다.** 공개 저수준 API `@earendil-works/pi-agent-core`의 `runToolCall`에 세션의 활성 도구, `agent.beforeToolCall`/`afterToolCall`, 합성 assistant 메시지(세션에 저장하지 않음)를 넘기면 모델 호출 0회로 실행됩니다. 인자 검증, `tool_call` 차단, `tool_result` 수정이 적용됩니다. 최상위 `tool_execution_*` 이벤트와 대화 기록은 남지 않습니다. |
| 위 경로의 한계 | 실행된 도구가 다시 `ctx.executeTool()`을 부르면 세션에 assistant 메시지가 없어 실패합니다. `session.getToolDefinition().execute()`나 `agent.state.tools[].execute()`를 직접 부르면 `tool_call` 처리기와 인자 검증을 건너뜁니다. |
| RPC 모드 | `pi --mode rpc`에는 등록된 도구를 직접 실행하는 명령이 없습니다. |

### 3.3 pi-team과 다른 확장 (코드 확인)

- pi-team 구성원은 분리된 `pi --mode json` 프로세스 하나이며, 상주 서버나 소켓이 없습니다. run에 필요한 것은 모두 run 폴더(`teams/<team>/runs/<runId>/`)에 있어서, 팀장이 `/reload`하거나 세션을 넘겨도 파일만 다시 읽습니다. `live.json`과 `result.md`는 구성원 프로세스가 씁니다. `status.json`은 주로 구성원 프로세스가 쓰지만, 팀장 쪽도 `starting`(런처), 프로세스가 사라진 run의 `lost`, 강제 종료 뒤의 상태를 씁니다. `spec.json`은 런처가, `delivery.json`은 팀장 쪽 전달 코드가 씁니다. 팀장 쪽은 구성원을 끝낼 때 프로세스 그룹 전체에 신호를 보냅니다. 제어(steer, follow_up, interrupt, stop)는 run의 `control/` 폴더에 파일을 넣어 전달합니다.
- pi-team의 다른 코드는 `runtime/index.ts`만 가져다 쓰고, 백엔드는 동적 import로만 싣습니다(`runtime-boundary.test.ts`가 확인).
- 뷰어는 `status.json`·`live.json`과 함께 구성원 세션 JSONL(`status.sessionFile`)을 읽어 대화와 비용을 보여 줍니다.
- 구성원의 결과는 마지막 assistant 응답이고, 질문과 진행 보고는 `team_send`(`kind: question | progress`)로 합니다. 구성원끼리와 팀장 사이의 우편은 pi-team의 `team_send`, `team_inbox`, `team_wait`, `team_peers`입니다. 발신자의 팀과 run은 구성원 프로세스의 환경 변수(`PI_TEAM_ID`, `PI_TEAM_RUN_DIR` 등)로, 역할은 구성원 세션의 가상 모델 ID(`team/<preset>.<role>`)로 정해집니다. 구성원 확장은 세션 모델이 이 가상 모델이 아니면 시작하지 않습니다. 읽기 전용 역할도 보고서 폴더(`~/.cache/pi-team/reports/`)에는 파일을 쓸 수 있습니다.
- 구성원 쪽 런타임은 팀 우편 도착, 제어 파일의 steer·follow-up, 제한 시간 전 checkpoint 때 pi 턴을 시작하고, `agent_settled`에서 `result.md`와 최종 상태를 씁니다.
- pi-mailbox는 `PI_SUBAGENT_CHILD`가 있으면 아예 동작하지 않습니다. 지금도 pi 구성원은 pi-mailbox를 쓰지 않고 pi-team 우편을 씁니다.
- pi-autolearn은 `session_start`에서 `ctx.cwd`로 프로젝트 루트를 정하고, UI가 없으면 대화형 설정을 건너뜁니다. 교훈 도구는 교훈 기능이 켜진 프로젝트에서만 활성화됩니다.
- 사용자 확장 가운데 도구에 `annotations`를 붙인 곳은 아직 없습니다(실측: 도구 30개 모두 없음). `reachesTools`는 내장 `codemode`와 `tool_search`에만 있습니다. `exposure`가 `direct`여도 프로젝트 설정에 따라 비활성일 수 있습니다(예: 교훈 기능이 꺼진 프로젝트의 `lesson_*`).

### 3.4 agy 프로세스 수명과 공유 (프롬프트 없이 실측)

- `agy acp` 프로세스 하나에서 작업 폴더가 다른 세션 4개를 연달아 열었습니다. 프로세스는 하나로 유지됐고, 메모리는 `initialize` 직후 약 190 MiB, 세션 1개 약 250 MiB, 그 뒤 유휴 세션 하나에 4~7 MiB씩 늘었습니다. 여러 세션이 동시에 턴을 실행할 때의 결과는 다음 항목에 있습니다.
- 공식 문서는 클라이언트가 넘기는 HTTP MCP 서버에는 `--process-per-session`이 필요하다고 설명합니다. 그래서 `agy`를 공유하는 이 설계는 stdio MCP만 씁니다.

- `agy acp`는 stdin이 닫히면 유휴 상태에서는 곧바로, 턴이 진행 중일 때도 약 1.7초 뒤 종료 코드 0으로 끝났습니다(P0 실측).
- `session/close`가 `{}`로 응답한 뒤에도 그 세션의 MCP 서버 프로세스는 살아 있었고, `agy acp`가 끝날 때에야 EOF를 받았습니다. 같은 프로세스에서 `resume`하면 새 MCP 서버가 뜨고 이전 것도 그대로 남습니다(P0 실측). 그래서 MCP 중계는 스스로 끝날 수 있어야 합니다(4.3절).
- 한 `agy acp` 프로세스에서 두 세션이 동시에 턴을 실행해도 둘 다 정상으로 끝났습니다(도구 실행 약 4초 겹침). 턴 실행 중 `agy acp`의 최대 RSS는 약 296 MiB였습니다(P0 실측, MCP 자식 제외).
- `agy usage` 실행이 백그라운드 업데이트를 띄워 실행 파일이 새 버전으로 바뀐 일이 있었습니다. 다른 명령(`agy acp` 등)도 업데이트를 띄우는지는 미확인입니다.
- `agy acp`에는 `--include-default-customizations`(기본 true), `--sandbox`, `--gemini-dir`, `--app-data-dir`, `--disable-telemetry` 플래그가 있습니다. `--gemini-dir`로 설정 폴더를 바꾸면 로그인 정보도 따로 없어지므로, 자격 증명을 복사하지 않는 이 설계에서는 쓰지 않습니다. 나머지 플래그의 정확한 효과는 미확인입니다.

## 4. 설계 결정

### 4.1 도구가 실행되는 프로세스와 agy 프로세스

**선택지**

| | A. 팀장 프로세스에서 실행 | B. 팀장이 ACP를 맡고, 구성원마다 도구 호스트 | C. 구성원마다 헤드리스 호스트 하나(ACP + 도구) | **C'. 구성원마다 도구 호스트, `agy acp`는 공유** |
|---|---|---|---|---|
| 구조 | 팀장 pi가 `agy acp`를 띄우고, MCP 요청을 팀장 프로세스에서 `ctx.executeTool`로 실행 | 팀장 pi가 `agy acp`를 띄우고, `agy`가 MCP 서버로 모델 없는 pi 프로세스를 띄움 | 구성원마다 모델 없는 pi 호스트가 자기 `agy acp`를 띄우고 도구도 실행 | 구성원마다 모델 없는 pi 호스트가 도구를 실행하고, ACP 세션은 호스트 전체가 공유하는 브로커의 `agy acp` 하나에 염 |
| 도구 실행 수단 | 저장한 ctx를 쓰는 비지원 경로뿐 | `runToolCall` | `runToolCall` | `runToolCall` |
| cwd·세션·발신자 | 팀장 기준(틀림) | 구성원 기준 | 구성원 기준 | 구성원 기준 |
| 팀장 `/reload`·종료 | `agy`가 함께 끊김 | `agy`가 함께 끊김 | 영향 없음 | 영향 없음 |
| 구성원 하나의 메모리 | - | 약 670 MiB | 약 670 MiB | 약 425 MiB(+ 공유분 약 300 MiB 한 번, 브로커 몫은 추정) |
| 장애 범위 | 팀장 | 팀장 | 구성원 하나 | `agy`나 브로커가 죽으면 그 위의 모든 세션. 세션 ID로 재개 |

**결정(2026-12-09 사용자 확정): C'.**

**근거**

1. A는 실측상 지원 경로가 없습니다. 이벤트 처리기와 MCP 요청 처리기에서는 `executeTool`을 쓸 수 없고, 저장한 ctx는 기록 누락, 호출 ID 중복, `/reload` 뒤 예외 문제가 있습니다. 실행 주체가 팀장이라 발신자와 프로젝트 판정도 틀립니다.
2. 도구는 구성원 cwd와 환경에서 실행해야 하므로 구성원마다 pi 호스트가 필요합니다. 호스트는 지금의 pi 구성원 프로세스 자리를 대신하고, pi-team의 「run에 필요한 것은 run 폴더에 있다」는 원칙도 그대로 지킵니다.
3. `agy acp`는 프로세스 하나가 작업 폴더가 다른 여러 세션을 처리합니다(3.4절 실측: 세션 4개에 프로세스 1개, 유휴 세션 하나에 수 MiB). 그래서 `agy`를 공유하면 구성원마다 약 250 MiB를 아낍니다. 장애가 여러 세션에 번지는 단점은 세션 ID를 바로 기록하고 `session/resume`으로 다시 잇는 방식으로 줄입니다(4.10절).

**C'의 구조**

```
팀장 pi (pi-team lead)            구성원 호스트 (구성원마다, 모델 없는 pi, 구성원 cwd·환경)
  member_run(role: agy)             ├─ pi-team 구성원 확장(agy 모드): run 폴더 ⇄ pi.events
   └─ 런처 ──spawn──────────────▶  ├─ pi-acp-bridge
  control/ 파일 ───────────────▶   │    ├─ run 관리(상태 기계, 승인 정책, 이벤트 로그)
  status·live·result.md ◀──────    │    ├─ 도구 게이트웨이(runToolCall) ◀─ 유닉스 소켓 ─┐
                                    │    └─ 브로커 클라이언트 ── 유닉스 소켓 ──┐          │
                                    └─ 역할 확장들(pi-autolearn 등)            │          │
                                                                               ▼          │
                                  공유 브로커 (호스트 전체에 하나, 자동 실행)             │
                                    └─ ACP 클라이언트 ──stdio──▶ agy acp (세션 여러 개)   │
                                                                   └─ 세션마다 MCP 중계 ──┘
```

- **구성원 호스트:** pi SDK(`createAgentSession`)로 만든 세션입니다. 역할이 지정한 확장만 불러오고, cwd와 환경 변수는 pi 구성원과 같게 받습니다(`PI_SUBAGENT_CHILD=1`, `PI_TEAM_*`). run 상태 기계, 승인 정책 판단, 도구 게이트웨이, 이벤트 로그와 pi 형식 대화 기록을 맡습니다.
- **공유 브로커:** `agy acp`의 stdio를 가진 유일한 ACP 클라이언트입니다. 세션 ID로 메시지를 나눠 그 세션을 연 구성원 호스트에 전달하고, 승인 요청도 해당 호스트에 넘겨 받은 답을 `agy`에 돌려줍니다. 정책 판단은 하지 않고, 할당량 조회와 실행 중 세션 집계만 맡습니다. 자동 실행과 수명은 4.10절에 있습니다.
- **MCP 중계:** `agy`가 세션마다 띄웁니다. 그 세션을 연 구성원 호스트의 게이트웨이 소켓에 붙습니다.
- 호스트는 어떤 경우에도 pi 턴을 시작하거나 외부 모델을 부르지 않아야 합니다. 세 겹으로 막습니다.
  1. 호스트 세션의 모델은 네트워크를 쓰지 않고 항상 오류를 돌려주는 로컬 모델입니다. pi-team의 가상 모델(`team/<preset>.<role>`)은 역할의 실제 모델로 요청을 보내므로 호스트에서 쓰지 않습니다.
  2. 호스트 안의 확장(특히 pi-team 구성원 확장)은 턴을 시작하는 대신 브리지 이벤트를 보냅니다(4.7절 pi-team 변경 ③).
  3. 구현 단계의 합격 시험으로, 네트워크를 막은 호스트에서 우편·제어·checkpoint를 모두 일으켜도 provider 호출이 0회이고 `status.json`·`result.md`가 턴 때문에 바뀌지 않는지 확인합니다.
- pi-team이 구성원을 끝낼 때 프로세스 그룹 전체에 신호를 보내므로, 구성원 호스트는 끝나지만 공유 브로커와 `agy`는 영향을 받지 않습니다. 브로커는 호스트와의 연결이 끊긴 것을 보고 그 호스트의 세션에 `session/cancel`과 `session/close`를 보냅니다. 그 세션의 MCP 중계는 게이트웨이 소켓이 사라지면 끝납니다.
- 호스트 세션의 SessionManager는 `agy`의 대화를 pi 세션 형식으로 기록하는 데 씁니다(4.6절). 대화 기록은 `agy`가 보낸 메시지와 도구 호출을 옮겨 적은 것이고, pi가 모델로 보내는 컨텍스트가 아닙니다.

### 4.2 `ctx.executeTool`을 어디서 부를 수 있는가

**결론:** 문서와 같이 도구 `execute()`의 ctx에서만 부를 수 있습니다(3.2절 실측). 그래서 게이트웨이는 `executeTool`을 쓰지 않고, 호스트 프로세스 안에서 `runToolCall`로 도구를 실행합니다.

**게이트웨이 실행 경로**

1. 노출할 도구를 `pi.getAllTools()`과 `pi.getActiveTools()`에서 찾습니다. 등록되어 있고 활성인 도구만 노출합니다. 비활성 도구를 강제로 켜지 않습니다. 확장이 일부러 끈 경우(예: 교훈 기능이 꺼진 프로젝트의 `lesson_*`)가 있기 때문입니다. 빠진 도구는 run 시작 때 이유와 함께 알립니다. 비활성 도구를 `runToolCall`로 실행할 수 있는지는 미확인입니다.
2. MCP `tools/call`이 오면 합성 assistant 메시지(toolCall 하나)를 만들어 `runToolCall`에 넘깁니다. 이 메시지는 세션에 저장하지 않습니다.
3. `agent.beforeToolCall`/`afterToolCall`을 넘겨 인자 검증, `tool_call` 차단, `tool_result` 수정을 pi와 같게 적용합니다.
4. 결과의 텍스트와 이미지 content를 MCP `content`로 옮기고, `isError`를 그대로 전합니다.

**한계와 대응**

- 다른 도구를 부르는 도구(`reachesTools`가 있는 `codemode`, `tool_search` 등)는 실패하므로 노출하지 않습니다.
- `runToolCall`과 `agent.beforeToolCall`은 공개 API에 속하지만, 세션 밖에서 도구를 실행하는 방식으로 문서화되지는 않았습니다. `runToolCall`과 권한 훅을 확인하고, 이 훅이 없으면 도구를 실행하지 않습니다. pi에 공식 API(예: 세션의 도구 실행 메서드)를 요청하는 것도 후속 과제로 둡니다.
- pi 1.9는 codemode에 `api()` 검색을 추가하고 도구 설명을 시스템 프롬프트 섹션으로 옮겼습니다. 게이트웨이는 프롬프트나 도구 설명으로 권한을 판단하지 않고 `reachesTools`가 있는 도구를 제외하므로, 활성화된 codemode도 노출하지 않습니다. pi 1.9에서 `getAllTools()`에 `outputSchema`가 추가됐지만 게이트웨이는 기존과 같이 `parameters`를 MCP 입력 스키마로 내보내고 텍스트와 이미지 결과를 반환합니다. pi 1.8.0과 1.9.0에서 가짜 에이전트로 이 동작과 인자 검증·권한 훅을 확인했습니다.

### 4.3 MCP 전송 방식과 인증

**선택지**

| | stdio 중계 + 유닉스 소켓 | loopback HTTP |
|---|---|---|
| agy 지원 | stdio는 실측으로 확인 | `mcpCapabilities.http`만 선언, 실호출 미확인 |
| 접속 제한 | 소켓을 run별 `0700` 폴더(`~/.cache/pi-acp-bridge/s/<난수>/`)에 둠. 같은 사용자만 접속 가능 | 같은 호스트의 모든 프로세스가 포트에 접속할 수 있어 토큰이 필수 |
| 추가 프로세스 | `agy`가 세션마다 띄우는 작은 중계 프로세스 1개 | 없음 |
| `agy` 공유 | 가능 | 문서상 `--process-per-session`이 필요해 공유와 맞지 않음 |
| Windows | 이름 있는 파이프로 바꿔야 함(지금 범위 밖) | 그대로 동작 |

**결정(제안): stdio 중계 + 유닉스 소켓.** C'(공유 `agy`)에서는 HTTP가 맞지 않으므로 사실상 정해진 선택입니다.

- 중계는 공유 `agy`가 띄우지만, 연결하는 곳은 그 세션을 연 구성원 호스트의 게이트웨이 소켓입니다. 브로커는 MCP 내용을 보지 않습니다.
- `socat`이 있는 호스트에서는 중계를 수 MiB짜리 `socat`으로 대신할 수 있습니다. 이때는 토큰을 보낼 수 없으므로, 소켓 경로에 난수를 넣고 `0700` 폴더 권한만으로 막습니다. 호스트는 run마다 중계 방식을 정하고, `socat` 방식인 run의 게이트웨이 소켓에서는 토큰을 요구하지 않습니다. 어느 쪽을 기본으로 할지는 구현 단계에서 정합니다.

- MCP 서버 이름은 run마다 겹치지 않게 정합니다(예: `pi_bridge_<난수 6자리>`). 작업 폴더나 플러그인의 MCP 설정이 같은 이름을 쓰면 승인 정책이 다른 서버를 브리지 서버로 오인할 수 있기 때문입니다. 같은 프로세스에서 이름이 겹치면 `agy`가 뒤의 이름을 바꿔 부르므로(3.1절), 승인 판단은 이름이 정확히 일치할 때만 브리지 서버로 봅니다.
- `session/new`의 `mcpServers`에 `{ name: <서버 이름>, command: <node>, args: [<중계 스크립트>], env: [{ name: "PI_ACP_BRIDGE_SOCKET", value: <소켓 경로> }, { name: "PI_ACP_BRIDGE_TOKEN", value: <토큰> }] }`을 넣습니다.
- `agy`는 `session/close` 뒤에도 MCP 서버를 끝내지 않으므로(3.4절), 중계는 게이트웨이 소켓 연결이 끊기면 스스로 끝납니다. 호스트는 run이 끝나거나 같은 세션을 `resume`해 새 중계가 붙으면 이전 중계와의 연결을 닫습니다. `socat`도 한쪽이 닫히면 끝나므로 같은 규칙이 적용됩니다.
- Node 중계는 stdin/stdout의 MCP JSON-RPC를 소켓으로 그대로 옮기고, 첫 메시지로 토큰을 보냅니다. Node 중계 방식인 run에서 호스트는 토큰이 맞지 않으면 연결을 끊습니다.
- 토큰은 `session/new` 요청에 들어 있어 브로커를 지나갑니다. 브로커는 로그에 `mcpServers`의 환경 변수 값을 남기지 않습니다(6절).
- 게이트웨이 소켓은 run 폴더가 아니라 짧은 경로 `~/.cache/pi-acp-bridge/s/<난수>/gw.sock`(폴더 `0700`)에 만들고, run 폴더(`logDir`)에는 경로만 기록합니다. pi-team run 폴더는 경로가 길어 유닉스 소켓 경로 필드(Linux 108바이트, macOS 104바이트)에 들어가지 않을 수 있기 때문입니다. 마지막 1바이트는 종료 문자에 쓰이므로, 브리지는 실제 경로가 UTF-8 기준으로 각각 107바이트 또는 103바이트를 초과하면 `run.start`를 `reply.error`로 거절합니다. 브로커 역시 같은 한도를 적용해 소켓에 연결하거나 프로세스를 띄우기 전에 경로를 확인합니다. 호스트가 끝나면 폴더를 지웁니다.
- 토큰은 호스트 프로세스마다 새로 만들고 파일에 쓰지 않습니다. 소켓 권한이 1차 방어이고, 토큰은 소켓 경로가 재사용되거나 권한 설정이 잘못된 경우를 막는 2차 방어입니다.
- 토큰은 `agy`의 세션 기록에 `mcpServers`의 일부로 남을 수 있습니다. 호스트가 끝나면 그 토큰은 쓸모가 없으므로 위험은 작지만, 재개 때 `mcpServers` 값이 달라도 되는지(3.1절 미확인)는 사전 실측에서 확인합니다.

### 4.4 승인 정책

**원칙**

- `agy`는 `default` 모드로 실행해 모든 도구 사용에 승인 요청을 보내게 하고, 브리지가 정책에 따라 자동으로 답합니다. `auto`나 `--dangerously-skip-permissions`는 쓰지 않습니다.
- 답은 항상 「이번만」 옵션(`allow_once`, `reject_once`)으로 합니다. `allow_always`는 `agy` 쪽에 규칙이 남을 수 있으므로 쓰지 않습니다(남는지는 미확인).
- 맞는 옵션이 없거나 정책이 판단할 수 없는 요청은 거부합니다. 거부와 그 이유는 이벤트 로그와 상태에 남깁니다.
- 모든 판단은 호출자가 넘긴 정책(5.3절의 `policy`)으로 합니다. 브리지 기본값은 「알 수 없으면 거부」입니다.

**다른 MCP 서버의 도구**

사용자나 작업 폴더의 `agy` 설정에 있는 MCP 서버의 도구는 기본으로 거부합니다. 호출자가 `policy.allowOtherMcp`로 서버·도구 이름을 지정하면 허용합니다.

**게이트웨이 도구(`rawInput.ServerName`이 이 run의 브리지 MCP 서버인 요청)**

1. 호출자가 노출하기로 한 도구가 아니면 거부합니다.
2. 나머지는 허용합니다. 노출 목록 자체가 역할 정책을 반영하기 때문입니다. 첫 버전에는 읽기 전용 정책이 없으므로(아래) 도구의 `annotations`로 판단하지 않고, 있으면 이벤트 로그에 함께 남기기만 합니다.
3. 같은 검사를 MCP `tools/call`을 받을 때 한 번 더 합니다. 승인 요청 없이 호출이 오는 경우(사용자의 `agy` 설정에 허용 규칙이 있는 경우 등)에도 정책이 적용되게 하려는 것입니다.

**`agy` 자체 도구(파일 편집, 터미널 등)**

승인 요청이 오는 도구는 ACP의 `toolCall.kind`로 판단합니다.

| 허용 | 거부 |
|---|---|
| `read`, `search`, `think`, `fetch`, `edit`, `move`, `delete`, `execute` | `switch_mode`, `other` |

- **작업 폴더 안 편집은 승인으로 막을 수 없습니다.** `default`와 `plan` 모드, `--settings`로 넘긴 거부 규칙 모두에서 승인 요청 없이 적용됐습니다(3.1절 P0 실측). 터미널(`execute`)과 작업 폴더 밖 쓰기(`edit`)는 승인 요청이 와서 거부할 수 있습니다.
- **읽기 전용 정책은 첫 버전에서 지원하지 않습니다(2026-12-09 사용자 결정, Q8).** `agy` run은 언제나 작업 폴더를 고칠 수 있는 run입니다. 검토·조사처럼 읽기 전용이 필요한 일은 기존 pi 역할이 맡습니다. 호출자가 `policy.readOnly: true`를 넘기면 run을 시작하지 않고 `reply.error`로 거절합니다. pi-team은 `agy` 역할을 쓰기 가능 역할로만 정의합니다.
- 나중에 읽기 전용을 지원한다면, 작업 폴더 밖 쓰기에는 승인 요청이 오는 점을 이용해 작업 폴더의 임시 복사본에서 실행하거나 OS 격리(읽기 전용 마운트) 안에서 `agy`를 띄우는 방식을 검토합니다.
- `--include-default-customizations=false`와 `--sandbox`는 `initialize`와 `session/new`는 그대로 되고, 보이는 명령 목록도 같았습니다(P0). 실제로 무엇을 제한하는지는 미확인이므로 첫 버전에서는 쓰지 않습니다. 공식 문서상 `--sandbox`는 터미널 제한이고 파일 편집 격리가 아닙니다.
- 작업 폴더의 `.agents/settings.json`에 둔 허용 규칙은 ACP 승인 요청을 없애지 못했습니다(P0). 사용자 전역 설정의 허용 규칙이 ACP에서 승인 요청을 건너뛰게 하는지는 미확인이므로, 게이트웨이 도구는 MCP `tools/call`을 받을 때 정책을 한 번 더 검사합니다(위 3번).

**질문(elicitation)**

`initialize`에 `clientCapabilities.elicitation: {"form": {}}`를 선언하면 `agy`가 질문을 `elicitation/create`(form 모드)로 보냅니다(P0 실측). 헤드리스 run에는 바로 답할 사람이 없으므로, 첫 버전은 질문 내용을 이벤트(`run:update`의 `question`)와 이벤트 로그에 남기고 `{"action":"decline"}`으로 답합니다. `decline`을 받은 `agy`는 질문을 건너뛰고 턴을 마칩니다. 호출자가 팀장에게 묻고 답을 받아 오는 기능은 후속 과제입니다. 구성원이 팀장에게 물을 일은 `team_send`(`kind: question`)로 하도록 시스템 프롬프트에 안내합니다.

### 4.5 steer, 중단, 재개

**상태**

```
starting ──session/new 성공──▶ idle ──prompt──▶ running ──request_permission·질문──▶ awaiting_answer
   │                            ▲                │  ▲                                   │
   │                            │                │  └──────────── 답 보냄 ──────────────┘
   │                            └── 보낸 prompt 모두 응답(end_turn, cancelled, …) ◀───┘
   └── 어느 상태에서든 agy·브로커 종료 ──▶ reconnecting ──resume 성공──▶ idle(중단 알림 follow-up을 보냄)
                                              └── 두 번 연속 실패 ──▶ ended(failed)
```

**규칙**

1. **세션 ID 기록:** `session/new`(또는 `resume`·`load`)가 성공하면 바로 `agy` 세션 ID를 기록합니다. 정상 종료한 run도 나중에 이어서 맡길 수 있어야 하기 때문입니다.
2. **steer**(실행 중 지시): `starting`이면 대기열에 넣고, 첫 prompt를 보낸 뒤 처리합니다. `running`이면 같은 세션에 `session/prompt`를 보냅니다. `awaiting_answer`이면 대기열에 넣고, 승인·질문에 답한 직후 순서대로 보냅니다. 승인은 정책으로 바로 답하므로 대기는 보통 짧습니다.
3. `-32603`(승인·질문 대기)으로 거부되면 대기열 맨 앞에 다시 넣고, 다음 답 뒤에 보냅니다. 같은 steer는 세 번까지만 다시 보내고, 그래도 거부되면 follow-up으로 돌립니다. 다시 보낼 steer가 남아 있는데 턴이 끝나면, 그 steer도 follow-up으로 돌립니다.
4. **턴 종료 판정:** steer를 보내면 첫 prompt가 곧바로 `end_turn`으로 응답하고, 턴은 steer prompt 아래에서 이어집니다(3.1절 P0 실측). 그래서 턴의 끝은 **보낸 prompt가 모두 응답했을 때**로 판정합니다. usage는 prompt 응답마다 기록하고 모두 더합니다(실측에서 두 응답의 usage는 서로 달랐고, 뒤 응답은 앞 응답 뒤의 사용량으로 보였습니다). 여러 steer가 겹칠 때도 같은 규칙인지는 미확인이므로, 구현 시험에서 가짜 에이전트로 순서를 바꿔 가며 확인합니다.
5. 승인 대기가 아닐 때 실행 중 `session/prompt`가 steer로 동작하는 것은 P0에서 확인했습니다. 이후 `agy` 버전에서 steer가 거부되면 steer를 모두 follow-up으로 처리합니다.
6. **follow-up**(턴이 끝난 뒤 지시): 대기열에 두었다가 턴이 끝난 뒤 새 prompt로 보냅니다. 여러 개면 한 prompt로 합치지 않고 차례로 보냅니다.
7. **interrupt**: 답하지 않은 승인 요청이 있으면 먼저 `{"outcome":{"outcome":"cancelled"}}`로 답하고, `session/cancel` 알림을 보냅니다. prompt 응답이 `cancelled`로 오면 run을 `paused`로 끝냅니다. 남은 steer와 follow-up은 버리고 그 사실을 기록합니다.
8. **stop**: interrupt와 같게 취소한 뒤 `session/close`를 보내고 호스트가 끝납니다. 공유 `agy` 프로세스는 끝내지 않습니다. `session/close`는 그 세션의 MCP 중계를 끝내지 않으므로(3.4절), 호스트가 게이트웨이 소켓을 닫아 중계를 끝냅니다.
9. **agy·브로커 비정상 종료:** 세션 ID를 기록해 두었으므로, 호스트는 브로커에 다시 연결하고(필요하면 브로커를 자동으로 다시 띄움) `session/resume`으로 세션을 잇습니다. 끊긴 턴은 끝난 것으로 보고, 사실을 알리는 follow-up(「이전 턴이 중단됐으니 이어서 진행하라」)을 한 번 보냅니다. 두 번 연속 실패하면 run을 `failed`로 끝내고, 마지막까지 받은 메시지와 세션 ID를 남깁니다.
10. **resume**(pi-team `member_resume`): 새 호스트가 브로커를 통해 기록해 둔 세션 ID로 `session/resume`을 보낸 뒤 새 prompt를 보냅니다. `resume`이 실패하면 `session/load`로 다시 시도합니다. 둘 다 실패하면 새 세션에서 이전 결과(`result.md`)를 붙여 다시 시작하고, 그 사실을 결과에 적습니다.

### 4.6 pi-team 연동 계약

**역할 분담**

| 누가 | 하는 일 |
|---|---|
| pi-team 팀장 쪽 | 브리지가 있는지 확인(5.2절 `hello`)하고, 없으면 `agy` 역할을 끕니다. `member_run(role: agy)`이면 run 폴더를 만들고 pi 구성원 대신 브리지 호스트를 띄웁니다. 제어·전달·대기·뷰어는 지금 코드를 그대로 씁니다. |
| pi-team 구성원 쪽(호스트 안) | 역할을 가상 모델 ID가 아니라 `spec.json`(또는 런처가 넘긴 환경 변수)에서 읽습니다. run 폴더의 `brief.md`, `spec.json`, 역할 정의를 읽어 `run.start` 이벤트를 보냅니다. 브리지 이벤트를 받아 `status.json`, `live.json`, `result.md`를 씁니다. `control/` 파일, 도착한 팀 우편, 제한 시간 전 checkpoint를 pi 턴 대신 `run.control` 이벤트(steer·follow-up·interrupt·stop)로 바꿉니다. |
| pi-acp-bridge(호스트 안) | run 상태 기계, 승인 정책, 도구 게이트웨이, 이벤트 로그, 대화의 pi 세션 형식 기록을 맡습니다. 브로커가 없으면 자동으로 띄웁니다. pi-team의 파일 형식은 모릅니다. |
| pi-acp-bridge 공유 브로커 | `agy acp` 하나를 가지고 세션별 메시지를 호스트에 나눠 줍니다. 할당량 조회와 실행 중 세션 집계를 맡습니다(4.10절). |

**run 폴더 파일**

| 파일 | 쓰는 쪽 | agy 구성원에서의 내용 |
|---|---|---|
| `spec.json`, `brief.md`, `system.md` | 팀장 쪽 런처 | 지금과 같음. `system.md`는 `session/new`의 `_meta.antigravity.systemPrompt.append`로 `agy`에 추가 시스템 프롬프트로 넘깁니다(P0에서 반영 확인). |
| `status.json` | 호스트 안 pi-team 구성원 확장. `starting`, `lost`, 강제 종료 뒤 상태는 지금처럼 팀장 쪽 | `state`는 지금 값을 그대로 씁니다. `usage`는 ACP usage를 옮기고 `cost`는 0입니다(구독이라 금액이 없음). `sessionFile`은 브리지가 기록한 pi 형식 세션 파일입니다. `attention`은 도구 호출이 오래 갱신되지 않을 때 기록합니다. |
| `live.json` | 같음 | `agent_message_chunk`와 진행 중인 도구 호출을 지금 형식으로 옮깁니다. |
| `result.md` | 같음 | 마지막 턴에서 `agy`가 보낸 메시지입니다. |
| `acp-events.jsonl` | 브리지 | ACP 송수신 기록(긴 내용은 줄임). 문제를 조사할 때 씁니다. 토큰과 환경 변수 값은 남기지 않습니다. |

**뷰어와 통계용 세션 파일**

뷰어는 구성원 세션 JSONL을 읽으므로, 브리지는 `agy`의 대화를 pi 세션 형식(user 메시지, assistant 메시지의 text·toolCall, toolResult, usage)으로 호스트의 SessionManager에 기록합니다. 그러면 pi-team 뷰어, 비용 집계, 회고 도구가 큰 변경 없이 `agy` 구성원을 읽습니다. assistant 메시지의 `provider`·`model`은 `acp-agy`와 `agy`가 알려 준 모델 이름으로 적어, pi 모델의 기록과 구분합니다. pi-team은 팀의 `sessions/` 폴더 안에 있는 세션 파일만 인정하므로, 파일 경로는 pi-team이 그 폴더 안에서 정해 `run.start`의 `sessionFile`로 넘깁니다. 브리지는 경로를 스스로 정하지 않습니다.

### 4.7 공개 도구 표시 규약과 다른 확장의 변경

**선택지**

1. **호출자 허용 목록:** 호출자(pi-team 역할 정의)가 노출할 도구 이름을 넘깁니다.
2. **확장의 자기 신고:** 각 확장이 「외부 에이전트에 내놓아도 된다」는 이벤트를 보냅니다.
3. **도구 메타데이터 표시:** pi 도구 정의에 표시 필드를 둡니다.

**결정(제안): 1.** 2는 각 확장이 브리지 전용 이벤트를 알아야 하므로 「코드 의존 없이 규약만 맞춘다」는 원칙과 어긋나고, 노출 여부는 도구 주인이 아니라 그 도구를 쓰는 역할이 정할 일입니다. 3은 pi의 도구 정의에 그런 필드가 없습니다.

**브리지가 자동으로 빼는 도구**

- pi 기본 도구(`read`, `bash`, `edit`, `write`, `grep`, `find`, `ls`): `agy`가 자기 도구를 쓰기 때문입니다. 겹쳐 내놓으면 같은 일을 두 경로로 하게 되고, `agy`의 승인 판단도 우회합니다.
- `exposure`가 `model-only`나 `hidden`인 도구, `reachesTools`가 있는 도구(4.2절)
- 호스트에 등록되지 않은 도구. 이름만 있고 도구가 없으면 run 시작 때 경고합니다.

**확장이 맞출 규약**

1. 도구에 `annotations`를 붙이기를 권합니다(선택). 첫 버전은 노출 목록으로만 판단하고 `annotations`는 이벤트 로그에 남기기만 하지만, 나중에 읽기 전용 정책을 지원하면 이 값으로 판단합니다. 없으면 MCP 기본값(읽기 전용 아님, 파괴적일 수 있음, 외부 접근)으로 취급합니다.
2. `ctx.hasUI === false`와 `PI_SUBAGENT_CHILD=1`에서도 도구가 동작합니다. 사람에게 물어야 하는 경우에는 기다리지 말고 설명이 담긴 오류를 돌려줍니다.
3. 도구가 `ctx.model`에 기대지 않습니다(호스트에는 실제 모델이 없습니다).
4. 도구 안에서 `ctx.executeTool()`을 부르지 않습니다. 부른다면 그 도구는 노출 대상이 될 수 없습니다.
5. 결과는 text content로 돌려줍니다. 이미지는 MCP image content로 옮기지만, 그 밖의 형식은 텍스트로 바꿉니다.

**변경 요청 목록(설계 승인 뒤 각 저장소 관리자에게 요청)**

| 저장소 | 변경 |
|---|---|
| pi-team | ① preset 역할에 실행 백엔드 필드(예: `runtime: "acp:agy"`)와 `agy` 모델·추론 강도 표기를 더하고, 기본 preset에 쓰기 가능한 `agy` 역할을 추가합니다. 읽기 전용 `agy` 역할은 정의하지 못하게 합니다(Q8). ② `runtime/` 아래에 acp 백엔드를 두고 `runtime/index.ts` 경계를 지킵니다(런처 분기, 호스트 실행, 구성원 확장의 agy 모드). ③ 호스트 안의 구성원 확장은 가상 모델 검사(`teamMember`의 `session_start`) 대신 `spec.json`에서 역할을 읽고, pi 턴을 시작하는 세 경로(우편의 `triggerTurn`, 제어 파일의 steer·follow-up, checkpoint)를 `run.control`로 바꾸며, `agent_settled`에서 `result.md`·상태를 쓰는 대신 브리지의 `end` 이벤트로 씁니다. 역할을 모델 ID에서 읽는 도구 가드(`memberToolGuard`)도 같은 값을 쓰게 합니다. ④ `team_send`, `team_inbox`, `team_wait`, `team_peers`에 `annotations`를 붙입니다(선택). ⑤ 브리지가 없으면 `agy` 역할을 숨기고 이유를 보여 줍니다. ⑥ `member_status`·보드에 `agy` 구성원의 토큰과 할당량 정보를 보여 줍니다(4.8절). |
| pi-autolearn | ① (선택) `lesson_search`에 `readOnlyHint: true, openWorldHint: false`, `lesson_record`에 `readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false`를 붙입니다(`delete`·`replace`가 있으므로 파괴적으로 표시). ② `hasUI=false`이고 vault가 정해지지 않은 경우, 도구가 설명이 담긴 오류를 돌려주는지 확인합니다. 프로젝트 판정은 `ctx.cwd`를 쓰므로 호스트 cwd가 구성원 cwd이면 바뀔 것이 없습니다. |
| pi-mailbox | 구성원에게 필요하지 않습니다. pi-mailbox는 자식 세션에서 동작하지 않고, 구성원 우편은 pi-team이 맡습니다. 메인 세션의 일관성을 위해 `annotations`만 붙이기를 권합니다(선택). |
| pi-quota-panel, pi-term-overlay, pi-power-mode | 변경 없음. UI 기능이라 노출하지 않습니다. |

### 4.8 할당량

**보이기**

1. run마다 ACP usage(입력·출력·캐시·추론 토큰)를 턴 단위로 합산해 `status.json`의 `usage`와 이벤트 로그에 남깁니다.
2. 공유 브로커가 `agy usage --json`으로 주간 잔여 비율과 재설정 시각을 조회해 기억하고, 호스트들이 이 값을 받아 run 시작·종료 시점의 값으로 기록합니다. 그 차이를 run 결과의 한 줄 요약에 붙이되, 계정 전체 수치이므로 동시에 다른 `agy` 사용이 있으면 차이가 부풀 수 있다고 함께 적습니다. 이 명령은 프롬프트를 보내지 않습니다.
   - **조회 간격(2026-12-09 사용자 결정: pi-quota-panel을 따름):** pi-quota-panel은 사용량을 3분마다 조회하고, 여러 pi 프로세스가 공유 DB에 저장한 최근 결과가 「3분 − 15초」보다 새로우면 API를 다시 부르지 않으며, 조회는 임대를 잡은 한 프로세스만 합니다. 브리지도 같은 규칙을 씁니다. 브로커가 유일한 조회 주체이므로 임대는 필요 없고, 실행 중인 세션이 있는 동안에만 3분마다 조회합니다. run 시작·종료 때는 기억한 값이 2분 45초보다 새로우면 그 값을 쓰고, 오래됐으면 한 번 조회합니다.
   - 주의: 이 명령이 백그라운드 업데이트를 띄운 일이 있습니다(3.4절). 브로커는 `initialize`의 `agentInfo.version`과 `agy --version`을 기록하고, 실행 파일 버전이 바뀐 것을 보면 다음 유휴 시점에 `agy acp`를 새로 띄웁니다.
3. pi-team의 `member_status`와 보드에 `agy` 구성원의 토큰 합계와 최근 잔여 비율을 보여 줍니다.

**제한과 추론 강도(2026-12-09 사용자 결정)**

- 동시 실행 상한, 주간 잔여 비율에 따른 run 거부, run별 토큰 상한은 **두지 않습니다.** 사용량은 보이기만 합니다.
- 메모리는 동시에 실행 중인 `agy` 구성원 수에 비례합니다(4.9절). 필요하면 pi-team 역할 정의의 기존 `max`로 사용자가 직접 제한할 수 있습니다.
- **추론 강도는 사용자가 지정합니다.** pi-team 역할 정의(preset)와 run 요청(`run.start`의 `effort`)에서 `low`, `medium`, `high`, `xhigh` 가운데 고를 수 있고, run 요청 값이 역할 값보다 우선합니다. 둘 다 없으면 브리지는 강도를 바꾸지 않고 `agy`의 기본값을 그대로 씁니다. 모델도 같은 방식으로 지정합니다.

### 4.9 메모리와 성능

**자원(실측, 프롬프트 없이)**

| 프로세스 | 개수 | 메모리(RSS) | 시작 시간 | 비고 |
|---|---|---:|---:|---|
| 공유 브로커(Node) | 호스트에 1개 | 약 50 MiB(추정) | 1초 미만(추정) | 확장을 불러오지 않는 작은 프로세스입니다. 구현 뒤 측정합니다. |
| `agy acp` | 호스트에 1개 | 약 190 MiB + 첫 세션 약 60 MiB + 유휴 세션당 4~7 MiB. 두 세션이 동시에 턴을 실행할 때 최대 약 296 MiB(P0) | `initialize` 0.1초, `session/new` 2~4.5초 | MCP 자식 프로세스 제외 |
| 구성원 호스트(역할 수준 확장) | 구성원마다 | 약 370 MiB | 약 2.5초 | 부록 A. 확장 컴파일 캐시가 없는 조건입니다. |
| MCP 중계 | 구성원마다 | 약 50 MiB(Node) 또는 수 MiB(`socat`) | 수십 ms | |

| 동시 agy 구성원 | C(구성원마다 `agy`) | C'(공유 `agy`) |
|---:|---:|---:|
| 1명 | 약 670 MiB | 약 725 MiB |
| 3명 | 약 2,010 MiB | 약 1,575 MiB |
| 6명 | 약 4,020 MiB | 약 2,850 MiB |

- C'의 계산: 공유분 약 300 MiB(브로커 약 50 MiB(추정) + `agy` 기본 약 190 MiB + 첫 세션 약 60 MiB) + 구성원당 약 420 MiB(호스트 + Node 중계 + 세션). `socat` 중계면 구성원당 약 50 MiB가 더 줄어듭니다.
- 비교 기준: 같은 호스트에서 오래 돌고 있는 pi 프로세스의 RSS는 약 140~340 MiB였습니다. 구성원 호스트는 pi 구성원 프로세스 자리를 대신하므로, 「pi 구성원 대신 agy 구성원」으로 보면 늘어나는 것은 중계와 세션 몫, 그리고 호스트 전체에 한 번 드는 공유분입니다.
- 팀 수와는 관계가 없습니다. 브로커와 `agy`는 호스트 전체에 하나이고, 구성원 호스트는 run이 도는 동안만 있습니다. 메모리는 동시에 실행 중인 `agy` 구성원 수에 비례합니다.
- pi-team의 `status.json` `maxRssKB`는 역할과 관계없이 거의 같은 값(약 600~780 MiB)으로 기록되어 있어, 부모 프로세스의 최대치가 섞였을 가능성이 있습니다. 비교 기준으로 쓰지 않았습니다(미확인).

**성능에 주는 영향**

1. **팀장 세션:** 영향이 거의 없습니다. 팀장 쪽은 지금처럼 run 폴더 파일만 감시하고, ACP 통신과 도구 실행은 브로커와 호스트에서 일어납니다.
2. **시작 지연:** 브로커와 `agy`가 이미 떠 있으면 호스트 준비(약 2.5초)와 `session/new`(2~4.5초)만 남습니다. 브로커를 새로 띄우는 첫 run은 1초 미만이 더 듭니다. `agy` 한 턴이 보통 수십 초 이상 걸리므로 작업 전체 시간에서 차지하는 몫은 작습니다.
3. **도구 호출 지연:** 중계와 유닉스 소켓을 한 번 거치고, 도구는 호스트 안에서 바로 실행합니다. 추가 지연은 1 ms 수준으로 예상합니다(구현 뒤 측정). ACP 메시지는 브로커를 한 번 더 거치지만 같은 호스트 안의 소켓이라 무시할 만합니다.
4. **CPU:** 브로커·호스트·중계는 대부분 유휴 상태입니다. `live.json`은 pi 구성원과 같은 간격(150 ms 이하로 한 번)으로만 씁니다. `agy`의 CPU 사용은 미확인입니다.
5. **동시 실행:** 상한이 없으므로 동시에 많이 돌리면 메모리와 사용량이 그만큼 늘어납니다. 공유 `agy` 하나에서 두 세션이 동시에 턴을 실행해도 둘 다 정상으로 끝났습니다(P0). 더 많은 세션에서 느려지거나 실패하면 브로커가 `agy` 프로세스를 2개 이상 두고 세션을 나눠 담는 방식으로 바꿉니다(프로세스당 세션 수 상한).

**줄이는 방법**

- 호스트는 역할이 지정한 확장만 불러옵니다(사용자 확장 전체는 약 500 MiB, 3.5초).
- `socat`이 있으면 중계로 쓰고, 없으면 Node 중계를 씁니다.
- `--process-per-session`은 세션마다 작업 프로세스를 더 띄우므로 쓰지 않습니다.

**미확인(P0·P3에서 측정)**

- 긴 작업과 세 개 이상의 동시 턴에서 `agy` 최대 메모리와 속도, `session/load`로 긴 기록을 재생할 때의 메모리
- 확장 컴파일 캐시가 있는 실제 환경에서 호스트의 시작 시간과 메모리, 브로커의 실제 메모리, 몇 시간 실행한 뒤의 메모리

### 4.10 공유 브로커의 자동 실행과 수명

**위치와 상태 파일**

- 브로커 폴더는 `~/.cache/pi-acp-bridge/broker-v<프로토콜 버전>/`(권한 `0700`)입니다. `XDG_RUNTIME_DIR`처럼 세션마다 달라질 수 있는 값을 쓰지 않아, 같은 사용자의 프로세스는 모두 같은 브로커를 찾습니다. `HOME`이 다른 프로세스(시험용 격리 환경 등)는 다른 브로커를 쓰게 되며, 이 경우 할당량 조회와 세션 집계도 따로 합니다.
- 폴더에는 소켓(`broker.sock`), 브로커 식별 파일(`broker.lock`), 상태 파일(`broker.json`)이 있습니다. 잠금은 폴더 자체에 걸며, `broker.lock`에는 기동 중에도 다른 버전이 읽을 수 있도록 브로커의 식별 정보를 적습니다. 상태 파일에는 브로커와 `agy acp`의 PID·시작 식별자·프로세스 그룹, `agy` 버전, 열린 세션과 그 세션을 연 run, 실행 중인 세션 수를 적습니다. 시작 식별자는 부팅 UUID와 Linux `/proc`의 시작 틱 또는 macOS `libproc`의 마이크로초 단위 시작 시각을 조합합니다.

**자동 실행**

1. 구성원 호스트의 브리지는 run을 시작할 때 브로커 소켓에 연결합니다. 연결되면 `hello`로 프로토콜 버전을 맞춥니다.
2. 연결이 안 되면 호스트는 분리된 Node 브로커를 띄웁니다. 브로커는 Koffi를 통해 운영체제의 `flock(2)`을 호출해 브로커 폴더에 배타 잠금을 겁니다. 별도의 `flock` 명령이나 잠금 보조 프로세스는 쓰지 않습니다.
   - 다른 브로커가 잠금을 잡고 있으면 새 브로커는 상태나 소켓을 건드리지 않고 끝납니다. 잠금은 브로커가 종료할 때 풀리며, `SIGKILL`을 받아도 운영체제가 파일 디스크립터를 닫으면서 풀립니다.
   - 잠금을 잡으면 새 브로커는 `broker.lock`에 자기 식별 정보를 원자적으로 게시하고, 남은 소켓을 제거한 뒤 4번의 정리를 마치고 새 소켓을 엽니다. 공유 `owners.json`을 고칠 때도 별도의 `owners.lock` 파일에 같은 방식으로 잠금을 겁니다.
3. 호스트는 소켓이 생길 때까지 최대 10초 기다리며 연결을 다시 시도합니다. 그래도 안 되면 run은 이유와 함께 `failed`가 됩니다. 여러 호스트가 동시에 브로커를 띄워도 같은 폴더에서는 잠금을 잡은 브로커 하나만 동작합니다.
4. **남은 `agy` 정리:** 새 브로커는 이전 `broker.json`에 적힌 브로커의 프로세스 그룹을 확인합니다. 이전 브로커의 정보가 없으면 `agy acp`의 정보를 사용합니다. 부팅 UUID가 다르거나 기록된 PID와 시작 식별자가 일치하지 않아 그룹 번호가 재사용된 것으로 확인되면 신호를 보내지 않습니다. 그 외에는 그룹에 남은 각 프로세스의 PID와 시작 식별자를 확인한 뒤 개별적으로 먼저 `SIGTERM`을 보내고, 필요한 경우 `SIGKILL`을 보냅니다. 이전 `agy`가 남아 있으면 새 브로커에서 같은 세션을 재개할 때 두 프로세스가 같은 작업 폴더를 수정할 수 있으므로, 정리를 마친 뒤에만 새 요청을 받습니다.
5. 브로커는 새 세션(`setsid`)으로 분리해 띄웁니다. pi-team이 구성원을 끝낼 때 보내는 프로세스 그룹 신호가 브로커에 닿지 않게 하려는 것입니다(리뷰어가 `setsid`로 띄운 자식이 부모 그룹 신호를 받지 않음을 확인). 사용자 로그아웃 때 시스템이 사용자 세션 전체를 끝내면 브로커도 끝날 수 있지만, 다음 run이 다시 띄웁니다.
6. 브로커의 작업 폴더는 브로커 폴더이고, 환경 변수는 정리된 최소 집합(`PATH`, `HOME`, `LANG`, `XDG_*` 등)만 물려받습니다. 처음 브로커를 띄운 구성원의 작업 폴더나 `PI_TEAM_*`·`PI_SUBAGENT_CHILD`·`HERDR_*` 같은 값이 다른 팀 세션의 `agy`로 새지 않게 하려는 것입니다. 세션의 작업 폴더는 `session/new`의 `cwd`로 정합니다.
7. 브로커는 첫 요청이 올 때 `agy acp`를 자기 프로세스 그룹 안에 띄우고 `initialize`를 보냅니다. `agy`가 없거나 로그인이 안 되어 있으면 그 오류를 호스트에 돌려주고, run은 이유와 함께 `failed`가 됩니다.
8. 사용자가 브로커를 직접 띄우거나 끝낼 필요는 없습니다. 상태 확인과 강제 종료를 위한 명령 `/acp-bridge status`(브로커·`agy` 프로세스, 열린 세션과 소유 run, 최근 사용량)와 `/acp-bridge stop`(열린 세션에 취소를 보낸 뒤 브로커 종료)을 둡니다(2026-12-09 사용자 결정).

**수명**

- **유휴 종료:** 연결된 호스트도, 열린 세션도 없는 상태가 일정 시간 이어지면 끝납니다. 시간은 10분입니다(2026-12-09 사용자 결정). 순서는 ① 소켓을 지워 새 연결을 막고 ② 그사이 일반 호스트의 `hello`를 받으면 종료를 취소하고 소켓을 다시 만들며 ③ 받지 못하면 `agy acp`를 닫고 상태 파일을 정리한 뒤 ④ 잠금을 풀고 끝납니다. 할당량 갱신 전용 연결은 유휴 종료를 늦추지 않습니다. 이 사이에 연결하려던 호스트는 연결 실패로 보고 자동 실행 절차를 처음부터 다시 합니다(최대 3번).
- **`agy acp` 종료:** 브로커는 그 위의 세션을 연 호스트들에 알리고 `agy acp`를 다시 띄웁니다. 호스트는 기록해 둔 세션 ID로 `session/resume`합니다(4.5절 9번).
- **브로커 종료:** 브로커의 stdin이 닫히면 `agy acp`는 턴 중에도 약 1.7초 안에 끝납니다(P0 실측). 호스트들은 연결 끊김을 보고 자동 실행 절차로 새 브로커를 띄운 뒤 세션을 다시 잇습니다. 이전 `agy`가 그래도 남아 있는 경우를 대비해, 새 브로커는 4번 절차로 이전 `agy`를 먼저 정리합니다.
- **호스트 종료:** 브로커는 그 호스트의 세션에 `session/cancel`과 `session/close`를 보냅니다.
- **업그레이드:** 프로토콜 버전이 바뀌면 폴더 이름이 달라지므로 새 브로커가 따로 뜹니다. 이전 브로커는 새 세션을 받지 않고 남은 세션이 끝나면 유휴 종료합니다. 그동안 `/acp-bridge status`는 두 브로커를 함께 보여 줍니다. `agy` 실행 파일 버전만 바뀐 경우에는 같은 브로커가 다음 유휴 시점에 `agy acp`를 새로 띄웁니다(4.8절).

**호스트 간 격리의 범위**

- 경계는 OS 사용자입니다. 같은 사용자로 도는 프로세스는 소켓에 붙을 수 있고, `execute` 승인을 받은 `agy` 자신도 마찬가지입니다. 이 설계는 같은 사용자 안의 악의적인 프로세스를 막지 않습니다. 같은 사용자의 프로세스는 이미 그 사용자의 파일과 `agy` 로그인에 접근할 수 있기 때문입니다.
- 브로커가 막는 것은 실수와 혼선입니다. `session/new`가 성공하면 브로커는 세션 소유 비밀값을 만들어 호스트에 돌려주고, 호스트는 이 값을 `logDir`의 `acp-session.json`(`0600`)에 기록합니다. pi-team의 `member_resume`는 새 run 폴더를 만들므로, 이어서 맡길 때는 `run.start.resume.previousLogDir`로 이전 폴더를 받아 이 파일을 읽고 새 `logDir`로 옮깁니다(5.3절). 브로커는 그 세션에 대한 요청과 `resume`·`load`를 이 비밀값이 맞을 때만 처리하고, 그 세션의 알림과 승인 요청은 소유한 호스트에만 보냅니다. 비밀값은 버전 폴더 밖의 `~/.cache/pi-acp-bridge/owners.json`에 해시(`{ hash, runId, createdAt, lastUsedAt }`)로 남겨, 브로커가 다시 시작하거나 프로토콜 버전이 바뀌어도 소유 관계를 잃지 않습니다. 살아 있는 다른 버전 브로커가 열어 둔 세션은 `resume`·`load`를 거절해 이중 실행을 막고, 드레인 중인 브로커도 자기 세션의 `resume`·`load`는 계속 받습니다. 마지막 사용에서 1년이 지난 항목은 브로커가 시작할 때와 기록할 때 지웁니다(Q11).
- 승인 요청에 소유 호스트가 정해진 시간 안에 답하지 않으면 브로커가 거부로 답합니다.

**브로커와 호스트 사이의 프로토콜**

브로커 프로토콜은 이 패키지 안의 내부 프로토콜이고, 다른 확장이 쓰는 공개 계약(5절)이 아닙니다. 한 줄에 JSON 하나씩 주고받으며, 연결 직후 `{ "hello": { "protocol": 1 } }`로 버전을 맞춥니다. 호스트는 자기가 소유한 세션에 대한 ACP 요청(`session/new`, `prompt`, `cancel`, `set_mode`, `set_config_option`, `resume`, `load`, `close`)을 보내거나 브로커 상태를 조회할 수 있습니다. 할당량 조회 요청(`quota`)은 특정 세션과 무관하며 세션 제어 권한을 추가하지 않습니다.

## 5. 공개 계약 (`pi.events`)

### 5.1 공통 규칙

- 이벤트 이름은 `pi-acp-bridge:<주제>:v<주 버전>` 형식입니다. 데이터에도 `version` 필드(정수, 주 버전)를 넣습니다.
- 요청에 답이 필요한 이벤트는 pi-team이 이미 쓰는 방식처럼, 보내는 쪽이 넘긴 객체의 `reply` 필드를 받는 쪽이 채웁니다. `pi.events.emit`은 Node `EventEmitter`로 처리기를 동기로 시작하지만 처리기의 Promise는 기다리지 않습니다. 그래서 받는 쪽은 첫 `await` 전에 `reply`를 채워야 하고, 오래 걸리는 결과는 `run:update` 이벤트로 따로 알립니다.
- 받는 쪽은 `version`이 자기가 아는 값과 다르면 처리하지 않고, `reply`가 있으면 `{ error: "version", supported: [1] }`을 넣습니다. 보내는 쪽은 `reply`가 비어 있으면 브리지가 없다고 판단합니다.
- 주 버전 안에서는 필드를 더하기만 하고, 빼거나 뜻을 바꾸면 주 버전을 올립니다.

### 5.2 `pi-acp-bridge:hello:v1`

다른 확장이 브리지가 있는지, 어떤 에이전트를 쓸 수 있는지 확인하고 마지막으로 저장된 모델 목록과 할당량을 읽습니다.

```ts
// 보내는 쪽이 만드는 객체
{ version: 1, reply?: {
    version: 1,
    bridgeVersion: string,                 // 패키지 버전
    agents: { id: "agy"; available: boolean; agentVersion?: string; reason?: string;
              models?: { id: string; efforts: string[] }[]; modelsAt?: string;
              quota?: { fetchedAt: number;
                        groups: { id: string; label: string; remainingFraction: number; resetAt?: number }[];
                        error?: string } }[],
    hostCommand: string[],                 // 헤드리스 호스트 실행 명령과 기본 인자
} }
```

- `models`는 공유 브로커가 마지막으로 연 세션의 ACP 설정 항목(`model`, `thought_level`)에서 읽어 `broker.json`에 저장해 둔 목록이고, `modelsAt`은 그 시각입니다. 아직 세션을 연 적이 없으면 목록을 생략합니다. 목록은 계정과 플랜에 따라 다릅니다.
- `quota`는 같은 `broker.json`에 저장된 마지막 성공 결과입니다. `hello`는 모델과 할당량을 동기로 읽어 답하며 새로 조회하지 않습니다. `fetchedAt`은 조회에 성공한 시각(Unix 밀리초)입니다. 실행 중인 agy 세션이 있을 때만 브로커가 3분마다 자동으로 조회합니다.
- 할당량 버킷 하나를 `groups`의 항목 하나로 옮깁니다. `id`는 버킷 ID이고, 없으면 `group:<label>:<순번>`을 씁니다. 순번은 같은 이름에서 ID가 없는 버킷끼리 1부터 매깁니다. `label`은 그룹 이름이고, 없으면 `agy`를 씁니다. `remainingFraction`은 0부터 1까지의 잔여 비율입니다. `resetAt`은 초기화 시각(Unix 밀리초)이며, 원래 값이 없거나 파싱할 수 없으면 생략합니다.
- 마지막 조회가 실패했다면 직전 성공 결과에 짧은 `error` 메시지를 함께 보냅니다. 다음 조회가 성공하면 `error`를 지웁니다. 성공한 적이 없으면 오류가 기록되어 있어도 `quota`를 생략합니다.
- `hello`는 동기로 답합니다. 먼저 OS와 Node.js 기반 pi 호스트 실행 환경을 확인합니다. pi 매니페스트 버전은 `1.8.0` 이상 `2.0.0` 미만의 안정 버전이어야 합니다. 이 범위에서는 마이너 버전 목록 대신 현재 pi에 로드된 SDK·도구 실행 export와 필요한 메서드가 있는지 확인합니다. 호환되지 않으면 `reason`에 범위를 벗어난 버전 또는 빠진 기능을 설명하고 `hostCommand`는 비웁니다.
- 실행 시 런처는 같은 버전 조건을 적용하고 `hostCommand`가 지정한 pi 설치본에서 패키지를 실제로 import하여 필요한 export를 다시 확인합니다. 이어 호스트는 SDK 객체를 초기화하면서 세션 바인딩, 세션 기록, 권한 훅 등에 필요한 메서드와 상태를 확인합니다. 이 검사는 새 마이너 버전의 동작을 보장하지는 않으므로, 설치본별로 타입 검사와 가짜 에이전트 테스트를 수행합니다.
- pi 호스트를 실행할 수 있다면 `agy`의 사용 가능 여부를 확인합니다. 현재 실행 파일의 식별 정보(절대 경로, 실제 경로, 장치 번호, inode, 크기, 수정·상태 변경 시각)가 같을 때는 브로커가 저장한 `executableVersion`을 `agentVersion`으로 씁니다. 브로커 버전을 쓸 수 없으면 `agy --version`을 실행합니다. 같은 pi 프로세스에서 실행 파일이 바뀌지 않은 동안에는 성공과 `ENOENT` 결과만 재사용하고, 시간 초과 등 다른 실패는 다음 `hello`에서 다시 확인합니다. 실행 파일이 없으면 `agy executable not found`, 그 밖의 버전 확인 실패에는 `agy --version failed`를 반환합니다. `hello`는 ACP 세션을 열거나 할당량을 조회하지 않습니다.
- 버전 확인에 성공하면 Linux에서만 로그인 근거를 확인합니다. 로그인하지 않았다고 판단하면 `available: false`와 `reason: 'agy is not signed in; run agy and sign in'`을 반환합니다. 브로커는 실제 run에서 ACP가 `Authentication required`(코드 `-32000`)를 반환했을 때 결과와 시각만 `broker.json`에 남깁니다. 세션이 열리면 성공 기록으로 덮어쓰며, 다른 오류는 이 기록을 바꾸지 않습니다.
- Linux에서는 현재 사용자의 HOME 아래 `~/.gemini/antigravity-cli/antigravity-oauth-token`을 `stat`으로 확인합니다. 파일이 없으면 로그인하지 않은 것으로 보되, 마지막 ACP 기록이 세션 열기 성공이면 성공을 우선합니다. 파일이 있어도 마지막 ACP 기록이 인증 실패이면 실패를 우선합니다. 단, 파일 수정 시각이 실패 기록보다 늦으면 이전 실패를 무시합니다. `broker.json`을 읽지 못하면 ACP 기록 없이 파일만 확인하고, 파일이 없다는 결과 외에 `stat` 오류가 발생하면 로그인 때문에 `agy`를 비활성화하지 않습니다.
- 토큰 파일의 경로는 `agy`의 내부 구현이므로 바뀔 수 있으며, 파일이 있다는 사실만으로 자격 증명이 유효하다고 보장할 수 없습니다. API 키 등 OAuth가 아닌 방식으로 인증하면 토큰 파일을 만들지 않을 수 있습니다. 이 경우 이전 ACP 성공 기록이 없으면 로그인했더라도 `agy` 역할이 숨겨질 수 있습니다.
- macOS에서는 로그인 여부로 `available`을 바꾸지 않습니다. 인증이 필요하면 run을 시작할 때 오류가 드러납니다. 약관을 준수하기 위해 브리지는 Linux 자격 증명 파일을 열거나 읽지 않으며, macOS 키체인도 조회하지 않습니다.
- 보내는 시점: 확장을 불러오는 순서는 정해져 있지 않으므로, 확장 로드 중에는 보내지 않습니다. pi-team은 `session_start` 처리가 끝난 뒤 처음 역할 목록을 만들거나 `agy` 역할을 실행할 때 보내고, 결과를 세션 동안 기억합니다. `/reload` 뒤에는 다시 보냅니다.

**호스트 실행 인자**

호출자는 `hostCommand`를 원소 개수나 내용을 가정하지 않는 실행 명령 앞부분으로 다룹니다. 에이전트가 `available: true`일 때 배열 전체를 그대로 두고 pi CLI와 같은 꼴의 인자를 뒤에 붙여 실행합니다.

```
<hostCommand...> -e <확장 경로>... --session <세션 파일> --cwd <작업 폴더>
```

- `-e`: 호출자의 확장(pi-team이면 구성원 확장). pi-acp-bridge 확장은 호스트가 자기 설치 위치에서 스스로 불러오므로 넘기지 않습니다. 호출자는 브리지 설치 위치를 알 필요가 없고, 호스트와 브리지 확장의 버전이 어긋나지도 않습니다. 호스트는 이 목록과 브리지 확장 밖의 확장을 불러오지 않습니다.
- `--session`: pi 형식 대화 기록을 쓸 세션 파일. 이 값이 기준이며, 호스트의 SessionManager가 이 파일을 엽니다(재개 때도 같은 파일). 브리지는 경로를 스스로 정하지 않습니다.
- `--cwd`: 구성원의 작업 폴더. 호스트 프로세스의 cwd와 `session/new`의 `cwd`가 됩니다.
- 환경 변수는 호출자가 넘긴 그대로 씁니다(pi-team이면 `PI_TEAM_ID`, `PI_TEAM_RUN_DIR`, `PI_TEAM_RUN_ID`, `PI_SUBAGENT_CHILD=1` 등). 이 값은 호스트와 그 안의 pi 도구에만 쓰이고, 공유 브로커와 `agy`에는 넘어가지 않습니다(4.10절).
- 호스트는 호출자가 띄운 pid 그대로 끝까지 남습니다. 스스로 `setsid`하거나 fork 뒤 끝나는 래퍼를 두지 않습니다. 호출자의 강제 종료와 `lost` 판정이 pid, 프로세스 시작 시각, 프로세스 그룹 신호에 기대기 때문입니다. 공유 브로커만 따로 분리되어 뜹니다.
- 호스트 세션의 모델은 `provider: "acp-agy"`인 로컬 모델로 등록하므로, 세션 파일의 모델 기록(`model_change` 등)에도 `acp-agy`가 남습니다. 콜론을 넣지 않는 것은 `provider/model:level` 꼴의 파싱과 충돌하지 않게 하려는 것입니다. 세션 파일 예시 JSONL은 P2 구현 시험에서 고정해 제공합니다.

### 5.3 `pi-acp-bridge:run:start:v1` (호스트 안)

```ts
{
  version: 1,
  runId: string,                 // 호출자가 정한 ID
  agent: "agy",
  cwd: string,                   // 호스트 --cwd와 같아야 합니다
  prompt: string,                // brief
  systemPromptAppend?: string,
  model?: string,                // ACP 설정 항목 model의 값. 예: "gemini-4-hydrogen"
  effort?: "low" | "medium" | "high" | "xhigh",  // ACP 설정 항목 thought_level의 값
  policy: {
    readOnly?: false,            // 첫 버전은 false만 받습니다. true면 거절(4.4절)
    exposeTools: string[],       // 노출할 pi 도구
    allowOtherMcp?: { server: string; tools?: string[] }[], // 브리지 밖 MCP 서버 허용
    agentToolKinds?: { allow?: string[]; deny?: string[] }, // 4.4절 표를 바꿀 때
  },
  logDir: string,                // acp-events.jsonl, acp-session.json을 쓸 폴더
  resume?: { agentSessionId: string; previousLogDir: string },
  reply?: { accepted: true; mcpServer: string; excludedTools?: { name: string; reason: string }[] } | { error: string },
}
```

- **모델과 추론 강도:** `agy models`는 `gemini-4-hydrogen-low`처럼 강도를 접미사로 붙여 보여 주지만, ACP에서는 `model`(`gemini-4-hydrogen`)과 `thought_level`(`low`)이 따로 있는 설정 항목입니다. 브리지는 `session/new` 뒤 `session/set_config_option`으로 둘을 따로 적용합니다. 호출자는 둘을 따로 넘기는 것이 기본이고, 접미사가 붙은 ID(`<모델>-<강도>`)를 `model`로 넘기면 브리지가 나눕니다. 이때 `effort`도 넘겼는데 값이 다르면 거절합니다. 값이 세션의 설정 항목 목록에 없으면 run을 `end(error)`로 끝내고 `error`에 쓸 수 있는 값을 적습니다. 둘 다 없으면 `agy` 기본값을 그대로 씁니다.
- `run.start`는 호스트마다 한 번만 받습니다. 대화 기록은 호스트의 `--session` 파일에 씁니다.
- `reply.mcpServer`는 이 run의 게이트웨이 MCP 서버 이름(`pi_bridge_<난수>`)입니다. 첫 `await` 전에 정해 돌려주므로, 호출자는 시스템 프롬프트에서 도구를 「MCP 서버 `<이름>`의 `team_send`」처럼 안내할 수 있습니다. `agy`가 모델에게 MCP 도구 이름을 어떤 꼴로 보여 주는지는 P3에서 확인합니다.
- `reply.excludedTools`는 `policy.exposeTools`에서 동기 응답 전에 제외한 도구의 이름과 이유를 담습니다. 제외한 도구가 없으면 생략합니다. 이후에 받은 ACP 승인 요청이나 MCP 실행 결과는 포함하지 않습니다.
- `resume.previousLogDir`: 이전 run의 `logDir`. 브리지는 그 폴더의 `acp-session.json`(세션 ID와 소유 비밀값)을 읽어 새 `logDir`로 옮긴 뒤 `session/resume`, 실패하면 `session/load`, 둘 다 실패하면 새 세션을 엽니다. 어느 것이 됐는지는 `session` 업데이트의 `opened`로 알립니다.
- `systemPromptAppend`: `agy`는 작업 폴더에서 저장소 루트까지의 `AGENTS.md`·`GEMINI.md`·`.agents/`와 `~/.gemini/AGENTS.md`를 스스로 읽습니다(공식 문서). 그러므로 호출자는 저장소 `AGENTS.md`를 다시 넣지 말고, pi에만 있는 규칙(pi 전역 규칙, 역할 프롬프트, 스킬 목록)만 넣습니다. 길이 제한은 확인되지 않았으며, 브리지는 자르지 않습니다.
- 비동기로 실패해도(브로커 기동 실패, `agy` 없음·로그인 안 됨, 재연결 두 번 실패 등) 브리지는 반드시 `end`(`stopReason: "error"`)를 한 번 보냅니다.

### 5.4 `pi-acp-bridge:run:control:v1` (호스트 안)

```ts
{ version: 1, runId: string, controlId: string,
  action: "steer" | "followUp" | "interrupt" | "stop", text?: string,
  reply?: { queued: boolean } | { error: "ended" | string } }
```

- `controlId`는 호출자가 정하며, `control` 업데이트(5.5절)에서 같은 값으로 결과를 알립니다.
- `end`를 보낸 뒤의 `run.control`은 `{ error: "ended" }`로 거절합니다.
- interrupt·stop과 MCP `notifications/cancelled`는 게이트웨이에서 실행 중인 pi 도구(`runToolCall`)에도 abort 신호를 보냅니다. 호스트가 끝날 때도 같습니다.

### 5.5 `pi-acp-bridge:run:update:v1` (브리지가 보냄)

```ts
type Usage = { input: number; output: number; cacheRead: number; cacheWrite: number; reasoning: number; total: number };
// ACP usage의 inputTokens·outputTokens·cachedReadTokens·cachedWriteTokens·thoughtTokens·totalTokens를 옮깁니다. 없는 값은 0.

{ version: 1, runId: string, at: number } & (
  | { type: "state"; state: "starting" | "running" | "awaiting_answer" | "reconnecting" | "idle" | "ended" }
  | { type: "session"; agentSessionId: string; agentVersion: string; mcpServer: string;
      opened: "new" | "resume" | "load" | "new_after_resume_failed" }
  | { type: "message"; text: string; final: boolean }          // agent_message_chunk 묶음
  | { type: "thought"; text: string }
  | { type: "tool"; callId: string; source: "gateway" | "agent"; piTool?: string; title: string; kind?: string;
      status: "pending" | "in_progress" | "completed" | "failed"; locations?: string[]; output?: string }
  | { type: "permission"; callId: string; decision: "allow" | "reject"; reason: string }
  | { type: "question"; text: string; answered: false }
  | { type: "control"; controlId: string; action: string; outcome: "sent" | "deferred" | "dropped"; reason?: string }
  | { type: "usage"; response: Usage; total: Usage; responses: number }
  | { type: "quota"; remainingFraction?: number; resetAt?: string; when: "before" | "after" }
  | { type: "end"; stopReason: "end_turn" | "cancelled" | "max_tokens" | "max_turn_requests" | "refusal" | "error";
      cancelledBy?: "interrupt" | "stop"; agentSessionId?: string; result: string; error?: string }
)
```

- **`end`는 run당 한 번**입니다. 보낸 prompt가 모두 응답하고 follow-up 대기열이 빈 뒤에 보냅니다. `idle`은 턴과 턴 사이의 순간 상태이고, `ended`는 `end` 뒤의 최종 상태입니다. 호출자는 `end`를 받으면 결과를 기록하고 `ctx.shutdown()`으로 호스트를 끝냅니다. 브리지는 `session_shutdown`에서 세션 닫기, 게이트웨이 소켓·중계 정리를 합니다.
- **`tool`**: 게이트웨이로 실행한 pi 도구는 `source: "gateway"`와 원래 이름 `piTool`을 담아 시작과 끝에 모두 보냅니다(`runToolCall` 경로에는 pi의 `tool_execution_*` 이벤트가 없기 때문입니다). `agy` 자체 도구는 `source: "agent"`이고, ACP `toolCall.locations`가 있으면 `locations`로 옮깁니다.
- **`control`**: steer가 보내졌는지(`sent`), 승인 대기 등으로 미뤄지거나 follow-up으로 바뀌었는지(`deferred`, `reason`에 이유), interrupt·stop 때 대기열에서 버려졌는지(`dropped`)를 알립니다. 호출자는 버려진 지시(팀 우편 등)를 다시 넘길지 판단할 수 있습니다.
- **`usage`**: prompt 응답마다 보냅니다. `responses`는 지금까지 받은 prompt 응답 수입니다. 세션 파일의 assistant 메시지 usage도 pi 형식(`usage.input` 등, `cost.total: 0`)으로 적습니다.
- **`end.stopReason` 해석**은 호출자 몫입니다. `cancelled`이면 `cancelledBy`로 interrupt와 stop을 구분합니다. 제한 시간 같은 호출자 쪽 사유는 호출자가 이미 압니다.

### 5.6 `pi-acp-bridge:quota:refresh:v1`

```ts
{ version: 1, reply?: { version: 1; accepted: true } |
                      { version: 1; accepted: false; reason: "broker not running" } |
                      { error: "version"; supported: [1] } }
```

- 일반 pi 세션과 헤드리스 호스트 모두에서 보낼 수 있습니다. 브리지는 `reply`를 동기로 채웁니다. 실행 중인 브로커의 소켓과 프로세스를 확인하면 `accepted: true`로 답하고, 비동기로 연결해 조회를 요청한 뒤 바로 연결을 닫습니다. 브로커가 없으면 `accepted: false`로 답하며 새로 띄우지 않습니다.
- `accepted: true`는 조회를 요청한다는 뜻이며, 요청 전달이나 조회 성공을 보장하지 않습니다. 브로커는 기존 할당량 조회와 같은 신선도 규칙을 적용하고, 마지막 성공 결과나 조회 시도가 2분 45초보다 새로우면 다시 조회하지 않습니다. 진행 중인 조회가 있으면 같은 조회를 사용합니다.
- 이 이벤트는 조회 결과를 반환하거나 별도 이벤트로 보내지 않습니다. 브로커가 `broker.json`에 결과를 저장하면 이후 `hello`에서 읽을 수 있습니다. 이 요청으로 세션이 열리거나 주기 조회가 시작되지는 않으며, 브로커의 유휴 종료 시점도 늦추지 않습니다.

## 6. 보안과 공개 저장소 규칙

- 이 저장소에는 토큰, OAuth 파일 내용, 계정 정보, 사용량 수치, 내부 호스트 이름, 개인 경로를 커밋하지 않습니다. 예시는 자리표시자로 적습니다.
- 브리지는 `agy`의 자격 증명 파일을 읽지 않습니다. 환경 변수도 호출자가 넘긴 것 외에 추가하지 않습니다.
- 이벤트 로그와 세션 기록에는 MCP 중계 토큰과 환경 변수 값을 남기지 않습니다.
- 공유 브로커의 소켓, 잠금, 상태 파일은 같은 사용자만 접근하는 `0700` 폴더에 둡니다. 브로커는 네트워크 포트를 열지 않습니다.
- 브로커는 세션 소유 비밀값으로 세션과 호스트를 묶어, 구성원끼리 세션이나 승인 요청이 섞이지 않게 합니다. 같은 OS 사용자 안의 악의적인 프로세스까지 막지는 않습니다(4.10절).
- 브로커 로그와 상태 파일에는 `mcpServers`의 환경 변수 값(중계 토큰 등)과 세션 소유 비밀값의 원문을 남기지 않습니다.
- 커밋 전마다 `git diff --cached`와 추적 파일 전체에서 위 항목을 검색하고, 비밀 검사 도구(gitleaks 등)를 돌립니다.

## 7. 단계 계획

| 단계 | 내용 | 할당량 사용 |
|---|---|---|
| P0 사전 실측 | 8절 Q5의 미확인 사항을 확인합니다. | 프롬프트 최대 10회(2026-12-09 사용자 승인) |
| P1 브리지 핵심 | 공유 브로커(자동 실행, 잠금, 세션 분배, 재연결), ACP 클라이언트, 상태 기계, 승인 정책, 이벤트 로그. 가짜 ACP 에이전트(시험용 스크립트)로 시험합니다. | 없음 |
| P2 게이트웨이·호스트 | 헤드리스 호스트, `runToolCall` 실행, MCP 중계와 소켓, pi 형식 세션 기록. 가짜 에이전트와 실제 pi 확장(교훈 도구)으로 시험합니다. | 없음 |
| P3 실제 agy 시험 | 짧은 작업 몇 개로 도구 호출, steer, interrupt, resume을 확인합니다. | 사용자가 승인한 횟수만큼 |
| P4 pi-team 연동 | 변경 요청을 pi-team 저장소 관리자에게 보내고, 연동 시험을 함께 합니다. | 사용자가 승인한 횟수만큼 |
| P5 다른 확장 | pi-autolearn 등의 annotations 변경 요청(선택) | 없음 |

## 8. 사용자 결정 항목

- **Q1. 실행 구조:** 결정됨(2026-12-09). 4.1절의 C'(구성원마다 도구 호스트, `agy acp`는 자동 실행되는 공유 브로커에서 공유)입니다.
- **Q2. MCP 전송:** 공유 `agy`에서는 HTTP MCP를 쓸 수 없으므로 stdio 중계 + 유닉스 소켓으로 정해집니다. 중계를 Node로 할지, 있으면 `socat`을 쓸지는 구현 단계에서 정합니다.
- **Q3. 노출 규약:** 호출자 허용 목록(역할 정의)으로 정하고, 확장의 자기 신고 이벤트는 두지 않을까요?
- **Q4. 할당량과 자원 제한:** 결정됨(2026-12-09). 상한은 두지 않고, 추론 강도는 사용자가 지정하며, `agy usage` 조회 간격은 pi-quota-panel을 따릅니다(4.8절).
- **Q5. 사전 실측(P0):** 2026-12-09에 프롬프트 10회로 마쳤습니다. 결과는 3.1절과 3.4절에 반영했습니다.
  1. 실행 중 steer: 들어갑니다. 첫 prompt가 먼저 `end_turn`으로 응답하고 steer prompt가 따로 응답하며, usage도 따로 옵니다(4.5절 규칙 4를 고침).
  2. `agy` 자체 도구: 터미널은 승인 요청이 오고 거부할 수 있습니다. **작업 폴더 안 편집은 승인 요청 없이 적용됩니다.** 편집 승인 요청의 형식은 미확인입니다.
  3. 작업 폴더 허용 규칙은 승인 요청을 없애지 못했습니다. 두 플래그의 실제 효과와 전역 규칙의 적용은 미확인입니다.
  4. `plan` 모드에서도 편집이 승인 없이 적용됩니다.
  5. 재개 때 `mcpServers` 환경 변수를 바꿔도 됩니다.
  6. `systemPrompt.append`는 `session/new`의 `_meta`로 들어갑니다.
  7. elicitation은 `elicitation/create`(form)로 오고, `decline`으로 건너뛸 수 있습니다.
  8. 턴 중 stdin을 닫으면 약 1.7초 안에 끝납니다.
  9. 두 세션 동시 턴은 정상이고, 최대 RSS는 약 296 MiB였습니다.
  10. `session/close`는 MCP 서버를 끝내지 않습니다(중계가 스스로 끝나게 설계를 고침).
  11. 같은 프로세스에서 닫은 세션도 `resume`됩니다.
- **Q6. pi 세션 형식 기록:** 결정됨(2026-12-09). 기록합니다(4.6절).
- **Q7. 공유 브로커 운영:** 결정됨(2026-12-09). 유휴 10분 뒤 종료하고, `/acp-bridge status`·`/acp-bridge stop` 명령을 둡니다(4.10절).
- **Q8. 읽기 전용 정책:** 결정됨(2026-12-09). 첫 버전의 `agy` 역할은 쓰기 가능 역할 하나로만 두고, 읽기 전용 정책은 지원하지 않습니다(4.4절). 편집을 막는 `agy` 설정을 별도 프로세스에 주는 방식은 P0 추가 실측(프롬프트 2회)에서 작업 폴더 안 편집을 막지 못해 제외했습니다.
- **Q9. 작업 폴더 밖 쓰기 제한(pi-team 요청):** 결정됨(2026-12-10). 넣지 않습니다. 작업 폴더 안 편집은 승인 요청 없이 적용되고(4.4절) 터미널은 대상 경로를 알 수 없어, 경로 제한을 두어도 쓰기를 실제로 막지 못하고 막는다는 오해만 줍니다.
- **Q10. 지원 OS:** 결정됨(2026-12-10). 첫 버전부터 Linux와 macOS를 함께 지원합니다. 프로세스 식별에는 Linux에서 `/proc`, macOS에서 `libproc`을 사용합니다. 두 OS에서 `flock` 명령 대신 커널 파일 잠금을 사용하고, 유닉스 소켓의 경로 한도를 검사합니다(4.3절, 4.10절).
- **Q11. 세션 소유 기록 보존 기간:** 결정됨(2026-12-09). 연 단위로 두며, 마지막 사용(`lastUsedAt`)에서 1년이 지난 항목을 지웁니다. 개수 상한은 두지 않습니다. 지워진 run을 이어서 맡기면 새 세션에서 이전 결과를 붙여 다시 시작합니다(4.5절 10번).

## 부록 A. 헤드리스 호스트 비용 측정

pi 1.8.0, Node 26, Linux 호스트에서 재시험했습니다. SDK로 `DefaultResourceLoader.reload()` → `createAgentSession()` → `bindExtensions()`까지 걸린 시간(프로세스 시작부터)과 그 시점의 RSS입니다. 모델 호출은 0회이고, 네트워크를 막고 임시 프로필에서 각 3회 재습니다.

| 구성 | 준비 시간 중앙값 | RSS 중앙값 |
|---|---:|---:|
| 최소: 확장 없이 계측 확장 하나 | 0.55초 | 147 MiB |
| 역할 수준: 교훈 확장 + pi-team 구성원 진입점, `PI_SUBAGENT_CHILD=1` | 2.48초 | 371 MiB |
| 사용자 확장 전체 | 3.54초 | 504 MiB |
| 사용자 확장 전체, `PI_SUBAGENT_CHILD=1` | 4.08초 | 430 MiB |

- 실제 팀에 등록된 구성원 세션, MCP 연결 뒤의 자원 사용량, 장시간 실행은 재지 않았습니다.
- `agy acp`와 MCP 중계의 메모리는 4.9절에 적었습니다.
