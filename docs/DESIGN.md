# pi-acp-bridge 설계

상태: **초안, 사용자 승인 전.** 이 문서가 승인되기 전에는 구현하지 않습니다.

이 문서에서 「실측」은 pi 1.8.0과 Antigravity CLI(`agy`) 1.5.27을 Linux 호스트에서 직접 실행해 확인한 사실이고, 「미확인」은 아직 실행해 보지 않은 사실입니다. 경로는 `~`, `<cwd>`, `<run>` 같은 자리표시자로 적습니다.

## 1. 목표와 범위

### 1.1 목표

1. pi에서 Antigravity 구독을 쓰되, `agy`를 pi의 모델 provider로 감싸지 않고 **pi의 하위 에이전트**로 부립니다.
2. 가장 중요한 쓰임은 pi-team의 구성원(서브 태스크)입니다. 팀장은 기존 역할과 나란히 놓인 `agy` 역할을 필요할 때만 고릅니다.
3. `agy`는 자기 도구(파일 읽기·편집, 터미널 등)를 그대로 쓰고, pi 쪽 도구 가운데 허용된 것(교훈 검색·기록, 팀 우편 등)을 MCP로 함께 씁니다.
4. 연결은 `agy -p` 단발 실행이 아니라 ACP(`agy acp`)로 합니다. 실행 중 steer, 중단, 재개, 승인 정책을 지원해야 하기 때문입니다.

### 1.2 pi-acp-bridge가 맡는 일

1. **ACP 실행기:** `agy acp`를 띄우고 세션을 관리합니다. `session/new`(cwd, mcpServers), `session/prompt`, 실행 중 steer, `session/cancel`, `session/load`·`session/resume`, `session/set_mode`, 승인 요청 응답, usage 기록, 이벤트 로그를 맡습니다. 구조는 ACP 범용으로 두되 처음에는 `agy`만 지원합니다.
2. **도구 게이트웨이:** 허용된 pi 도구를 MCP로 외부 에이전트에 제공하고, 도구의 `annotations`와 호출자가 넘긴 정책으로 승인 요청에 답합니다.
3. **헤드리스 호스트:** 위 두 기능을 담는, 모델을 부르지 않는 pi 프로세스를 띄우는 실행 파일입니다. 이 항목은 원래 합의한 두 가지에 더해 이 문서가 제안하는 것입니다(4.1절).
4. **공개 계약:** 다른 확장과는 `pi.events`로만 통신하고, 이벤트 데이터에 계약 버전을 넣습니다(5절).

### 1.3 하지 않는 일

- `registerProvider`로 `agy`를 pi 모델처럼 감싸지 않습니다. pi의 에이전트 루프가 `agy`에게 한 턴씩 추론을 시키는 구조를 만들지 않습니다.
- Antigravity의 OAuth 토큰이나 자격 증명 파일을 읽지 않습니다. 인증은 `agy`가 스스로 처리합니다.
- `agy` 실행 파일, 설정, 플러그인을 고치지 않고, `--dangerously-skip-permissions`를 쓰지 않습니다.
- pi-team, pi-autolearn 같은 특정 확장의 기능을 이 패키지에 넣지 않습니다. 다른 확장은 이 패키지를 import하지 않고 규약(6절)만 맞춥니다.

## 2. 약관 전제

