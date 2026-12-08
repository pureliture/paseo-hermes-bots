# Hermes Bots

Hermes Bots는 허용된 Hermes 프로필의 canonical `Bot Chat`을 Paseo 네이티브 Agent 대화로 연결하는 plugin입니다. 별도의 채팅 화면을 만들지 않고 Paseo의 기본 Agent timeline과 composer를 사용합니다.

## 데이터 흐름

1. daemon 환경 변수 `PASEO_HERMES_BOT_PROFILES`에 명시된 named profile만 허용합니다. 환경 변수가 없으면 아무 profile도 표시하지 않습니다.
2. 선택한 profile의 Hermes Gateway에 loopback WebSocket으로 연결해 canonical `Bot Chat`의 존재와 transcript를 읽습니다.
3. canonical root가 확인되면 같은 root에 binding된 Paseo native Agent를 찾습니다. 없으면 plugin private workspace와 Direct Provider session을 준비해 해당 대화를 native Agent로 import합니다.
4. 이후 Paseo composer에서 보낸 텍스트는 Hermes canonical transcript에 user row로 기록되고, Hermes assistant 응답은 Paseo native timeline에 표시됩니다.

Hermes 대화에서 읽은 user/assistant 텍스트는 선택한 로컬 Paseo daemon에 복사됩니다. 지원 Hermes 버전에서 표시용으로 분류되는 사용자·응답 텍스트만 복사합니다. 일반 메시지의 미설정/null 표시 종류와 `visible`만 허용하며, 숨김·알 수 없는 표시 종류·표시 억제 메시지와 도구 기록은 복사하지 않습니다. plugin 비활성화나 제거는 이미 복사된 기록을 자동으로 삭제하지 않습니다. Hermes에서 기록을 삭제해도 이미 복사된 Paseo 기록은 남을 수 있습니다.

## 안전 경계

- `default` profile은 항상 제외합니다.
- canonical `Bot Chat`이 정확히 확인되지 않으면 새 대화를 만들지 않습니다.
- 대화가 없을 때 생성은 사용자의 명시적 시작 동작뿐입니다.
- Gateway 불능, canonical root 불일치, daemon 신원 불일치, binding 충돌은 실패로 닫힙니다.
- acknowledgement 손실이나 결과를 알 수 없는 전송은 자동 재전송하지 않습니다.
- Paseo viewer를 닫아도 Hermes 대화를 종료하거나 interrupt하지 않습니다.

## preview 범위

macOS의 사용자 소유 단일 로컬 Paseo daemon과 Paseo `0.19.1`에서 텍스트 메시지만 검증했습니다. 다른 OS, mobile, Slack/Bot Team, attachment, 여러 daemon, compact layout과 대규모 roster 상태는 이번 preview 범위가 아닙니다. 설치와 환경 설정은 README를 참조하세요.
