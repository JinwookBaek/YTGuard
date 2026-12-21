# YTGuard — 자녀 유튜브 시청 승인 및 교육 채널 관리 시스템

자녀의 Windows 11 노트북(Microsoft Edge)에서 알고리즘 추천 피드·쇼츠·댓글을 차단하고, **유튜브 검색**과 **교육 채널 화이트리스트**를 지원하며, 미승인 영상은 **부모님의 텔레그램 실시간 승인**을 받아 재생할 수 있도록 설계된 완전 서버리스(Edge 확장 단독) 관리 시스템입니다. 모든 승인 기록과 화이트리스트는 **Notion 데이터베이스**에서 통합 관리합니다.

---

## 주요 기능

- **유튜브 검색 허용 + 산만 요소 제거**
  - 홈 화면의 알고리즘 추천 피드, 쇼츠(`/shorts/*`), 시청 페이지의 우측 추천 영상·댓글·종료 화면 추천·썸네일 호버 미리보기를 자동으로 숨깁니다.
  - 상단 검색창과 검색 결과(`/results`)는 유지되어 자녀가 학교 과제나 학습 영상을 직접 찾아 요청할 수 있습니다. (`config.js`에서 검색 차단 모드로 전환 가능)
- **영상 단위 승인 + 교육 채널 상시 허용(화이트리스트)**
  - `watch`, `embed`(학교 과제 `iframe`), `m.youtube.com`, `youtube-nocookie.com` 모두 지원합니다.
  - Fail-Closed 설계로 승인 확인 전까지 영상 재생과 소리를 즉시 잠급니다.
  - **채널 화이트리스트**에 등록된 교육 채널(예: EBS, 과학·수학 강의 채널)의 영상은 별도 요청 없이 바로 재생됩니다.
- **텔레그램 실시간 승인 및 원클릭 권한 회수**
  - 자녀가 사유를 선택/입력해 요청하면 가족 그룹방에 **영상 썸네일·제목·채널명·사유·링크**와 함께 5개 버튼이 전송됩니다:
    - `[✅ 30분 승인]` / `[✅ 1시간 승인]` (시청 중 남은 시간 타이머 표시, 만료 시 자동 잠금 및 연장 요청 가능)
    - `[이 영상 상시허용]` / `[이 채널 상시허용]`
    - `[❌ 거절]`
  - 승인 완료 후 메시지 아래에 **`[시청권한 회수 (차단)]`** 또는 **`[채널 허용 취소 (차단)]`** 버튼이 남아, 필요 시 텔레그램에서 즉시 재생을 중단하고 차단할 수 있습니다.
- **v2: 구글 검색 및 일반 웹페이지 유해 콘텐츠(타투·폭력 등) 필터**
  - `edge_lock.reg`에 **`ForceGoogleSafeSearch = 1`** 정책이 포함되어 Google SafeSearch가 강제 적용됩니다.
  - 구글 검색어에 금지 키워드(타투, 폭력, 성인물 등)가 포함되면 검색을 즉시 차단하고, 일반 검색 결과 및 구글 이미지에서 유해 항목을 개별 숨김 처리합니다.
  - 일반 웹페이지의 제목·메타·이미지 `alt`/파일명·본문 텍스트를 점수 기반으로 분석해 유해 페이지를 차단하며, 학교 과제 등으로 필요한 경우 텔레그램으로 해당 웹사이트 승인을 요청할 수 있습니다.
  - **Notion에서 금지어 직접 추가**: 기존 Notion DB에 `허용범위: 금지어`, `제목: 피어싱, 공포`처럼 행을 추가하면 5분 이내에 자동으로 필터 키워드에 반영됩니다.
- **90일 지난 오래된 기록 자동 정리**
  - 하루 1회 90일이 지난 만료·거절 기록을 자동으로 Notion 휴지통으로 정리합니다. (`상태: 영구허용` 채널/영상/웹사이트는 절대 삭제되지 않음)