[Google Antigravity 추가 약관](https://antigravity.google/terms/)은 다음을 금지합니다.

- Antigravity가 제공한 자격 증명(OAuth 토큰 등)을 공식 런타임 밖의 외부 소프트웨어에서 직접 쓰는 것
- 런타임을 수정·우회하거나, 하네스를 외부 에이전트 루프나 추론 백엔드의 raw model proxy로 쓰는 것

같은 약관은 수정하지 않은 하네스를 지원되는 인터페이스로 실행하는 것, 다른 하네스의 도구나 하위 에이전트로 부르는 것, 헤드리스 모드, ACP, MCP, rules, plugins를 명시적으로 허용합니다.

이 설계는 다음 방식으로 허용 범위 안에 머뭅니다.

- `agy`는 작업 하나(brief)를 받아 자기 루프로 끝까지 수행하고 결과를 돌려주는 하위 에이전트입니다. pi 모델 목록에 나타나지 않고, pi의 대화 기록을 `agy`에게 넘겨 다음 응답을 받아 오는 일을 하지 않습니다.
- pi는 ACP 클라이언트이자 MCP 도구 제공자입니다. 이는 편집기가 `agy acp`를 띄우는 공식 사용 방식과 같은 구조입니다.

## 3. 실측으로 확인한 사실과 미확인 사항

### 3.1 agy ACP (agy 1.5.27)

| 항목 | 결과 |
|---|---|
| `initialize` | `loadSession`, 세션 `resume`·`close`·`load`·`list`·`fork`, `mcpCapabilities.http: true`, `_meta.antigravity.systemPrompt.append: true`를 선언합니다. `sse`는 선언하지 않습니다. |
| `session/new` | `cwd`와 stdio `mcpServers`(command, args, env)를 받습니다. 모드는 `default`, `accept-edits`, `auto`, `plan`이고 `session/set_mode`로 바꿉니다. 모델과 추론 강도(`thought_level`)는 설정 항목(`session/set_config_option`)으로 바꿉니다. |
| MCP 도구 호출 | `session/new`로 넘긴 stdio MCP 서버의 도구를 `agy`가 실제로 호출했습니다(실측). HTTP MCP는 선언만 확인했습니다(미확인). |
| 승인 | 도구 호출 전에 `session/request_permission` 요청이 옵니다. MCP 도구는 `rawInput`에 `ServerName`, `ToolName`, `Arguments`가 들어 있고, 옵션은 `allow`(`allow_once`)와 `deny`(`reject_once`)였습니다. `{"outcome":{"outcome":"selected","optionId":"allow"}}`로 답하면 실행됩니다. 거부 응답과 `agy` 자체 도구(편집·터미널)의 승인 형식은 미확인입니다. |
| 승인 대기 중 steer | 두 번째 `session/prompt`가 `-32603`(“answer it or send session/cancel, then send this prompt again”)으로 거부됩니다(실측). 승인 대기가 아닐 때 실행 중 prompt가 steer로 들어가는지는 공식 문서에만 있고 미확인입니다. |
| 취소 | `session/cancel`을 id 없는 알림으로 보내면 진행 중인 `session/prompt`가 `stopReason: "cancelled"`로 끝납니다(실측). |
| 재개 | 다른 프로세스에서 같은 `sessionId`, `cwd`, `mcpServers`로 `session/load`(이전 기록 재생)와 `session/resume`(재생 없음)이 성공했습니다(실측). `mcpServers`의 값(환경 변수 등)이 달라도 되는지는 미확인입니다. |
| usage | `session/prompt` 응답에 입력·출력·캐시·추론 토큰이 오고, 취소한 턴에도 옵니다. `usage_update` 알림은 컨텍스트 점유량이며 계정 할당량이 아닙니다. |
| 할당량 | `agy usage --json`이 모델 그룹별 주간 잔여 비율(`remaining_fraction`)과 재설정 시각을 돌려줍니다. 프롬프트를 보내지 않는 명령입니다. 짧은 시험 프롬프트 몇 번만으로도 주간 잔여 비율이 눈에 띄게 줄었고, 한 턴이 수만 토큰 규모였습니다. |
| `plan` 모드 | 계획 단계를 뜻할 뿐 OS 수준 읽기 전용 격리가 아닙니다. 실제 파일 쓰기 차단 여부는 미확인입니다. |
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

### 3.4 agy 프로세스 수명 (프롬프트 없이 실측)

- `agy acp`는 `initialize` 뒤 stdin이 닫히면 곧바로 종료 코드 0으로 끝났습니다. 턴이 진행 중일 때도 같은지는 미확인입니다.
- `agy usage` 실행이 백그라운드 업데이트를 띄워 실행 파일이 새 버전으로 바뀐 일이 있었습니다. 다른 명령(`agy acp` 등)도 업데이트를 띄우는지는 미확인입니다.
- `agy acp`에는 `--include-default-customizations`(기본 true), `--sandbox`, `--gemini-dir`, `--app-data-dir`, `--disable-telemetry` 플래그가 있습니다. `--gemini-dir`로 설정 폴더를 바꾸면 로그인 정보도 따로 없어지므로, 자격 증명을 복사하지 않는 이 설계에서는 쓰지 않습니다. 나머지 플래그의 정확한 효과는 미확인입니다.

## 4. 설계 결정

### 4.1 도구가 실행되는 프로세스

**선택지**

| | A. 팀장 프로세스에서 실행 | B. 팀장이 ACP를 맡고, 구성원마다 도구 호스트 | C. 구성원마다 헤드리스 호스트 하나(ACP + 도구) |
|---|---|---|---|
| 구조 | 팀장 pi가 `agy acp`를 띄우고, MCP 요청을 팀장 프로세스에서 `ctx.executeTool`로 실행 | 팀장 pi가 `agy acp`를 띄우고, `agy`가 MCP 서버로 모델 없는 pi 프로세스를 띄움 | pi-team 런처가 구성원 대신 모델 없는 pi 호스트를 띄우고, 호스트가 `agy acp`와 도구 실행을 함께 맡음 |
| 도구 실행 수단 | `executeTool`이 이벤트·MCP 처리기에는 없으므로, 저장한 ctx를 쓰는 비지원 경로뿐 | `runToolCall` | `runToolCall` |
| cwd·세션·발신자 | 팀장 기준. worktree 팀에서는 교훈의 프로젝트 판정이 틀릴 수 있고, `team_send`가 팀장 이름으로 나감 | 구성원 기준(호스트에 구성원 cwd·환경을 줌) | 구성원 기준 |
| 팀장 `/reload`·종료 | 실행 중인 `agy`가 함께 끊김 | 실행 중인 `agy`가 함께 끊김 | 영향 없음. 지금의 pi 구성원과 같음 |
| pi-team 런타임과의 맞춤 | 상태 파일을 팀장이 대신 써야 함 | 상태 파일을 팀장이 대신 써야 함 | 구성원 쪽이 상태 파일을 쓰는 지금 구조와 같음 |
| 비용 | 추가 프로세스 없음 | 구성원마다 pi 호스트 1개(+ `agy`) | 구성원마다 pi 호스트 1개(+ `agy`, 작은 MCP 중계 프로세스). 호스트가 지금의 pi 구성원 프로세스를 대신하므로 pi 구성원과 비슷함 |

**결정(제안): C.**

**근거**

1. A는 실측상 지원 경로가 없습니다. 이벤트 처리기와 MCP 요청 처리기에서는 `executeTool`을 쓸 수 없고, 저장한 ctx는 기록 누락, 호출 ID 중복, `/reload` 뒤 예외 문제가 있습니다. 실행 주체가 팀장이라 발신자와 프로젝트 판정도 틀립니다.
2. B와 C는 모두 구성원 cwd와 환경에서 도구를 실행합니다. 차이는 ACP 세션을 누가 붙잡고 있는가입니다. pi-team은 「run에 필요한 모든 것은 run 폴더에 있고, 팀장 `/reload`는 파일만 다시 읽는다」는 원칙으로 만들어져 있습니다. C는 이 원칙을 그대로 지키고, B는 팀장 프로세스의 수명에 `agy` 세션을 묶습니다.
3. C의 추가 비용은 호스트의 시작 시간과 메모리입니다. 모델 없이 호스트를 준비하는 데, 사용자 확장을 모두 불러오면 약 3.5초와 약 500 MiB, 교훈과 팀 확장만 불러오면 약 2.5초와 약 370 MiB가 들었습니다(부록 A). 그래서 호스트는 pi 구성원처럼 역할이 지정한 확장만 불러옵니다. 호스트는 지금의 pi 구성원 프로세스 자리를 대신하므로, pi 구성원 하나와 비슷한 비용이고 여기에 `agy` 프로세스가 더해집니다. B도 구성원마다 같은 호스트가 필요하므로 비용은 같습니다.

**C의 구조**

```
팀장 pi (pi-team lead)                     구성원 호스트 (모델 없는 pi, 구성원 cwd·환경)
  member_run(role: agy)                      ├─ pi-team 구성원 확장(agy 모드)
   └─ 런처: spec.json, brief.md ──spawn──▶   │    run 폴더 ⇄ pi.events 계약 변환
                                             ├─ pi-acp-bridge
  control/ 파일 ─────────────────────────▶   │    ├─ ACP 클라이언트 ──stdio──▶ agy acp
  status.json·live.json·result.md ◀──────    │    └─ 도구 게이트웨이(runToolCall)
                                             │          ▲ 유닉스 소켓
                                             └─ 역할 확장들(pi-autolearn 등)   │
                                                                  agy가 띄운 MCP 중계(stdio)
```

- 호스트는 pi SDK(`createAgentSession`)로 만든 세션입니다. 역할이 지정한 확장을 불러오고, cwd와 환경 변수는 pi 구성원과 같게 받습니다(`PI_SUBAGENT_CHILD=1`, `PI_TEAM_*`).
- 호스트는 어떤 경우에도 pi 턴을 시작하거나 외부 모델을 부르지 않아야 합니다. 세 겹으로 막습니다.
  1. 호스트 세션의 모델은 네트워크를 쓰지 않고 항상 오류를 돌려주는 로컬 모델입니다. pi-team의 가상 모델(`team/<preset>.<role>`)은 역할의 실제 모델로 요청을 보내므로 호스트에서 쓰지 않습니다.
  2. 호스트 안의 확장(특히 pi-team 구성원 확장)은 턴을 시작하는 대신 브리지 이벤트를 보냅니다(4.7절 pi-team 변경 ③).
  3. 구현 단계의 합격 시험으로, 네트워크를 막은 호스트에서 우편·제어·checkpoint를 모두 일으켜도 provider 호출이 0회이고 `status.json`·`result.md`가 턴 때문에 바뀌지 않는지 확인합니다.
- `agy acp`는 호스트와 같은 프로세스 그룹에 둡니다. pi-team이 구성원을 끝낼 때 프로세스 그룹 전체에 신호를 보내므로 `agy`와 MCP 중계도 함께 끝납니다. 호스트가 비정상 종료하면 `agy`의 stdin이 닫힙니다. 유휴 상태의 `agy acp`는 이때 바로 끝남습니다(3.4절). 턴 중에도 끝나는지는 P0에서 확인하고, 안 끝나면 호스트에 부모 프로세스 감시를 둡니다.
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
- `runToolCall`과 `agent.beforeToolCall`은 공개 export이지만 「세션 밖에서 도구를 실행하는 API」로 문서화된 것은 아닙니다. pi가 바뀌면 깨질 수 있으므로, 구현에 pi 버전 범위를 확인하는 시험을 둡니다. pi에 공식 API(예: 세션의 도구 실행 메서드)를 요청하는 것도 후속 과제로 둡니다.

### 4.3 MCP 전송 방식과 인증

**선택지**

| | stdio 중계 + 유닉스 소켓 | loopback HTTP |
|---|---|---|
| agy 지원 | stdio는 실측으로 확인 | `mcpCapabilities.http`만 선언, 실호출 미확인 |
| 접속 제한 | 소켓을 run별 `0700` 폴더에 둠. 같은 사용자만 접속 가능 | 같은 호스트의 모든 프로세스가 포트에 접속할 수 있어 토큰이 필수 |
| 추가 프로세스 | `agy`가 띄우는 작은 중계 프로세스 1개 | 없음 |
| Windows | 이름 있는 파이프로 바꿔야 함(지금 범위 밖) | 그대로 동작 |

**결정(제안): stdio 중계 + 유닉스 소켓.**

- MCP 서버 이름은 run마다 격치지 않게 정합니다(예: `pi_bridge_<난수 6자리>`). 작업 폴더나 플러그인의 MCP 설정이 같은 이름을 쓰면 승인 정책이 다른 서버를 브리지 서버로 오인할 수 있기 때문입니다. 이름이 겹칠 때 `agy`가 어떻게 동작하는지는 미확인입니다.
- `session/new`의 `mcpServers`에 `{ name: <서버 이름>, command: <node>, args: [<중계 스크립트>], env: [{ name: "PI_ACP_BRIDGE_SOCKET", value: <소켓 경로> }, { name: "PI_ACP_BRIDGE_TOKEN", value: <토큰> }] }`을 넣습니다.
- 중계는 stdin/stdout의 MCP JSON-RPC를 소켓으로 그대로 옮기고, 첫 메시지로 토큰을 보냅니다. 호스트는 토큰이 맞지 않으면 연결을 끊습니다.
- 토큰은 호스트 프로세스마다 새로 만들고 파일에 쓰지 않습니다. 소켓 권한이 1차 방어이고, 토큰은 소켓 경로가 재사용되거나 권한 설정이 잘못된 경우를 막는 2차 방어입니다.
- 토큰은 `agy`의 세션 기록에 `mcpServers`의 일부로 남을 수 있습니다. 호스트가 끝나면 그 토큰은 쓸모가 없으므로 위험은 작지만, 재개 때 `mcpServers` 값이 달라도 되는지(3.1절 미확인)는 사전 실측에서 확인합니다.
- HTTP는 `agy`의 HTTP MCP를 실측한 뒤 선택지로 다시 검토합니다.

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
2. 읽기 전용 정책이면, `annotations.readOnlyHint === true`이거나 호출자가 명시적으로 허용한 도구(예: 팀 우편, 교훈 기록)만 허용합니다.
3. 나머지는 허용합니다. 노출 목록 자체가 역할 정책을 반영하기 때문입니다.
4. 같은 검사를 MCP `tools/call`을 받을 때 한 번 더 합니다. 승인 요청 없이 호출이 오는 경우(사용자의 `agy` 설정에 허용 규칙이 있는 경우 등)에도 정책이 적용되게 하려는 것입니다.

**`agy` 자체 도구(파일 편집, 터미널 등)**

ACP의 `toolCall.kind`(`read`, `edit`, `delete`, `move`, `search`, `execute`, `think`, `fetch`, `switch_mode`, `other`)로 판단합니다.

| 정책 | 허용 | 거부 |
|---|---|---|
| 읽기 전용 | `read`, `search`, `think`, `fetch` | `edit`, `delete`, `move`, `execute`, `switch_mode`, `other` |
| 쓰기 가능 | `read`, `search`, `think`, `fetch`, `edit`, `move`, `delete`, `execute` | `switch_mode`, `other` |

- 읽기 전용 정책에서는 모드를 `plan`으로 두고, 동시에 위 표대로 쓰기를 거부합니다. `plan`은 격리가 아니므로 모드에 기대지 않고 승인 거부로 막습니다.
- 읽기 전용 정책에도 쓸 수 있는 폴더를 `policy.writableDirs`로 줄 수 있습니다. pi-team의 읽기 전용 역할이 보고서 폴더에 파일을 쓰는 경우가 이것입니다. `edit` 요청의 대상 경로(ACP `toolCall.locations`)가 모두 그 폴더 안에 있을 때만 허용합니다. 실제 경로로 풀어 링크를 따라 밖으로 나가는 경우를 막습니다. `agy`가 편집 요청에 경로를 넣어 보내는지는 미확인이고, 경로를 알 수 없으면 거부합니다.
- `--include-default-customizations`(기본 true)가 사용자 전역 rules·플러그인·허용 규칙을 불러오는지, `--sandbox`가 어떤 제한을 거는지는 미확인입니다. P0에서 확인한 뒤 읽기 전용 run에 쓸지 정합니다.
- 그래도 사용자의 `agy` 설정에 있는 명시적 허용 규칙은 모드보다 앞선다고 문서에 적혀 있습니다. 그런 규칙이 ACP에서도 승인 요청을 건너뛰게 하는지는 미확인입니다. 그래서 읽기 전용 run은 시작 전과 끝난 뒤 cwd의 `git status --porcelain`을 비교해, 바뀐 파일이 있으면 결과에 경고로 붙입니다. 이 검사는 호출자가 켜는 선택 기능입니다.
- `agy` 자체 도구의 승인 요청 형식(`kind` 값이 실제로 오는지 등)은 미확인입니다. 사전 실측에서 확인하고, 형식이 다르면 이 표를 고칩니다.

**질문(elicitation)**

`agy`는 사용자에게 묻는 요청을 ACP elicitation으로 보낼 수 있다고 문서에 적혀 있습니다(형식 미확인). 헤드리스 run에는 바로 답할 사람이 없으므로, 첫 버전은 질문을 이벤트로 호출자에게 알리고 거절로 답합니다. 호출자가 팀장에게 묻고 답을 받아 오는 기능은 후속 과제입니다. 구성원이 팀장에게 물을 일은 `team_send`(`kind: question`)로 하도록 시스템 프롬프트에 안내합니다.

### 4.5 steer, 중단, 재개

**상태**

```
starting ──session/new 성공──▶ idle ──prompt──▶ running ──request_permission·질문──▶ awaiting_answer
   │                            ▲                │  ▲                                   │
   │                            │                │  └──────────── 답 보냄 ──────────────┘
   │                            └── 첫 prompt 응답(end_turn, cancelled, …) ◀──────────┘
   └──────────── 어느 상태에서든 agy 프로세스 종료·오류 ──▶ ended(failed)
```

**규칙**

1. **세션 ID 기록:** `session/new`(또는 `resume`·`load`)가 성공하면 바로 `agy` 세션 ID를 기록합니다. 정상 종료한 run도 나중에 이어서 맡길 수 있어야 하기 때문입니다.
2. **steer**(실행 중 지시): `starting`이면 대기열에 넣고, 첫 prompt를 보낸 뒤 처리합니다. `running`이면 같은 세션에 `session/prompt`를 보냅니다. `awaiting_answer`이면 대기열에 넣고, 승인·질문에 답한 직후 순서대로 보냅니다. 승인은 정책으로 바로 답하므로 대기는 보통 짧습니다.
3. `-32603`(승인·질문 대기)으로 거부되면 대기열 맨 앞에 다시 넣고, 다음 답 뒤에 보냅니다. 같은 steer는 세 번까지만 다시 보내고, 그래도 거부되면 follow-up으로 돌립니다. 다시 보낼 steer가 남아 있는데 턴이 끝나면, 그 steer도 follow-up으로 돌립니다.
4. **턴 종료 판정:** 턴의 끝은 그 턴을 시작한 첫 `session/prompt`의 응답으로 판정합니다. steer로 보낸 `session/prompt`가 따로 응답하는지, 그 응답에 usage가 겹쳐 오는지는 미확인입니다(P0). 확인 전에는 usage를 prompt 응답마다 따로 기록하고, 합계는 첫 prompt 응답의 값만 더합니다. 실측 결과에 맞춰 이 규칙을 고칩니다.
5. 승인 대기가 아닌데 실행 중 `session/prompt`가 steer로 동작하지 않는 것으로 드러나면(미확인), steer를 모두 follow-up으로 처리합니다.
6. **follow-up**(턴이 끝난 뒤 지시): 대기열에 두었다가 턴이 끝난 뒤 새 prompt로 보냅니다. 여러 개면 한 prompt로 합치지 않고 차례로 보냅니다.
7. **interrupt**: 답하지 않은 승인 요청이 있으면 먼저 `{"outcome":{"outcome":"cancelled"}}`로 답하고, `session/cancel` 알림을 보냅니다. prompt 응답이 `cancelled`로 오면 run을 `paused`로 끝냅니다. 남은 steer와 follow-up은 버리고 그 사실을 기록합니다.
8. **stop**: interrupt와 같게 취소한 뒤 `session/close`를 보내고 `agy` 프로세스를 끝냅니다. 정해진 시간 안에 끝나지 않으면 프로세스를 강제로 끝냅니다.
9. **agy 비정상 종료:** prompt 응답 전에 `agy` 프로세스가 끝나면 run을 `failed`로 끝내고, 마지막까지 받은 메시지와 세션 ID를 남깁니다. 세션 ID가 있으면 resume으로 이어 갈 수 있습니다.
10. **resume**(pi-team `member_resume`): 새 호스트가 새 `agy acp`를 띄우고 기록해 둔 세션 ID로 `session/resume`을 보낸 뒤 새 prompt를 보냅니다. `resume`이 실패하면 `session/load`로 다시 시도합니다. 둘 다 실패하면 새 세션에서 이전 결과(`result.md`)를 붙여 다시 시작하고, 그 사실을 결과에 적습니다.

### 4.6 pi-team 연동 계약

**역할 분담**

| 누가 | 하는 일 |
|---|---|
| pi-team 팀장 쪽 | 브리지가 있는지 확인(5.2절 `hello`)하고, 없으면 `agy` 역할을 끕니다. `member_run(role: agy)`이면 run 폴더를 만들고 pi 구성원 대신 브리지 호스트를 띄웁니다. 제어·전달·대기·뷰어는 지금 코드를 그대로 씁니다. |
| pi-team 구성원 쪽(호스트 안) | 역할을 가상 모델 ID가 아니라 `spec.json`(또는 런처가 넘긴 환경 변수)에서 읽습니다. run 폴더의 `brief.md`, `spec.json`, 역할 정의를 읽어 `run.start` 이벤트를 보냅니다. 브리지 이벤트를 받아 `status.json`, `live.json`, `result.md`를 씁니다. `control/` 파일, 도착한 팀 우편, 제한 시간 전 checkpoint를 pi 턴 대신 `run.control` 이벤트(steer·follow-up·interrupt·stop)로 바꿉니다. |
| pi-acp-bridge | ACP 세션, 승인, 도구 게이트웨이, 이벤트 로그, 대화의 pi 세션 형식 기록을 맡습니다. pi-team의 파일 형식은 모릅니다. |

**run 폴더 파일**

| 파일 | 쓰는 쪽 | agy 구성원에서의 내용 |
|---|---|---|
| `spec.json`, `brief.md`, `system.md` | 팀장 쪽 런처 | 지금과 같음. `system.md`는 `agy`에 추가 시스템 프롬프트로 넘깁니다(`systemPrompt.append`, 동작 미확인. 안 되면 brief 앞에 붙임). |
| `status.json` | 호스트 안 pi-team 구성원 확장. `starting`, `lost`, 강제 종료 뒤 상태는 지금처럼 팀장 쪽 | `state`는 지금 값을 그대로 씁니다. `usage`는 ACP usage를 옮기고 `cost`는 0입니다(구독이라 금액이 없음). `sessionFile`은 브리지가 기록한 pi 형식 세션 파일입니다. `attention`은 도구 호출이 오래 갱신되지 않을 때 기록합니다. |
| `live.json` | 같음 | `agent_message_chunk`와 진행 중인 도구 호출을 지금 형식으로 옮깁니다. |
| `result.md` | 같음 | 마지막 턴에서 `agy`가 보낸 메시지입니다. |
| `acp-events.jsonl` | 브리지 | ACP 송수신 기록(긴 내용은 줄임). 문제를 조사할 때 씁니다. 토큰과 환경 변수 값은 남기지 않습니다. |

**뷰어와 통계용 세션 파일**

뷰어는 구성원 세션 JSONL을 읽으므로, 브리지는 `agy`의 대화를 pi 세션 형식(user 메시지, assistant 메시지의 text·toolCall, toolResult, usage)으로 호스트의 SessionManager에 기록합니다. 그러면 pi-team 뷰어, 비용 집계, 회고 도구가 큰 변경 없이 `agy` 구성원을 읽습니다. assistant 메시지의 `provider`·`model`은 `acp:agy`와 `agy`가 알려 준 모델 이름으로 적어, pi 모델의 기록과 구분합니다. pi-team은 팀의 `sessions/` 폴더 안에 있는 세션 파일만 인정하므로, 파일 경로는 pi-team이 그 폴더 안에서 정해 `run.start`의 `sessionFile`로 넘깁니다. 브리지는 경로를 스스로 정하지 않습니다.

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

1. 도구에 `annotations`를 정확히 붙입니다. 없으면 MCP 기본값(읽기 전용 아님, 파괴적일 수 있음, 외부 접근)으로 취급되어 읽기 전용 정책에서 거부됩니다.
2. `ctx.hasUI === false`와 `PI_SUBAGENT_CHILD=1`에서도 도구가 동작합니다. 사람에게 물어야 하는 경우에는 기다리지 말고 설명이 담긴 오류를 돌려줍니다.
3. 도구가 `ctx.model`에 기대지 않습니다(호스트에는 실제 모델이 없습니다).
4. 도구 안에서 `ctx.executeTool()`을 부르지 않습니다. 부른다면 그 도구는 노출 대상이 될 수 없습니다.
5. 결과는 text content로 돌려줍니다. 이미지는 MCP image content로 옮기지만, 그 밖의 형식은 텍스트로 바꿉니다.

**변경 요청 목록(설계 승인 뒤 각 저장소 관리자에게 요청)**

| 저장소 | 변경 |
|---|---|
| pi-team | ① preset 역할에 실행 백엔드 필드(예: `runtime: "acp:agy"`)와 `agy` 모델·추론 강도 표기를 더하고, 기본 preset에 `agy` 역할을 추가합니다. ② `runtime/` 아래에 acp 백엔드를 두고 `runtime/index.ts` 경계를 지킵니다(런처 분기, 호스트 실행, 구성원 확장의 agy 모드). ③ 호스트 안의 구성원 확장은 가상 모델 검사(`teamMember`의 `session_start`) 대신 `spec.json`에서 역할을 읽고, pi 턴을 시작하는 세 경로(우편의 `triggerTurn`, 제어 파일의 steer·follow-up, checkpoint)를 `run.control`로 바꾸며, `agent_settled`에서 `result.md`·상태를 쓰는 대신 브리지의 `end` 이벤트로 씁니다. 역할을 모델 ID에서 읽는 도구 가드(`memberToolGuard`)도 같은 값을 쓰게 합니다. ④ `team_send`, `team_inbox`, `team_wait`, `team_peers`에 `annotations`를 붙입니다. ⑤ 브리지가 없으면 `agy` 역할을 숨기고 이유를 보여 줍니다. ⑥ `member_status`·보드에 `agy` 구성원의 토큰과 할당량 정보를 보여 줍니다(4.8절). |
| pi-autolearn | ① `lesson_search`에 `readOnlyHint: true, openWorldHint: false`, `lesson_record`에 `readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false`를 붙입니다(`delete`·`replace`가 있으므로 파괴적으로 표시). ② `hasUI=false`이고 vault가 정해지지 않은 경우, 도구가 설명이 담긴 오류를 돌려주는지 확인합니다. 프로젝트 판정은 `ctx.cwd`를 쓰므로 호스트 cwd가 구성원 cwd이면 바뀔 것이 없습니다. |
| pi-mailbox | 구성원에게 필요하지 않습니다. pi-mailbox는 자식 세션에서 동작하지 않고, 구성원 우편은 pi-team이 맡습니다. 메인 세션의 일관성을 위해 `annotations`만 붙이기를 권합니다(선택). |
| pi-quota-panel, pi-term-overlay, pi-power-mode | 변경 없음. UI 기능이라 노출하지 않습니다. |

### 4.8 할당량

**보이기**

1. run마다 ACP usage(입력·출력·캐시·추론 토큰)를 턴 단위로 합산해 `status.json`의 `usage`와 이벤트 로그에 남깁니다.
2. run 시작 전과 끝난 뒤에 `agy usage --json`을 실행해 주간 잔여 비율과 재설정 시각을 기록하고, 그 차이를 run 결과의 한 줄 요약에 붙입니다. 이 명령은 프롬프트를 보내지 않습니다. 계정 전체 수치이므로 동시에 다른 `agy` 사용이 있으면 차이가 부풀 수 있다고 함께 적습니다.
   - 주의: 이 명령이 백그라운드 업데이트를 띄운 일이 있습니다(3.4절). run마다 부르면 실행 중에 `agy` 버전이 바뀔 수 있으므로, 호출은 일정 간격(예: 10분)에 한 번으로 제한하고 결과를 공유합니다. 간격과 호출 여부는 Q4에서 함께 정합니다. run마다 `initialize`의 `agentInfo.version`을 기록해 버전이 바뀐 것을 알아볼 수 있게 합니다.
3. pi-team의 `member_status`와 보드에 `agy` 구성원의 토큰 합계와 최근 잔여 비율을 보여 줍니다.

**제한(사용자 결정 필요)**

아래 값은 사용자가 정하지 않은 조건이므로 설계에서 기본값을 정하지 않고 질문으로 남깁니다(8절 Q4).

- 동시에 실행할 `agy` 구성원 수(pi-team 역할의 `max`로 표현)
- 주간 잔여 비율이 얼마 아래로 내려가면 새 `agy` run을 거부할지
- run 하나의 토큰 상한(넘으면 interrupt)을 둘지
- 기본 추론 강도(`low`, `medium`, `high`, `xhigh`)

### 4.9 메모리와 성능

**agy 구성원 하나의 자원(실측, 프롬프트 없이)**

| 프로세스 | 메모리(RSS) | 시작 시간 | 비고 |
|---|---:|---:|---|
| 헤드리스 호스트(역할 수준 확장) | 약 370 MiB | 약 2.5초 | 부록 A. 임시 프로필이라 확장 컴파일 캐시가 없는 조건입니다. |
| `agy acp`(세션 하나, 유휴) | 약 250 MiB | `initialize` 0.1초, `session/new` 약 2.3초 | 턴 실행 중의 최대치는 미확인입니다. |
| MCP 중계(Node 스크립트) | 약 50 MiB | 수십 ms | `socat`을 쓰면 수 MiB로 줄일 수 있지만 모든 호스트에 있지는 않습니다. |
| 합계 | 약 670 MiB | 첫 prompt까지 약 5초 | |

- 비교 기준: 같은 호스트에서 오래 돌고 있는 pi 프로세스들의 RSS는 약 140~340 MiB였습니다. 그러므로 agy 구성원 하나는 pi 구성원 하나보다 메모리를 대략 두 배, 300~500 MiB 더 씁니다.
- 늘어난 몫의 대부분은 `agy` 프로세스 자체입니다. 팀장 프로세스에서 ACP를 돌리는 A안도 `agy` 프로세스는 똑같이 필요하므로, C안을 골라서 더 드는 비용은 호스트 몫(약 370 MiB, 2.5초)입니다. 다만 호스트는 pi 구성원 프로세스 자리를 대신하므로, 「pi 구성원 대신 agy 구성원」으로 보면 늘어나는 것은 `agy`와 중계뿐입니다.
- pi-team의 `status.json` `maxRssKB`는 역할과 관계없이 거의 같은 값(약 600~780 MiB)으로 기록되어 있어, 부모 프로세스의 최대치가 섞였을 가능성이 있습니다. 비교 기준으로 쓰지 않았습니다(미확인).

**성능에 주는 영향**

1. **팀장 세션:** 영향이 거의 없습니다. 팀장 쪽은 지금처럼 run 폴더 파일만 감시하고, ACP 통신과 도구 실행은 모두 호스트 프로세스에서 일어납니다.
2. **시작 지연:** 첫 prompt까지 약 5초입니다. `agy` 한 턴이 보통 수십 초 이상 걸리므로 작업 전체 시간에서 차지하는 몫은 작습니다. 필요하면 호스트가 확장을 불러오는 동안 `agy acp`를 먼저 띄우고 `initialize`를 끝내 두어 조금 줄일 수 있습니다.
3. **도구 호출 지연:** 중계와 유닉스 소켓을 한 번 거치고, 도구는 호스트 안에서 바로 실행합니다. 추가 지연은 1 ms 수준으로 예상하며, 도구 자체의 실행 시간과 `agy`의 추론 시간에 비하면 무시할 만합니다(구현 뒤 측정).
4. **CPU:** 호스트와 중계는 대부분 유휴 상태입니다. `live.json`은 pi 구성원과 같은 간격(150 ms 이하로 한 번)으로만 씁니다. `agy`의 CPU 사용은 미확인입니다.
5. **동시 실행:** 구성원 하나가 약 0.7 GB이므로 메모리가 상한을 정합니다. 예를 들어 동시에 3명이면 약 2 GB, 10명이면 약 7 GB입니다. pi-team의 호스트 전체 구성원 상한(기본 20)만으로는 메모리를 보호하지 못하므로, `agy` 역할의 동시 실행 수(`max`)를 따로 둡니다. 값은 할당량과 함께 Q4에서 정합니다.

**줄이는 방법**

- 호스트는 역할이 지정한 확장만 불러옵니다(사용자 확장 전체는 약 500 MiB, 3.5초).
- `socat`이 있으면 중계로 쓰고, 없으면 Node 중계를 씁니다. `agy`의 HTTP MCP를 실측한 뒤에는 loopback HTTP로 중계를 없애는 방법도 있습니다.
- 여러 구성원이 `agy acp` 프로세스 하나를 같이 쓰면 구성원마다 약 200 MiB를 아낄 수 있습니다. 하지만 구성원끼리 수명과 장애가 묶이고 run 폴더 원칙과 어긋나므로 첫 버전에서는 하지 않습니다.
- `--process-per-session`은 세션마다 작업 프로세스를 더 띄우므로 쓰지 않습니다.

**미확인(P0·P3에서 측정)**

- 턴 실행 중과 도구를 여러 번 부른 뒤의 `agy` 최대 메모리, `session/load`로 긴 기록을 재생할 때의 메모리
- 확장 컴파일 캐시가 있는 실제 환경에서 호스트의 시작 시간과 메모리, 몇 시간 실행한 뒤의 메모리

## 5. 공개 계약 (`pi.events`)

### 5.1 공통 규칙

- 이벤트 이름은 `pi-acp-bridge:<주제>:v<주 버전>` 형식입니다. 데이터에도 `version` 필드(정수, 주 버전)를 넣습니다.
- 요청에 답이 필요한 이벤트는 pi-team이 이미 쓰는 방식처럼, 보내는 쪽이 넘긴 객체의 `reply` 필드를 받는 쪽이 채웁니다. `pi.events.emit`은 Node `EventEmitter`로 처리기를 동기로 시작하지만 처리기의 Promise는 기다리지 않습니다. 그래서 받는 쪽은 첫 `await` 전에 `reply`를 채워야 하고, 오래 걸리는 결과는 `run:update` 이벤트로 따로 알립니다.
- 받는 쪽은 `version`이 자기가 아는 값과 다르면 처리하지 않고, `reply`가 있으면 `{ error: "version", supported: [1] }`을 넣습니다. 보내는 쪽은 `reply`가 비어 있으면 브리지가 없다고 판단합니다.
- 주 버전 안에서는 필드를 더하기만 하고, 빼거나 뜻을 바꾸면 주 버전을 올립니다.

### 5.2 `pi-acp-bridge:hello:v1`

팀장 쪽 pi-team이 브리지가 있는지, 어떤 에이전트를 쓸 수 있는지 확인합니다.

```ts
// 보내는 쪽이 만드는 객체
{ version: 1, reply?: {
    version: 1,
    bridgeVersion: string,                 // 패키지 버전
    agents: { id: "agy"; available: boolean; agentVersion?: string; reason?: string }[],
    hostCommand: string[],                 // 헤드리스 호스트 실행 명령(node와 스크립트 경로)
} }
```

- `available`은 `agy` 실행 파일이 있는지와 `agy --version`이 성공하는지로만 판단합니다. 로그인 여부는 run 시작 때 드러납니다.
- 보내는 시점: 확장을 불러오는 순서는 정해져 있지 않으므로, 확장 로드 중에는 보내지 않습니다. pi-team은 `session_start` 처리가 끝난 뒤 처음 역할 목록을 만들거나 `agy` 역할을 실행할 때 보내고, 결과를 세션 동안 기억합니다. `/reload` 뒤에는 다시 보냅니다.

### 5.3 `pi-acp-bridge:run:start:v1` (호스트 안)

```ts
{
  version: 1,
  runId: string,                 // 호출자가 정한 ID
  agent: "agy",
  cwd: string,
  prompt: string,                // brief
  systemPromptAppend?: string,
  model?: string,                // 예: agy 모델 ID
  effort?: "low" | "medium" | "high" | "xhigh",
  policy: {
    readOnly: boolean,
    exposeTools: string[],       // 노출할 pi 도구
    alwaysAllowTools?: string[], // 읽기 전용이어도 허용할 도구(팀 우편, 교훈 기록 등)
    writableDirs?: string[],     // 읽기 전용이어도 agy가 파일을 쓸 수 있는 폴더(보고서 폴더 등)
    allowOtherMcp?: { server: string; tools?: string[] }[], // 브리지 밖 MCP 서버 허용
    agentToolKinds?: { allow?: string[]; deny?: string[] }, // 4.4절 표를 바꿀 때
    checkWorktreeUnchanged?: boolean,
  },
  logDir: string,                // acp-events.jsonl을 쓸 폴더
  sessionFile?: string,          // pi 형식 대화 기록을 쓸 파일
  resume?: { agentSessionId: string },
  reply?: { accepted: true } | { error: string },
}
```

### 5.4 `pi-acp-bridge:run:control:v1` (호스트 안)

```ts
{ version: 1, runId: string, action: "steer" | "followUp" | "interrupt" | "stop", text?: string,
  reply?: { queued: boolean } | { error: string } }
```

### 5.5 `pi-acp-bridge:run:update:v1` (브리지가 보냄)

```ts
{ version: 1, runId: string, at: number } & (
  | { type: "state"; state: "starting" | "running" | "awaiting_answer" | "idle" | "ended" }
  | { type: "session"; agentSessionId: string; agentVersion: string }  // session/new·resume·load 직후
  | { type: "message"; text: string; final: boolean }          // agent_message_chunk 묶음
  | { type: "thought"; text: string }
  | { type: "tool"; callId: string; title: string; kind?: string; status: string; output?: string }
  | { type: "permission"; callId: string; decision: "allow" | "reject"; reason: string }
  | { type: "question"; text: string; answered: false }
  | { type: "usage"; turn: Usage; total: Usage }
  | { type: "quota"; remainingFraction?: number; resetAt?: string; when: "before" | "after" }
  | { type: "end"; stopReason: "end_turn" | "cancelled" | "max_tokens" | "max_turn_requests" | "refusal" | "error";
      agentSessionId?: string; result: string; error?: string }
)
```

## 6. 보안과 공개 저장소 규칙

- 이 저장소에는 토큰, OAuth 파일 내용, 계정 정보, 사용량 수치, 내부 호스트 이름, 개인 경로를 커밋하지 않습니다. 예시는 자리표시자로 적습니다.
- 브리지는 `agy`의 자격 증명 파일을 읽지 않습니다. 환경 변수도 호출자가 넘긴 것 외에 추가하지 않습니다.
- 이벤트 로그와 세션 기록에는 MCP 중계 토큰과 환경 변수 값을 남기지 않습니다.
- 커밋 전마다 `git diff --cached`와 추적 파일 전체에서 위 항목을 검색하고, 비밀 검사 도구(gitleaks 등)를 돌립니다.

## 7. 단계 계획

| 단계 | 내용 | 할당량 사용 |
|---|---|---|
| P0 사전 실측 | 8절 Q5의 미확인 사항을 확인합니다. | 사용자가 승인한 횟수만큼 |
| P1 브리지 핵심 | ACP 클라이언트, 상태 기계, 승인 정책, 이벤트 로그. 가짜 ACP 에이전트(시험용 스크립트)로 시험합니다. | 없음 |
| P2 게이트웨이·호스트 | 헤드리스 호스트, `runToolCall` 실행, MCP 중계와 소켓, pi 형식 세션 기록. 가짜 에이전트와 실제 pi 확장(교훈 도구)으로 시험합니다. | 없음 |
| P3 실제 agy 시험 | 짧은 작업 몇 개로 도구 호출, steer, interrupt, resume을 확인합니다. | 사용자가 승인한 횟수만큼 |
| P4 pi-team 연동 | 변경 요청을 pi-team 저장소 관리자에게 보내고, 연동 시험을 함께 합니다. | 사용자가 승인한 횟수만큼 |
| P5 다른 확장 | pi-autolearn 등의 annotations 변경 요청 | 없음 |

## 8. 사용자 결정이 필요한 항목

- **Q1. 실행 구조:** 4.1절의 C(구성원마다 헤드리스 호스트)로 정할까요? 이 경우 브리지가 「헤드리스 호스트」를 세 번째 책임으로 맡습니다.
- **Q2. MCP 전송:** stdio 중계 + 유닉스 소켓으로 시작하고, HTTP는 실측 뒤에 검토할까요?
- **Q3. 노출 규약:** 호출자 허용 목록(역할 정의)으로 정하고, 확장의 자기 신고 이벤트는 두지 않을까요?
- **Q4. 할당량과 자원 제한:** 동시 실행 수(4.9절의 메모리 고려 포함), 새 run을 거부할 주간 잔여 비율, run별 토큰 상한, 기본 추론 강도를 정해 주세요. 정하지 않으면 제한 없이 보이기만 합니다.
- **Q5. 사전 실측(P0) 프롬프트 횟수:** 아래 항목을 가장 낮은 추론 강도로 확인하려면, 한 프롬프트에 여러 항목을 묶어도 8~10회가 필요합니다. 사용자 `agy` 설정은 바꾸지 않고 임시 작업 폴더의 설정만 씁니다.
  1. 승인 대기가 아닐 때 실행 중 `session/prompt`가 steer로 들어가는가, 그 prompt가 따로 응답하는가, usage가 겹치는가
  2. `agy` 자체 도구(편집, 터미널)의 승인 요청 형식(`kind`, `rawInput`, `locations`)과 거부 응답 뒤의 동작
  3. 작업 폴더 설정의 허용 규칙이 ACP에서 승인 요청을 건너뛰게 하는가, `--include-default-customizations=false`와 `--sandbox`가 무엇을 바꾸는가
  4. `plan` 모드에서 쓰기 도구를 쓰려고 할 때의 동작
  5. 재개 때 `mcpServers`의 환경 변수 값이 달라도 되는가
  6. `systemPrompt.append`로 추가 지시가 들어가는가
  7. elicitation의 형식
  8. 턴 진행 중 stdin이 닫히면 `agy`가 끝나는가(호스트 비정상 종료 대비)
- **Q6. pi 세션 형식 기록:** 뷰어와 통계를 위해 `agy` 대화를 pi 세션 형식으로 기록할까요? 하지 않으면 뷰어에는 상태와 결과만 보입니다.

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
