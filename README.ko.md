<p align="center">
  <img src="assets/promo/ko/01-hero.png" alt="HotSwap: 사용 한도에 닿으면 다음 계정으로 이어가기" width="100%">
</p>

<h1 align="center">HotSwap</h1>
<p align="center"><strong>Paseo에서 모델이 한도에 닿으면 다음 모델로 이어가고, 한도가 풀리면 우선순위가 높은 모델로 돌아옵니다.</strong></p>

<p align="center">
  <img alt="HotSwap v0.6.6" src="https://img.shields.io/badge/HotSwap-v0.6.6-ffb533?style=flat-square">
  <img alt="Paseo ≥ 0.20.3" src="https://img.shields.io/badge/Paseo-%E2%89%A5%200.20.3-30343d?style=flat-square">
  <a href="LICENSE"><img alt="MIT" src="https://img.shields.io/badge/License-MIT-218566?style=flat-square"></a>
</p>

<p align="center"><a href="README.md">English</a> | <a href="README.ko.md">한국어</a></p>

## 빠른 시작

**Paseo 0.20.3 이상**에서 공급자를 먼저 연결하세요. 다른 모델로 전환하려면 사용할 수 있는 모델이나 계정이 두 개 이상 필요합니다.

```sh
paseo plugin add git:sobamemil/paseo-hotswap
```

1. **설정 → HotSwap**에서 **성능별로 자동 묶기**, **역할별로 자동 묶기** 또는 **그룹 추가**를 선택하세요. 처음에는 그룹이 비어 있습니다.
2. 대체 모델을 우선순위대로 정렬하세요. **v0.6.2부터 변경 사항이 자동 저장**됩니다. 그룹 이름과 설명은 입력을 멈추고 0.4초 뒤에 저장합니다. 실패하면 오류를 확인한 뒤 **다시 저장** 버튼이 보이면 누르거나 **설정 다시 불러오기**로 저장된 값을 가져오세요.
3. 사이드바에서 **HotSwap → 미리 테스트**를 여세요. 그룹에 속한 모델을 선택하면 실제 모델을 호출하지 않고 경로를 확인할 수 있습니다. 첫 모델을 잠시 멈추고 다시 테스트한 뒤 **다시 쓰기**로 풀어 보세요.

## 전환 흐름

```mermaid
flowchart TD
    A["새 채팅 시작"] --> B{"요청한 모델을 쓸 수 있나요?"}
    B -->|예| C["요청한 모델 유지"]
    B -->|아니요| D["대체 모델을 순서대로 확인"]
    D -->|가능| E["대체 모델로 시작"]
    D -->|없음| F["그룹 정책 적용"]
    C -->|응답 중 한도 도달| G{"전환할 모델이 확인됐나요?"}
    E -->|응답 중 한도 도달| G
    G -->|예| H["후속 채팅 열기"]
    G -->|아니요| I["대체 모델 없음 표시"]
    H --> J["우선순위가 높은 모델 재확인"]
    E --> J
    J -->|회복 확인 및 현재 응답 종료| K["새 후속 채팅으로 복귀"]
```

요청한 모델을 쓸 수 있다면 그대로 유지합니다. 시작 전에 후보가 모두 막혔다면 **그룹 옵션**에서 정한 대로 원래 모델을 유지하거나, 생성을 차단하거나, 다른 그룹을 시도합니다. 대화 도중 전환할 때는 기존 채팅의 모델만 바꾸는 게 아니라 **같은 작업 공간에 후속 채팅을 엽니다**.

## 화면 둘러보기

모델명, 계정, 잔여량은 설명을 위한 UI 예시입니다. 이미지를 누르면 크게 볼 수 있습니다.

| [![입력창 옆에서 전환 경로 확인](assets/promo/ko/02-live-pill.png)](assets/promo/ko/02-live-pill.png) | [![계정별 잔여량과 사용량 새로고침](assets/promo/ko/03-dashboard.png)](assets/promo/ko/03-dashboard.png) |
| :--- | :--- |
| 입력창 옆에서 전환 경로 확인 | 계정별 잔여량과 사용량 새로고침 |

| [![모델 순서 변경과 자동 저장](assets/promo/ko/04-settings.png)](assets/promo/ko/04-settings.png) | [![읽기 전용을 유지하며 복귀](assets/promo/ko/05-failback.png)](assets/promo/ko/05-failback.png) |
| :--- | :--- |
| 모델 순서 변경과 자동 저장 | 읽기 전용을 유지하며 복귀 |

## 멀티 계정 설정

각 계정마다 `~/.paseo/config.json`에 별도 공급자 항목을 만들고 `Codex (Work)`처럼 구분되는 이름을 붙이세요. HotSwap v0.5.0부터는 표시 이름과 사용량 확인, 자동 그룹 추천에서 계정을 서로 분리해 다룹니다.