- **국제학교 영문 UI & 선생님 안내 카드**
  - 자녀 화면은 모두 영문으로 표시되며, 하단에 부모님 연락처가 포함된 `For Teachers` 안내 카드가 표시됩니다.
- **Manifest V3 Service Worker 안정화**
  - 대기 화면이 열려 있는 동안 장기 포트 연결 + Telegram Long Polling(`timeout=20`) + 백업 알람을 조합해 MV3 30초 유휴 종료로 인한 폴링 중단 문제를 방지합니다.
- **Windows 11 원클릭 설치 및 Edge 우회 방지**
  - `installer/install.bat`로 `C:\ProgramData\YTGuard\extension` 배포, 일반 사용자 수정/삭제 방지 권한(`icacls`), Edge 정책 잠금(`edge_lock.reg`)을 한 번에 적용합니다.

---

## 프로젝트 폴더 구조

```text
Youtube_Management/
├── extension/                  # Microsoft Edge 확장 프로그램 (Manifest V3)
│   ├── manifest.json           # 권한 및 YouTube/임베드 Content Script 등록
│   ├── config.js               # Telegram/Notion 키, 기기명, 동작 옵션 설정
│   ├── background.js           # Service Worker (Notion/Telegram API, oEmbed, 캐시, 폴링)
│   ├── content.js              # YouTube SPA 감시, 재생 잠금, 승인 요청 오버레이, 타이머
│   ├── styles.css              # YouTube 차단 화면, 홈 검색 배너, iframe 컴팩트 UI 스타일
│   ├── web_filter.js           # v2: 구글 검색어/결과 필터 및 일반 웹페이지 텍스트 점수 차단
│   ├── web_filter.css          # v2: 웹페이지 차단 오버레이 및 필터 배지 스타일
│   └── icons/                  # 확장 프로그램 아이콘 (16/48/128px)
├── installer/                  # Windows 11 배포 및 Edge 정책 잠금
│   ├── install.bat             # 관리자 권한 원클릭 배포 및 권한/정책 적용
│   ├── edge_lock.reg           # Edge 우회 방지 레지스트리 정책
│   └── edge_unlock.reg         # 정책 깔끔 원상복구 파일
└── README.md                   # 설정 체크리스트 및 설치 가이드
```

---

## 1단계: Telegram 봇 생성 및 가족 그룹방 설정 체크리스트

- [ ] **1. 봇 생성 (`@BotFather`)**
  1. 텔레그램에서 `@BotFather`를 검색해 대화를 시작합니다.
  2. `/newbot` 입력 → 봇 이름(예: `우리집 유튜브 가드`) 입력 → 봇 아이디(끝이 `bot`으로 끝나야 함, 예: `myfamily_ytguard_bot`) 입력.
  3. 발급된 **HTTP API Token**(`123456789:AAH...`)을 복사해 둡니다.

- [ ] **2. 가족 그룹방 생성 및 봇 초대**
  1. 엄마·아빠 두 분이 함께 있는 텔레그램 그룹방을 만듭니다.
  2. 방금 만든 봇(`@myfamily_ytguard_bot`)을 해당 그룹방에 초대합니다.
  3. 그룹방에 아무 메시지나 1개 입력합니다(예: `테스트`).

- [ ] **3. 그룹방 Chat ID 확인**
  1. 브라우저 주소창에 아래 주소를 입력해 접속합니다(`<BOT_TOKEN>` 부분 교체):
     ```text
     https://api.telegram.org/bot<BOT_TOKEN>/getUpdates
     ```
  2. 결과 JSON에서 `"chat": { "id": -1001234567890, "title": "가족방", ... }` 형태의 **음수 숫자(`-` 포함)**를 복사합니다. 이것이 `TELEGRAM_CHAT_ID`입니다.
  3. *(선택)* 같은 JSON에서 부모님 각자의 `"from": { "id": 123456789, ... }` 숫자 ID를 메모해 `ALLOWED_PARENT_USER_IDS`에 넣으면 등록된 부모님 계정만 버튼을 누를 수 있습니다.

---

## 2단계: Notion 데이터베이스 생성 및 권한 연결 체크리스트

