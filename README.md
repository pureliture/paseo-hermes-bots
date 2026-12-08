# Hermes Bots

Hermes Bots는 허용된 Hermes 프로필의 canonical `Bot Chat`을 Paseo 네이티브 Agent 대화로 여는 Paseo plugin입니다. plugin은 별도 채팅 UI를 소유하지 않고 Paseo의 기본 Agent timeline과 composer를 사용합니다.

![Hermes Bots 목록과 Bot Chat 시작 화면](assets/bot-chat-start.png)

이 저장소는 첫 GitHub direct-install preview입니다. npm publish나 Registry release 대상이 아니며, 소스 코드는 [MIT 라이선스](LICENSE)로 제공합니다.

## 검증된 범위

이 preview의 검증 범위는 다음으로 제한됩니다.

- macOS
- Paseo `0.19.1` 정확히 한 버전
- 사용자가 소유한 로컬 Paseo daemon 하나
- 텍스트 메시지
- Hermes source revision [`8fc0374447313e276f6b9a2764bfc750190c966a`](https://github.com/NousResearch/hermes-agent/commit/8fc0374447313e276f6b9a2764bfc750190c966a)

다음은 이번 preview에서 검증하지 않았습니다.

- 다른 OS, mobile, Slack 또는 Bot Team 연동
- 여러 daemon 또는 원격 daemon
- compact layout, 12개 bot roster 같은 대규모 UI 상태
- attachment, steer, command, structured output
- production Hermes/Paseo 데이터와 실제 credential

전송 중 Hermes 대화가 바뀌면 결과를 확인할 수 없다고 표시하고 자동 재전송하지 않습니다. Gateway 전송과 대화 확인은 원자적이지 않으므로 이 경우 Hermes에서 결과를 확인하세요.

## 동작 방식

1. daemon 환경 변수 `PASEO_HERMES_BOT_PROFILES`에 명시된 named Hermes profile만 사이드바에 표시합니다.
2. profile을 선택하면 plugin이 해당 profile의 기존 canonical `Bot Chat`을 찾습니다.
3. 이미 대화가 있으면 같은 canonical root에 binding된 Paseo native Agent를 재사용합니다. 없으면 private plugin-data workspace와 Direct Provider session을 준비한 뒤 Paseo native Agent로 import합니다.
4. canonical `Bot Chat`이 아직 없으면 아무 것도 만들지 않고 `missing`을 표시합니다. 사용자가 명시적으로 시작을 선택할 때만 숨은 canonical `Bot Chat`을 하나 만듭니다.
5. 이후 메시지 전송과 응답 표시는 Paseo native Agent 화면에서 일어나고, 같은 내용이 Hermes canonical transcript에도 기록됩니다.

plugin은 Hermes의 다른 session을 변경하지 않습니다. viewer를 닫는 동작은 Paseo 안의 local 연결만 종료하며 Hermes 대화를 종료하거나 interrupt하지 않습니다.

## 요구 사항

설치와 실행 전에 다음이 필요합니다.

- Paseo `0.19.1`
- Node.js와 npm: Git 설치 시 manifest의 preparation command `npm ci --omit=dev --ignore-scripts`를 daemon host에서 실행합니다.
- `default`가 아닌 기존 named Hermes profile
- 해당 profile을 serving하는 실행 중인 Hermes Gateway
- `hermes` executable이 `~/.local/bin/hermes`에 있거나, `PASEO_HERMES_EXECUTABLE`로 절대 경로를 지정할 것

Hermes Gateway가 아직 없다면 Hermes CLI의 일반 설치 경로를 따릅니다. Paseo plugin은 Gateway를 설치하거나 시작하지 않습니다.

```bash
hermes gateway install
hermes gateway start
```

## profile opt-in

아무 profile도 기본으로 열리지 않습니다. daemon process environment에 쉼표로 구분한 profile 이름을 명시해야 합니다.

```bash
PASEO_HERMES_BOT_PROFILES=demo
```

여러 개를 쓸 수 있습니다.

```bash
PASEO_HERMES_BOT_PROFILES=demo,research
```

profile 이름은 소문자 영숫자로 시작하고 소문자 영숫자, `_`, `-`만 사용할 수 있습니다. `default`는 항상 제외됩니다. 환경 변수가 없거나 비어 있으면 plugin은 빈 목록을 표시합니다. 중복, 형식 오류, `default`, 12개 초과 항목이 있으면 안전하게 아무 profile도 허용하지 않습니다.

## Paseo daemon 환경

plugin은 daemon 위치를 `~/.paseo`로 추론하지 않습니다. daemon process environment에 절대 경로 `PASEO_HOME`을 명시해야 합니다. 보통 daemon이 사용하는 home과 같은 절대 경로여야 합니다.

예시:

```bash
env \
  PASEO_HOME="$HOME/.paseo" \
  HERMES_HOME="$HOME/.hermes" \
  PASEO_HERMES_BOT_PROFILES=demo \
  paseo daemon start
```

`HERMES_HOME`은 기본 Hermes home을 쓰지 않는 경우에만 맞춥니다. 비표준 위치의 Hermes executable을 쓰면 절대 경로로 지정합니다.

```bash
PASEO_HERMES_EXECUTABLE=/absolute/path/to/hermes
```

환경 변수를 바꾼 뒤에는 Paseo daemon을 다시 시작해야 plugin process에 반영됩니다. `PASEO_HOME`이 없거나 절대 경로가 아니면 native Agent import 대상을 찾지 않고 빈 import 목록처럼 실패합니다.

## 설치

공개 저장소와 release tag가 준비된 뒤 Paseo `0.19.1` CLI 형식으로 설치합니다.

```bash
paseo plugin install git:pureliture/paseo-hermes-bots --ref v0.1.0-preview.1
```

설치 후 plugin 상태를 확인합니다.

```bash
paseo plugin ls
paseo plugin logs paseo-hermes-bot-mode
```

첫 실행 전에 `PASEO_HERMES_BOT_PROFILES`를 비워 두면 사이드바에 `연결할 Hermes 프로필이 설정되지 않았습니다`가 표시되는 opt-in 기본 동작을 확인할 수 있습니다.

## 비활성화와 제거

Paseo `0.19.1` CLI는 `uninstall` 대신 `disable`과 `remove`를 제공합니다.

```bash
paseo plugin disable paseo-hermes-bot-mode
paseo plugin remove paseo-hermes-bot-mode
```

### 데이터 주의

Hermes transcript에서 읽은 user/assistant 텍스트는 선택한 로컬 Paseo daemon의 native Agent timeline과 plugin private data 아래에 복사/저장됩니다. 지원 Hermes 버전에서 표시용으로 분류되는 사용자·응답 텍스트만 복사합니다. 일반 메시지의 미설정/null 표시 종류와 `visible`만 허용하며, 숨김·알 수 없는 표시 종류·표시 억제 메시지와 도구 기록은 복사하지 않습니다. plugin을 비활성화하거나 제거해도 이미 복사된 대화 기록을 자동으로 purge하지 않습니다. Hermes에서 기록을 삭제해도 이미 복사된 Paseo 기록은 남을 수 있습니다. 이 preview는 복사된 기록을 삭제하는 별도 UI나 자동 정리 기능을 제공하지 않으며, 제거 후에도 해당 로컬 Paseo 데이터에는 기록이 남을 수 있습니다.

## 문제 해결

- 사이드바가 비어 있으면 daemon process environment의 `PASEO_HERMES_BOT_PROFILES`를 확인하세요. 환경 변수가 없으면 빈 목록이 정상입니다.
- `Hermes Gateway에 연결할 수 없습니다.`가 보이면 해당 named profile을 serving하는 Gateway가 실행 중인지, plugin과 Hermes가 같은 `HERMES_HOME`을 보는지 확인하세요.
- `Paseo 데이터 경로를 확인할 수 없습니다.`가 보이면 daemon process의 `PASEO_HOME`이 절대 경로인지 확인하세요.
- `현재 Paseo 데몬의 신원을 확인할 수 없습니다.`는 plugin이 연결된 daemon의 server id가 public API가 보고한 현재 host와 다를 때 발생하는 fail-closed 동작입니다. 여러 daemon이나 stale endpoint가 있는지 확인하세요.
- profile을 추가하거나 제거한 뒤에는 daemon을 재시작하세요.

## 개발 검증

```bash
npm run typecheck
node --disable-warning=ExperimentalWarning --experimental-strip-types --test tests/bot.test.mjs tests/native-bot.test.mjs
npm pack --dry-run --json --ignore-scripts
```
