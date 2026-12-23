# YTGuard 프로젝트 인수인계서 (HANDOVER)

> **문서 목적**: 언제, 어떤 컴퓨터에서, 또는 다른 AI 코딩 에이전트와 함께 작업을 재개하더라도 3분 만에 전체 시스템 구조·배포 상태·수정 절차를 파악하고 즉시 업데이트할 수 있도록 정리한 마스터 인수인계 문서입니다.
>
> **보안 안내**: 이 문서에는 실제 비밀 토큰(`TELEGRAM_BOT_TOKEN`, `NOTION_TOKEN`, `DEVICE_API_KEY`, `TELEGRAM_WEBHOOK_SECRET`) 및 개인 연락처가 포함되어 있지 않습니다. 모든 비밀 값은 Cloudflare Workers 암호화 Secrets에 보관되어 있습니다.

---

## 1. 시스템 한눈에 보기

**YTGuard**는 Windows 11 노트북(Microsoft Edge)에서 자녀의 유튜브 시청과 웹 브라우징을 관리하는 서버리스 자녀 보호 시스템입니다.

```mermaid
flowchart LR
    Child["자녀 Windows 11 노트북\n(Edge 공식 스토어 강제설치\nYTGuard v2.2.0)"]
    Worker["Cloudflare Worker\n(ytguard-worker\n단일 JS · 무료 티어)"]
    TG["Telegram 가족 그룹방\n(승인·회수·/ban 명령어)"]
    Notion["Notion DB\n(유튜브 시청 관리\n12개 속성 · 90일 자동정리)"]

    Child -- "HTTPS + X-YTGuard-Key\n(조회 / 승인 요청 / 금지어 동기화)" --> Worker
    Worker -- "Bot API (sendPhoto / sendMessage)" --> TG
    TG -- "Webhook + Secret Token\n(버튼 클릭 / 슬래시 명령어)" --> Worker
    Worker -- "Notion API (2022-06-28)" --> Notion
```

### 운영 중인 서비스 및 주요 식별자

| 구성 요소 | 위치 / 식별자 | 상태 |
| :--- | :--- | :--- |
| **GitHub 저장소** | https://github.com/JinwookBaek/YTGuard (`main` 브랜치, Public) | 운영 중 |
| **Microsoft Edge 공식 스토어** | `YTGuard - Parental Control for YouTube` (`v2.2.0`, `Hidden` 비공개 링크 배포)<br>- Store ID: `0RDCKGTSJJH8`<br>- **CRX ID**: `lkdchmfimiolflgmjapnbmblhdhmogjo` | **승인 완료 · 배포 중** |
| **Cloudflare Worker** | `ytguard-worker` (Cloudflare 대시보드 → `Compute → Workers & Pages`) | 운영 중 (무료 티어) |
| **Notion 데이터베이스** | `유튜브 시청 관리` (연결된 Integration: `YTGuard`, API 버전: `2022-06-28`) | 운영 중 |
| **Telegram Bot** | 가족 그룹방 Webhook 연결 완료 (`/ban`, `/unban`, `/banlist`, `/help`) | 운영 중 |

---

## 2. 어디서든 개발 환경 빠르게 복원하기

새 맥(macOS)이나 Windows PC에서 수정 작업을 시작할 때:

```bash
git clone https://github.com/JinwookBaek/YTGuard.git
cd YTGuard
cp extension/config.example.js extension/config.js
```

- **AI 에이전트와 협업 재개 시**: 새 대화에서 이 `HANDOVER.md` 파일을 첨부하거나 읽게 하면 전체 아키텍처와 제약사항을 즉시 복원할 수 있습니다.
- **로컬 테스트**: `extension/config.js`에 본인의 `WORKER_URL`과 `DEVICE_API_KEY`를 넣거나, Edge/Chrome에서 `extension/` 폴더를 로드한 뒤 확장 아이콘 클릭(`options.html`)에서 입력해 바로 테스트합니다. *(주의: `extension/config.js`는 `.gitignore`에 등록되어 있어 GitHub에 절대 커밋되지 않습니다.)*

---

## 3. 프로젝트 파일 구조 및 역할