### A. Notion 데이터베이스 속성(컬럼) 만들기

Notion에서 새 **전체 페이지 데이터베이스(표 보기)**를 만들고, 아래 **12개 속성 이름과 유형을 정확히 동일하게** 생성하세요.

| 속성명 (정확히 입력) | 속성 유형 | 옵션 / 설명 |
| :--- | :--- | :--- |
| `제목` | **제목 (Title)** | 기본 Title 컬럼 이름을 `제목`으로 변경 |
| `허용범위` | **선택 (Select)** | 옵션: `영상`, `채널` |
| `Video ID` | **텍스트 (Text)** | 유튜브 영상 고유 ID (11자리) |
| `채널ID` | **텍스트 (Text)** | 채널 핸들(`@EBSKids`) 또는 채널 ID(`UC...`) |
| `채널명` | **텍스트 (Text)** | 채널 표시 이름 |
| `URL` | **URL** | 영상 또는 채널 전체 링크 |
| `상태` | **선택 (Select)** | 옵션: `대기`, `승인`, `거절`, `영구허용` |
| `승인유형` | **선택 (Select)** | 옵션: `일회성(30분)`, `일회성(1시간)`, `영상 상시허용`, `채널 상시허용` |
| `만료시각` | **날짜 (Date)** | 일회성 승인 만료 시각 (상시허용은 비움) |
| `요청사유` | **텍스트 (Text)** | 자녀가 선택한/입력한 시청 사유 |
| `승인자` | **텍스트 (Text)** | 승인/거절한 부모님 이름 |
| `요청일시` | **날짜 (Date)** | 요청 생성 시각 |

> **Tip: 교육 채널을 미리 화이트리스트에 등록해 두는 방법**
> Notion DB에 직접 행을 추가하고 아래 4개만 채워두면 자녀가 요청하지 않아도 해당 채널의 모든 영상이 즉시 재생됩니다.
> - `제목`: `[채널] EBS 키즈`
> - `허용범위`: `채널`
> - `상태`: `영구허용`
> - `채널ID`: `@EBSKids` *(채널 주소 `youtube.com/@...`의 `@...` 부분; 모르면 `채널명`만 정확히 입력해도 매칭됩니다)*

### B. Notion Integration 발급 및 DB 연결 (필수!)