Codex나 Claude는 `extends`로 두 번째 계정을 파생하고 전용 홈 디렉터리를 지정하세요:

```json
{
  "providers": {
    "codex-2": {
      "extends": "codex",
      "label": "Codex (Work)",
      "env": { "CODEX_HOME": "~/.codex-work" }
    },
    "claude-2": {
      "extends": "claude",
      "label": "Claude (Work)",
      "env": { "CLAUDE_CONFIG_DIR": "~/.claude-work" }
    }
  }
}
```

Antigravity는 `extends` 없이 사용자 지정 공급자 이름을 `better-paseo-antigravity-<name>` 형식으로 정하세요. 예를 들어 `better-paseo-antigravity-work`에 `Antigravity (Work)` 이름을 붙이는 방식입니다. 이름만으로는 자격 증명이 분리되지 않습니다. 공급자 뒤의 래퍼가 자체 OS 키체인 항목이나 프로필을 사용해 두 번째 계정이 첫 번째 계정 로그인을 재사용하지 않게 해야 합니다.

그다음 하나의 HotSwap 그룹에 계정 1 → 계정 2 → 다른 공급자 순서로 정렬하세요. 계정 1이 한도에 닿으면 HotSwap이 계정 2를 다음으로 시도하고, 자동 복귀를 켜 두면 한도 회복을 확인한 뒤 계정 1로 돌아갈 수 있습니다.

## 알아둘 점

### 사용량과 자동 복귀

- 한 그룹은 **사용량 새로고침**, 모든 그룹은 **전체 사용량 새로고침**으로 확인합니다. v0.6.0부터 Paseo 사용량 확인을 켜면 대기 중인 모델을 **4분마다** 다시 확인합니다. 이 주기 확인은 모델을 호출하지 않습니다. 조회 실패를 회복으로 판단하지 않으며, 직접 멈춘 모델은 자동으로 풀지 않습니다.
- **우선순위가 높은 모델로 복귀**는 기본으로 켜져 있습니다. 전환된 채팅에서 현재 응답이 끝나면 최근 30분 안에 진행 중이던 미완료 작업을 자동 재개할 수 있습니다. 사용자 요청당 1회, 전체 3회까지입니다. 완료했거나 사용자 입력을 기다리거나 오래된 채팅은 새로 열더라도 대기합니다.

### 권한과 데이터

- **권한 일치 유지**: v0.6.1부터 전환과 복귀에 원래 권한 상한을 적용합니다. 읽기 전용은 확인된 읽기 전용 모드만 선택합니다. 예외는 원래 모드가 공급자 목록에서 확인된 최상위 쓰기 모드(예: OpenCode `build`)이고 대체 모델에 유효한 `modeId`(예: `bypassPermissions`, `full-access`)를 직접 지정한 경우입니다. 이때도 상속받은 상한과 명시적인 무인 실행 금지 설정은 넘지 못합니다.
- **여러 그룹에서 같은 모델 공유**: v0.6.5부터 같은 `(provider, model)`을 역할별 여러 그룹에 넣을 수 있습니다(예: 오케스트레이터 그룹의 `bypassPermissions`와 리뷰어 그룹의 `plan`). 경로 해석은 명시된 `hotswap.tierId`, 정확한 `modeId`, 권한 등급, 첫 일치 그룹 순으로 구분하며 대기 상태는 `provider::model` 단위로 공유합니다.
- **로컬 전용**은 다른 그룹으로 넘어가지 않게 막습니다. 실제 실행 위치를 확인하지는 않으므로 해당 그룹에는 로컬 모델만 넣으세요.
- **전달 내용과 비용**: 후속 채팅을 열면 원래 시스템 프롬프트와 민감 정보를 일부 가린 최근 대화, 최근 이미지 최대 4장이 다른 공급자에게 전달될 수 있습니다. 모든 민감 정보를 제거한다는 보장은 없습니다. 사용량과 로컬 상태 확인 URL이 모두 없는 모델은 수동 새로고침, 대화 중 전환, 자동 복귀 때 유료 확인 요청을 받을 수 있습니다. [데이터와 요금 자세히 보기](OVERVIEW.ko.md#데이터와-요금).

### 에이전트와 알림

- 입력창 위에서 현재 모델을 누르면 경로를 볼 수 있습니다. 타임라인의 **후속 채팅 열기**로 이동하세요.
- 서브에이전트와 백그라운드 작업의 대화 중 전환은 기본으로 꺼져 있습니다. 서브에이전트 전환을 켜면 전환된 작업의 최종 결과를 상위 에이전트의 응답을 끊지 않고 전달할 수 있습니다.

[한국어 가이드](OVERVIEW.ko.md) · [English guide](OVERVIEW.md) · [MIT 라이선스](LICENSE)

## 로컬 개발

```sh
npm install
npm run check
```