```text
YTGuard/
├── extension/                    # Microsoft Edge / Chrome 확장 프로그램 (Manifest V3)
│   ├── manifest.json             # 권한, Content Script(YouTube + 일반 웹), options_page
│   ├── config.example.js         # 공개용 기본 설정 템플릿 (스토어 ZIP 빌드 시 config.js로 포함)
│   ├── config.js                 # (로컬 전용, .gitignore) 개인 테스트용 설정
│   ├── options.html/js/css       # 부모님 설정 UI (Worker URL, Device Key, 연결 테스트, Parent PIN 잠금)
│   ├── background.js             # MV3 Service Worker (Worker 모드 / 직접 모드, 캐싱, 탭 브로드캐스트)
│   ├── content.js                # YouTube SPA 감시, Fail-Closed 재생 잠금, 영문 UI, 타이머, 선생님 안내
│   ├── styles.css                # YouTube 피드·쇼츠·댓글·호버 미리보기·미니플레이어 숨김 및 오버레이
│   ├── web_filter.js             # v2: 구글 검색어/결과/이미지 필터 & 일반 웹페이지 텍스트 점수 차단
│   ├── web_filter.css            # v2: 웹페이지 차단 오버레이 및 필터 배지 스타일
│   └── icons/                    # 16, 48, 128px PNG 아이콘
├── worker/
│   ├── src/index.js              # Cloudflare Worker 단일 파일 서버 (Webhook, Notion/Telegram, Cron 정리)
│   └── wrangler.toml             # Wrangler CLI 배포용 설정 (Cron: 매일 UTC 03:00)
├── installer/
│   ├── install.bat               # 로컬 개발자 모드용 원클릭 설치 스크립트 (CRLF)
│   ├── edge_lock.reg             # Edge 우회 방지 레지스트리 정책 (CRLF)
│   └── edge_unlock.reg           # Edge 정책 원상복구 파일 (CRLF)
├── store_assets/
│   └── logo_300x300.png          # Edge Add-ons 스토어 제출용 300×300 로고
├── README.md                     # 전체 설치 및 초기 설정 가이드
├── PRIVACY.md                    # 영문/국문 개인정보처리방침 (Edge 스토어 심사 URL 연결)
├── STORE_SUBMISSION.md           # Edge Partner Center 제출 문구 및 심사관 테스트 가이드
└── HANDOVER.md                   # 본 인수인계 문서
```

---

## 4. 상황별 수정 및 업데이트 절차 (Runbook)

### A. 텔레그램 메시지 · 승인 시간 · 금지어 명령어 · Notion 로직 수정
> **자녀 노트북을 만질 필요 없이 Cloudflare만 업데이트하면 즉시 반영됩니다.**