- [ ] **1. Integration 생성**
  1. [Notion My Integrations](https://www.notion.so/profile/integrations) 접속 → **[새 API 통합]** 클릭.
  2. 이름 입력(예: `YTGuard`), 연결할 워크스페이스 선택, 유형은 **프라이빗(Internal)** 선택 후 저장.
  3. **프라이빗 API 통합 시크릿(`ntn_...` 또는 `secret_...`)** 복사 → 이것이 `NOTION_TOKEN`입니다.

- [ ] **2. 데이터베이스에 Integration 연결 (가장 많이 빠뜨리는 단계!)**
  1. 방금 만든 Notion 데이터베이스 페이지를 엽니다.
  2. 우측 상단 **`···` (더보기)** → **연결 (Connections)** → **`YTGuard` 검색 후 추가(확인)** 클릭.
  *(이 단계를 건너뛰면 확장 프로그램에서 `Could not find database` 404 오류가 발생합니다.)*

- [ ] **3. Database ID 복사**
  - 데이터베이스 페이지 URL을 확인합니다:
    `https://www.notion.so/myworkspace/a8aec43384f447ed84390e8e42c2e089?v=...`
  - `?v=` 바로 앞에 있는 **32자리 영숫자**(`a8aec43384f447ed84390e8e42c2e089`)가 `NOTION_DATABASE_ID`입니다.

---

## 3단계: Cloudflare Workers 배포 (다중 기기 · 토큰 은닉 · 오프라인 즉시 반영)

> Cloudflare Workers 무료 플랜(하루 10만 요청 무료)을 사용하면 **여러 노트북에서 같은 봇을 충돌 없이 동시 사용**할 수 있고, 자녀 PC의 `config.js`에서 Telegram/Notion 토큰을 완전히 지울 수 있습니다.

1. [Cloudflare 대시보드](https://dash.cloudflare.com/) 무료 가입 및 로그인.
2. 왼쪽 메뉴 **`Workers & Pages`** → **`Create`** → **`Start with Hello World!`** 선택 → 이름에 `ytguard-worker` 입력 → **`Deploy`** 클릭.
3. **`Edit code`** 버튼 클릭 → 기존 샘플 코드를 모두 지우고 [worker/src/index.js](worker/src/index.js) 전체 내용을 복사해 붙여넣기 → 오른쪽 위 **`Deploy`** 클릭.
4. 워커 화면의 **`Settings` → `Variables and Secrets`** 에서 아래 항목을 추가하고 **`Deploy`** 클릭:
   - `TELEGRAM_BOT_TOKEN` (Secret): BotFather 봇 토큰
   - `TELEGRAM_CHAT_ID` (Secret): 가족 그룹방 Chat ID (예: `-1001234567890`)
   - `NOTION_TOKEN` (Secret): Notion API 토큰 (`ntn_...`)
   - `NOTION_DATABASE_ID` (Secret): Notion DB 32자리 ID
   - `DEVICE_API_KEY` (Secret): 본인이 정하는 임의 비밀번호 (예: `ytguard-family-2026`)
   - `TELEGRAM_WEBHOOK_SECRET` (Secret): 본인이 정하는 임의 영문/숫자 문자열 (예: `wh-secret-987654`)
   - *(선택)* `ALLOWED_PARENT_USER_IDS`: 부모님 숫자 ID 쉼표 구분 (예: `123456789,987654321`)
   - *(선택)* `DISPLAY_TZ_OFFSET_HOURS`: 시간대 (`7` = 베트남/태국, `9` = 한국)
5. *(선택)* 같은 `Settings` → **`Trigger Events`** → **`Add Cron Trigger`** 에 `0 3 * * *` 추가 (매일 90일 지난 기록 자동 정리).
6. 브라우저 주소창에서 아래 주소를 **딱 1번** 열어 Webhook·명령어·Notion 연결을 자동 완료합니다:
   ```text
   https://<내-워커-주소>.workers.dev/admin/setup?secret=<TELEGRAM_WEBHOOK_SECRET>
   ```
   화면에 `"ok": true, "telegramWebhook": "OK", "notionConnection": "OK"`가 뜨면 성공!

---

## 3-B단계: `extension/config.js` 설정

먼저 `extension/config.example.js` 파일을 복사해 같은 폴더에 **`extension/config.js`** 이름으로 저장한 뒤 수정합니다. (`extension/config.js`는 `.gitignore`로 보호되어 GitHub에 올라가지 않습니다.)

- **Cloudflare Workers 모드 사용 시 (권장)**:
  `extension/config.js`에 **`WORKER_URL`**과 **`DEVICE_API_KEY`**만 입력하고, 보안상 `TELEGRAM_BOT_TOKEN`과 `NOTION_TOKEN`은 `""`로 비워두세요!

```js
  WORKER_URL: "https://ytguard-worker.xxxx.workers.dev",
  DEVICE_API_KEY: "ytguard-family-2026",
```

- **직접 모드(Workers 미사용, 1대 전용)**:
  `WORKER_URL`은 기본값 그대로 두고 `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `NOTION_TOKEN`, `NOTION_DATABASE_ID` 4개를 입력합니다.

---

## 4단계: 자녀 Windows 11 노트북 설치 및 정책 적용

### 사전 권장 사항 (우회 방지 핵심)
- Windows 11에서 **부모 계정은 관리자(Administrator)**, **자녀 계정은 표준 사용자(Standard User)**로 분리해 두어야 레지스트리 정책과 파일 권한 보호가 유지됩니다.
- Edge 외의 다른 브라우저(Chrome, Firefox 등)로 우회하는 것을 막으려면 Windows 기본 기능인 **Microsoft Family Safety**에서 앱/웹 제한을 함께 켜두는 것을 권장합니다.
  - *참고*: Microsoft Family Safety와 Edge 계정 동기화를 함께 사용 중이라면, 설치 전 `installer/edge_lock.reg` 파일에서 `"BrowserSignin"=dword:00000000` 줄 맨 앞에 세미콜론(`;`)을 붙여 주석 처리하세요.

### 설치 방법 A: Microsoft Edge 공식 스토어 강제 설치 (권장 ⭐ — 개발자 모드 팝업 없음 · 삭제/끄기 불가)

> YTGuard는 Microsoft Edge Add-ons 공식 스토어에 등록되어 있습니다 (`CRX ID: lkdchmfimiolflgmjapnbmblhdhmogjo`).
> 별도의 파일 복사나 `개발자 모드` 없이 아래 명령어만으로 **끄기·제거 불가능한 강제 설치**가 완료됩니다!

1. 자녀 Windows 11 노트북에서 **명령 프롬프트(`cmd`)를 관리자 권한으로 실행**하고 아래 정책을 적용합니다:
   ```bat
   reg add "HKLM\SOFTWARE\Policies\Microsoft\Edge\ExtensionInstallForcelist" /v 1 /t REG_SZ /d "lkdchmfimiolflgmjapnbmblhdhmogjo;https://edge.microsoft.com/extensionwebstorebase/v1/crx" /f
   reg add "HKLM\SOFTWARE\Policies\Microsoft\Edge" /v InPrivateModeAvailability /t REG_DWORD /d 1 /f
   reg add "HKLM\SOFTWARE\Policies\Microsoft\Edge" /v BrowserGuestModeEnabled /t REG_DWORD /d 0 /f
   reg add "HKLM\SOFTWARE\Policies\Microsoft\Edge" /v BrowserAddProfileEnabled /t REG_DWORD /d 0 /f
   reg add "HKLM\SOFTWARE\Policies\Microsoft\Edge" /v ForceGoogleSafeSearch /t REG_DWORD /d 1 /f
   reg add "HKLM\SOFTWARE\Policies\Microsoft\Edge" /v DeveloperToolsAvailability /t REG_DWORD /d 2 /f
   ```
   *(Microsoft 계정 로그인도 막으려면 `BrowserSignin = 0`을 추가하세요. Microsoft Family Safety 동기화를 쓰신다면 생략합니다.)*
2. Edge를 완전히 재시작(`taskkill /f /im msedge.exe` 후 실행)하면 **YTGuard가 자동으로 강제 설치**됩니다!
3. Edge에 불필요한 기존 프로필이 있다면 `edge://settings/profiles`에서 자녀 프로필 1개만 남기고 삭제합니다.
4. Edge 오른쪽 위 퍼즐(확장) 메뉴 → **`YTGuard`** 클릭(또는 `edge://extensions` → `세부 정보` → `확장 옵션`)하여 **Parent Settings** 화면을 엽니다:
   - **Worker URL**: 3단계에서 배포한 본인의 Cloudflare Worker 주소
   - **Device API Key**: Cloudflare Secrets의 `DEVICE_API_KEY` (`🔌 Test Worker Connection`으로 연결 확인!)
   - **Parent Contact Line**: 국제학교 선생님용 부모님 연락처
   - **Parent PIN**: 아이가 설정을 변경하지 못하도록 부모님 PIN 번호 입력
   - **`💾 Save Settings`** 클릭하면 완료!

---

### 설치 방법 B: 로컬 폴더(개발자 모드)로 직접 설치 (코드 수정·개발용)

1. 프로젝트 폴더 전체를 자녀 노트북으로 복사합니다 (`extension/config.js` 작성 완료 상태).
2. `installer\install.bat` 파일을 **우클릭 → [관리자 권한으로 실행]**합니다.
3. 열려 있는 **Microsoft Edge를 모두 완전히 종료**한 뒤 다시 실행합니다.
4. Edge 주소창에 `edge://extensions` → **[개발자 모드]** 켜기 → **[압축 풀린 파일 로드]** → `C:\ProgramData\YTGuard\extension` 선택.
5. `edge://policy`에서 정책 적용(`확인`) 여부를 확인한 뒤, `edge://extensions` 접근을 막으려면 관리자 명령 프롬프트에서 아래 1줄을 실행합니다:
   ```bat
   reg add "HKLM\SOFTWARE\Policies\Microsoft\Edge\URLBlocklist" /v 1 /t REG_SZ /d "edge://extensions" /f
   ```
   *(나중에 다시 열려면 `reg delete "HKLM\SOFTWARE\Policies\Microsoft\Edge\URLBlocklist" /v 1 /f` 실행 후 `edge://policy`에서 `[정책 새로 고침]` 클릭)*

### 정책 원상복구 방법
- 유지보수나 삭제를 위해 모든 정책을 풀고 싶을 때는 `installer\edge_unlock.reg`를 관리자 권한으로 실행(및 강제 설치 제거 시 `reg delete "HKLM\SOFTWARE\Policies\Microsoft\Edge\ExtensionInstallForcelist" /f`)한 뒤 Edge를 재시작하세요.

---

## 5단계: 동작 테스트 체크리스트

- [ ] `https://www.youtube.com` 접속 시 홈 추천 피드가 숨겨지고 YTGuard 검색 안내 배너가 표시되는지 확인
- [ ] 상단 검색창에서 키워드 검색 시 검색 결과가 정상 표시되고 쇼츠/호버 미리보기가 숨겨지는지 확인
- [ ] `https://www.youtube.com/shorts/...` 접속 시 즉시 차단 오버레이가 뜨는지 확인
- [ ] 미등록 영상 클릭 시 영상이 정지/블러 처리되고 `[부모님께 시청 승인 요청]` 버튼이 뜨는지 확인
- [ ] 사유 입력 후 요청 버튼 클릭 시:
  - Notion DB에 `상태: 대기` 행이 생성되는지 확인
  - 텔레그램 가족 그룹방에 영상 썸네일 + 5개 인라인 버튼 메시지가 도착하는지 확인
- [ ] 텔레그램에서 `[✅ 30분 승인]` 클릭 시:
  - 텔레그램 메시지가 `"OO님이 [30분 승인] 처리함"`으로 변경되고 버튼이 사라지는지 확인
  - Notion DB 행이 `상태: 승인`, `만료시각`, `승인자`로 업데이트되는지 확인
  - 자녀 노트북의 차단 오버레이가 자동으로 풀리고 우측 상단에 남은 시간 타이머가 표시되는지 확인
- [ ] 다른 영상에서 `[📺 이 채널 상시허용]` 클릭 후 같은 채널의 **또 다른 영상**을 열었을 때 승인 요청 없이 바로 재생되는지 확인

---

## 트러블슈팅

- **`Could not find database` / Notion 404 오류**: 2단계 B-2의 **Notion DB `···` → 연결(Connections) → Integration 추가**가 누락된 경우입니다.
- **Notion 400 (`property does not exist`) 오류**: Notion DB의 속성명(특히 `허용범위`, `Video ID`, `채널ID`, `요청사유`, `요청일시`)에 오타나 공백이 없는지 2단계 표와 대조하세요.
- **텔레그램 버튼을 눌러도 화면이 바로 안 풀릴 때**:
  - 자녀 노트북이 오프라인이었거나 Edge를 닫았다가 다시 연 경우, 차단 화면의 **`[🔄 승인 상태 지금 다시 확인]`** 버튼을 누르면 즉시 동기화됩니다.
  - `edge://extensions`에서 YTGuard의 **서비스 워커(Service Worker)** 링크를 눌러 콘솔 에러 로그를 확인할 수 있습니다. (확인 시에는 `edge_unlock.reg`로 임시 해제 필요)
- **확장 프로그램 수정 후 반영 방법**: `C:\ProgramData\YTGuard\extension`에 파일을 덮어쓴 뒤 `edge://extensions`에서 YTGuard의 **새로고침** 아이콘을 클릭하세요.
