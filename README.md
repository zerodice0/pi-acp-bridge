# pi-acp-bridge

> 이 패키지는 [pi-subagents](https://www.npmjs.com/package/pi-subagents)와 별개의 패키지입니다. 그리고 pi를 ACP 에이전트로 노출하는 [`pi-acp`](https://github.com/svkozak/pi-acp) 계열 패키지와는 방향이 반대입니다: pi-acp-bridge는 pi가 ACP **클라이언트**가 되어 외부 ACP 에이전트를 부립니다.

`pi-acp-bridge`는 [pi](https://pi.dev) 확장입니다. Antigravity CLI(`agy`) 같은 [ACP](https://agentclientprotocol.com) 에이전트를 pi의 **하위 에이전트**로 실행하고, 허용된 pi 도구를 MCP로 그 에이전트에 제공합니다.

> **상태: P2까지 구현했습니다.** 공유 브로커, 헤드리스 pi 호스트, 도구 게이트웨이, MCP 중계, pi 세션 기록과 `pi.events` 연동을 사용할 수 있습니다. pi-team 연동은 후속 단계입니다. 전체 설계는 [docs/DESIGN.md](docs/DESIGN.md)에 있습니다.

## 맡는 일

1. **ACP 실행기:** 호스트마다 `agy acp` 하나를 가진 공유 브로커를 필요할 때 자동으로 띄우고, 하위 에이전트마다 세션을 하나씩 엽니다. 사용하지 않으면 브로커는 스스로 끝납니다. 세션 생성(작업 폴더, MCP 서버), 프롬프트, 실행 중 steer, 취소, 세션 불러오기·재개, 모드 변경, 승인 요청 응답, 사용량 기록과 이벤트 로그를 맡습니다. 구조는 ACP 범용이지만, 처음에는 `agy`만 지원합니다.
2. **도구 게이트웨이:** 허용된 pi 도구를 MCP 서버로 외부 에이전트에 제공합니다. 도구는 하위 에이전트마다 띄우는, 모델을 부르지 않는 pi 프로세스에서 그 에이전트의 작업 폴더와 신원으로 실행합니다. 역할이 정한 노출 목록과 정책으로 승인 요청에 자동으로 답합니다.

`agy`는 작업 폴더 안의 파일 편집을 승인 요청 없이 적용하므로, 첫 버전의 `agy` 하위 에이전트는 언제나 작업 폴더를 고칠 수 있습니다. 읽기 전용 실행은 지원하지 않습니다.
3. **공개 계약:** 다른 확장과는 `pi.events`로만 통신합니다. 이벤트 데이터에는 버전 필드가 있어 버전 불일치를 감지합니다. 다른 pi 확장은 이 패키지를 import하지 않습니다.

특정 확장(pi-team, pi-autolearn, pi-mailbox 등)의 기능은 이 패키지에 넣지 않습니다. 각 확장이 맞출 규약은 [설계 문서](docs/DESIGN.md)에 있습니다.

## 모델 provider가 아니라 하위 에이전트입니다

이 확장은 `agy`를 pi 모델 provider로 등록하지 않습니다. 헤드리스 호스트는 네트워크를 쓰지 않고 오류를 반환하는 로컬 모델만 등록합니다. `agy`는 자기 에이전트 루프를 그대로 실행하는 하위 에이전트로 동작하고, pi는 그 에이전트에게 작업을 맡기고 결과를 받습니다.

- `agy` 하네스를 수정하거나 우회하지 않습니다. 사용자가 설치하고 로그인한 공식 `agy` 실행 파일을 지원되는 인터페이스(`agy acp`)로 실행합니다.
- Antigravity의 OAuth 토큰이나 자격 증명을 읽거나 직접 쓰지 않습니다. 인증은 `agy`가 스스로 처리합니다.
- [Google Antigravity 추가 약관](https://antigravity.google/terms/)은 자격 증명을 외부 도구에서 직접 쓰는 것과 하네스를 외부 에이전트 루프의 raw model proxy로 쓰는 것을 금지하고, 수정하지 않은 하네스를 ACP·헤드리스·MCP로 실행하거나 다른 하네스의 도구·하위 에이전트로 부르는 것을 허용합니다. 이 패키지는 허용된 방식만 씁니다. 약관은 바뀔 수 있으므로 사용 전에 직접 확인하세요.

## 쓰기 전에 알아 둘 점

아래는 2026-12-09 기준으로 [Antigravity 추가 약관](https://antigravity.google/terms/), [모델 문서](https://antigravity.google/docs/models.md), [플랜 문서](https://antigravity.google/docs/plans.md)를 읽고 정리한 내용입니다. 약관과 문서는 바뀔 수 있으니 직접 확인하세요.

- **데이터:** Antigravity 약관상 Google은 대화 내용을 기록해 서비스 개선과 학습에 쓰고, 사람이 검토할 수도 있습니다. `agy`에게 맡긴 지시, 저장소 코드, MCP로 넘긴 pi 도구의 결과도 여기에 들어갑니다. 원하지 않으면 Antigravity 설정에서 데이터 사용을 끄세요.
- **유료 크레딧:** 유료 플랜에서 AI Credit Overages가 Always이면, 자동으로 도는 하위 에이전트가 기본 할당량을 다 쓴 뒤 유료 크레딧을 씁니다. 자동화 전에 Never로 두는 것을 권합니다.
- **공유 범위:** 공유 브로커는 같은 OS 사용자만 쓸 수 있고 네트워크로 열지 않습니다. 개인 이용권을 여러 사람이 나눠 쓰는 것은 약관이 금지합니다.
- **Claude 모델:** `agy`에서 Claude 모델(유료 플랜에서 제공)을 고르면 [Anthropic Commercial Terms](https://www.anthropic.com/legal/commercial-terms)도 함께 적용됩니다.

## 요구 사항

- 브리지에 필요한 API를 제공하는 Node.js용 pi 안정 버전(`>=1.8.0 <2.0.0`)이 필요합니다. pi 1.8.0과 1.9.0에서 가짜 에이전트로 확인했습니다.
- Node.js 22.19 이상과 Linux 또는 macOS가 필요합니다. 브로커는 Koffi를 통해 운영체제의 파일 잠금을 사용합니다. 별도의 `flock` 명령은 필요하지 않습니다.
- 실제 에이전트를 실행하려면 공식 Antigravity CLI(`agy`)를 설치하고 `agy`에서 로그인해야 합니다. 가짜 에이전트로 시험할 때는 필요하지 않습니다.
- `hello`는 현재 실행 파일과 일치하는 버전 기록을 재사용하며, 재사용할 수 없으면 `agy --version`을 실행합니다. 버전 확인 뒤 Linux에서만 OAuth 토큰 파일의 존재 여부와 수정 시각, 브로커가 기록한 마지막 ACP 결과로 로그인 여부를 판단합니다. 파일이 없으면 마지막 ACP 결과가 세션 열기 성공일 때만 로그인한 것으로 봅니다. 인증 실패 기록이 있으면 그 뒤 토큰 파일이 갱신되거나 세션 열기가 성공해야 제한이 풀립니다. 브로커 기록을 읽지 못해도 파일은 확인합니다. API 키 등 OAuth가 아닌 방식은 토큰 파일을 만들지 않을 수 있으므로, 이전 ACP 성공 기록이 없으면 인증했더라도 역할이 숨겨질 수 있습니다. macOS에서는 `hello`가 로그인 여부를 판단하지 않고, 인증 오류는 run을 시작할 때 드러납니다. 브리지는 자격 증명 파일을 열거나 읽지 않으며 키체인도 조회하지 않습니다. 자세한 판정 순서는 [설계 문서](docs/DESIGN.md#52-pi-acp-bridgehellov1)를 참고하세요.

## 설치

`pi install git:github.com/zerodice0/pi-acp-bridge`로 설치합니다. pi 1.8.0과 1.9.0은 `pi install <로컬 경로>`를 실행할 때 경로만 등록하고 npm 의존성은 설치하지 않습니다. 로컬 체크아웃을 사용하려면 그 폴더에서 `npm ci --omit=dev --legacy-peer-deps`로 런타임 의존성을 설치한 뒤(선택 의존성을 생략하지 마세요), 폴더 경로를 `pi install`에 넘깁니다. 호스트는 `hello` 응답의 `hostCommand`로 실행하며, 실행 중인 pi 설치본의 라이브러리를 쓰므로 확장 폴더에 pi를 따로 설치하지 않습니다.

브로커와 도구 게이트웨이는 사용자 홈의 `~/.cache/pi-acp-bridge` 아래에 유닉스 소켓을 만들며, 네트워크 포트를 열지 않습니다. 전체 소켓 경로가 UTF-8 기준으로 Linux에서 107바이트, macOS에서 103바이트를 넘으면 실행을 거절합니다. 운영체제의 경로 필드에서 마지막 1바이트는 종료 문자에 쓰입니다.

## 개발과 시험

```sh
npm ci
npm run typecheck
npm test
npm run test:installed
```

기본 개발 의존성은 pi 1.9.0입니다. 다른 설치본의 CLI만 시험하려면 `npm run test:installed -- /path/to/pi`를 실행합니다. 해당 설치본의 타입과 전체 테스트도 확인하려면 `node_modules`가 들어 있는 폴더를 넘깁니다. 관리형 pi의 `~/.pi/agent/install/releases/<버전>` 폴더는 pi가 업데이트될 때 지워지므로, 예전 버전은 `npm install --prefix /tmp/pi-1.8.0 @earendil-works/pi-coding-agent@1.8.0 @earendil-works/pi-ai@1.8.0 @earendil-works/pi-agent-core@1.8.0`으로 받은 뒤 `npm run test:compat -- /tmp/pi-1.8.0`처럼 실행합니다. 이 명령은 임시 복사본에서 실행하며 저장소의 개발 의존성은 바꾸지 않습니다. 시험은 임시 HOME과 브로커 폴더에서 가짜 에이전트를 실행합니다. 실제 `agy`에 프롬프트를 보내거나 실제 계정의 할당량을 조회하지 않습니다.

`src/broker-client.ts`는 호스트가 세션을 열고 제어하며 알림과 승인 요청을 받는 내부 API입니다. `src/run.ts`는 이 API 위에서 run의 상태와 큐를 관리하고, 세션 소유 정보를 run 폴더에 기록합니다. 이 모듈은 다른 pi 확장에 공개하는 계약이 아닙니다. [pi 세션 예시](test/fixtures/acp-session.example.jsonl)는 가짜 에이전트의 실행 기록에서 경로, ID, 시각을 고정한 파일이며 `SessionManager`로 열 수 있습니다.

## 라이선스

MIT