1. `worker/src/index.js` 수정 및 Git 커밋/푸시.
2. [Cloudflare 대시보드](https://dash.cloudflare.com/) → `Compute → Workers & Pages → ytguard-worker → Edit code`.
3. `worker.js` 전체를 새 `worker/src/index.js` 내용으로 교체 후 **`Deploy`** 클릭.
4. *(Webhook/명령어 메뉴가 바뀌었다면)* 브라우저에서 아래 진단 URL 1회 호출:
   ```text
   https://<내-워커-주소>.workers.dev/admin/setup?secret=<TELEGRAM_WEBHOOK_SECRET>
   ```
   `"ok": true` 확인.

### B. 확장 프로그램 UI · 차단 규칙 · 설정 화면 수정 (Edge 공식 스토어 업데이트)
> **스토어에 새 버전을 올리면 자녀 노트북의 Edge가 자동으로 업데이트합니다.**

1. `extension/` 내 파일 수정.
2. `extension/manifest.json`의 **`version`** 올리기 (예: `"2.2.0"` → `"2.2.1"`).
   - *주의*: `manifest.json`의 `name`은 **45자 이하**, `description`은 **132자 이하** 필수!
3. 터미널에서 스토어 제출용 클린 ZIP 생성 (`config.example.js`를 `config.js`로 패키징 — 개인 키 포함 금지!):
   ```bash
   python3 -c '
   import os, zipfile
   os.makedirs("dist", exist_ok=True)
   files = [
       ("extension/manifest.json", "manifest.json"),
       ("extension/config.example.js", "config.js"),
       ("extension/background.js", "background.js"),
       ("extension/content.js", "content.js"),
       ("extension/styles.css", "styles.css"),
       ("extension/web_filter.js", "web_filter.js"),
       ("extension/web_filter.css", "web_filter.css"),
       ("extension/options.html", "options.html"),
       ("extension/options.js", "options.js"),
       ("extension/options.css", "options.css"),
       ("extension/icons/icon16.png", "icons/icon16.png"),
       ("extension/icons/icon48.png", "icons/icon48.png"),
       ("extension/icons/icon128.png", "icons/icon128.png"),
   ]
   with zipfile.ZipFile("dist/YTGuard-edge-store-update.zip", "w", zipfile.ZIP_DEFLATED) as zf:
       for src, arc in files:
           zf.write(src, arc)
   print("ZIP ready!")
   '
   ```
4. [Microsoft Partner Center (Edge)](https://partner.microsoft.com/en-us/dashboard/microsoftedge) 접속 → `YTGuard - Parental Control for YouTube` → **`Update`** → `Packages`에서 새 ZIP으로 `Replace` → **`Publish`** (심사 통과 시 자동 업데이트!).
5. 변경사항을 GitHub(`main`)에도 푸시.

### C. 일상 운영 (코드 수정 없이 스마트폰에서 바로 제어)
- **영상/웹사이트 승인·회수**: 텔레그램 가족방 버튼 클릭 (`30분` / `1시간` / `영상·채널·사이트 상시허용` / `거절` / `권한 회수`).
- **금지어 관리**: 텔레그램 가족방 명령어:
  - `/ban 단어1, 단어2` — 금지어 추가 (Notion 자동 저장)
  - `/unban 단어` — 특정 금지어 삭제
  - `/banlist` — 현재 목록 확인 및 인라인 버튼 삭제
  - `/help` — 명령어 안내
- **교육 채널 미리 등록**: Notion DB에 `허용범위: 채널`, `상태: 영구허용`, `채널ID: @핸들` (또는 `채널명`) 행 추가.

### D. 새 Windows 11 노트북 설치 (또는 OS 초기화 후 재설치)
1. 관리자 권한 명령 프롬프트(`cmd`)에서 아래 **6줄** 실행:
   ```bat
   reg add "HKLM\SOFTWARE\Policies\Microsoft\Edge\ExtensionInstallForcelist" /v 1 /t REG_SZ /d "lkdchmfimiolflgmjapnbmblhdhmogjo;https://edge.microsoft.com/extensionwebstorebase/v1/crx" /f
   reg add "HKLM\SOFTWARE\Policies\Microsoft\Edge" /v InPrivateModeAvailability /t REG_DWORD /d 1 /f
   reg add "HKLM\SOFTWARE\Policies\Microsoft\Edge" /v BrowserGuestModeEnabled /t REG_DWORD /d 0 /f
   reg add "HKLM\SOFTWARE\Policies\Microsoft\Edge" /v BrowserAddProfileEnabled /t REG_DWORD /d 0 /f
   reg add "HKLM\SOFTWARE\Policies\Microsoft\Edge" /v ForceGoogleSafeSearch /t REG_DWORD /d 1 /f
   reg add "HKLM\SOFTWARE\Policies\Microsoft\Edge" /v DeveloperToolsAvailability /t REG_DWORD /d 2 /f
   ```
2. `taskkill /f /im msedge.exe` 실행 후 Edge 재실행 → `YTGuard` 자동 강제 설치 확인 (`edge://policy`에서 모두 `확인`).
3. `edge://settings/profiles`에서 불필요한 기타 프로필 삭제 (자녀 프로필 1개만 유지).
4. Edge 우측 상단 확장 메뉴 → `YTGuard` 클릭 (`options.html`) → **`Worker URL`**, **`Device API Key`**, **`Teacher Contact`**, **`Parent PIN`** 입력 → `Test Worker Connection` 확인 → **`Save Settings`**.

### E. 정책 해제 / 완전 삭제 (유지보수 시)
```bat
reg delete "HKLM\SOFTWARE\Policies\Microsoft\Edge\ExtensionInstallForcelist" /f
reg delete "HKLM\SOFTWARE\Policies\Microsoft\Edge\URLBlocklist" /f
```
또는 `installer/edge_unlock.reg` 관리자 실행 후 `edge://policy`에서 `[정책 새로 고침]` 클릭.

---

## 5. 핵심 스키마 및 환경 변수 (불변 규격)

### Notion 데이터베이스 12개 속성 (이름·유형 변경 금지)

| 속성명 | 유형 | 비고 |
| :--- | :--- | :--- |
| `제목` | Title | 영상 제목 / `[채널] ...` / `[웹] ...` / 금지어 목록(쉼표 구분) |
| `허용범위` | Select | `영상` / `채널` / `웹사이트` / `금지어` |
| `Video ID` | Text | YouTube 11자리 영상 ID |
| `채널ID` | Text | YouTube `@handle`/`UC...` 또는 웹사이트 도메인(`example.com`) |
| `채널명` | Text | 표시용 채널명 또는 도메인 |
| `URL` | **URL** | 영상·웹페이지 링크 *(텍스트 유형 금지!)* |
| `상태` | **Select** | `대기` / `승인` / `거절` / `영구허용` *(Notion `Status` 유형 금지!)* |
| `승인유형` | Select | `일회성(30분)` / `일회성(1시간)` / `영상 상시허용` / `채널 상시허용` / `웹사이트 상시허용` |
| `만료시각` | Date | 일회성 승인 만료 ISO 8601 시각 |
| `요청사유` | Text | 자녀 입력 사유 또는 감지 키워드 |
| `승인자` | Text | 처리한 부모님 이름 (회수 시 `(권한회수)` 부기) |
| `요청일시` | Date | 최초 요청 일시 (90일 자동 정리 기준) |

> **자동 정리 보호 규칙**: `AUTO_CLEANUP_DAYS` (기본 90일) 경과 시 만료·거절·대기 행만 휴지통(`archived: true`)으로 이동되며, **`상태 = 영구허용`** 및 **`허용범위 = 금지어`** 행은 절대 삭제되지 않습니다.

### Cloudflare Worker 환경 변수 (Settings → Runtime variables and secrets)

- **Secrets (암호화 필수 6개)**: `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `NOTION_TOKEN`, `NOTION_DATABASE_ID`, `DEVICE_API_KEY`, `TELEGRAM_WEBHOOK_SECRET`
- **Variables (선택)**: `ALLOWED_PARENT_USER_IDS` (쉼표 구분 숫자 ID), `DISPLAY_TZ_OFFSET_HOURS` (베트남 `7` / 한국 `9`), `AUTO_CLEANUP_DAYS` (기본 `90`)
- **Cron Trigger (선택)**: `0 3 * * *` (매일 1회 90일 지난 기록 자동 정리)

---

## 6. 개발·운영 시 반드시 기억할 기술 함정 6가지

1. **Notion API 복합 필터 최대 2단계 제한**: `or → and → or` 3단계 중첩 시 400 에러 발생 → 반드시 `or → and` 2단계로 평탄화 유지.
2. **Notion Select 옵션 미존재 쿼리 오류**: DB에 `"채널"`/`"금지어"` 옵션이 한 번도 안 생긴 상태에서 `select.equals` 조회 시 400 에러 → 코드 내 `select option` 폴백 처리 유지.
3. **Telegram `callback_data` 64바이트 제한 & 사진 메시지 수정**: `<action>:<32hexPageId>`(36~38바이트) 형식 유지. `sendPhoto`로 보낸 메시지는 `editMessageText`가 아니라 반드시 `editMessageCaption`으로 수정.
4. **Edge vs Chrome 정책 이름 차이**: Edge에서 프로필 추가 차단은 `BrowserAddProfileEnabled` (Chrome의 `BrowserAddPersonEnabled`는 Edge에서 오류!).
5. **로컬 개발자 모드 vs 공식 스토어 강제 설치**: 로컬(Unpacked) 확장은 `DeveloperToolsAvailability = 2` 시 강제 비활성화되며 재시작 팝업이 뜨지만, **공식 스토어 강제 설치(`ExtensionInstallForcelist`)**에서는 `개발자 모드` OFF + `DeveloperToolsAvailability = 2`와 완벽히 공존.
6. **자기 자신 차단 방지 (`SAFE_DOMAINS`)**: Notion(`notion.com`, `notion.so`, `notion.site`)과 `cloudflare.com`은 금지어 텍스트가 화면에 노출되므로 반드시 `SAFE_DOMAINS`에 유지.

---

## 7. 향후 고도화 아이디어 (백로그)

- **v3 (AI 멀티모달 이미지 필터)**: 텍스트 키워드 외에 의심 웹페이지의 화면 캡처(`chrome.tabs.captureVisibleTab`) 1장을 Gemini Flash-Lite Vision API로 검사해 타투·폭력 사진을 문맥 기반으로 판별.
- **모바일 기기 확장**:
  - **아이패드**: iPadOS 스크린 타임(암호 잠금 + YouTube 앱 제한) + NextDNS(안드로이드/PC 웹에서 원격 제어).
  - **안드로이드**: Google Family Link + NextDNS(또는 비공개 DNS `family.cloudflare-dns.com`), 필요 시 Firefox Android(AMO 무료 등록)로 YTGuard 이식.
- **국제학교 공유 배포**: 현재 `Hidden` 상태인 Edge 스토어 확장을 `Public`으로 전환하면 링크 없이도 검색 설치 가능.
