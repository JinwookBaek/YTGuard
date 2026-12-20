# Microsoft Edge Add-ons Store 제출 가이드 (YTGuard v2.2.0)

이 문서는 **Microsoft Partner Center (Edge Add-ons)**에 YTGuard를 등록할 때 그대로 복사·붙여넣기 할 수 있는 제출 정보와 심사 통과 체크리스트입니다.

---

## 1. 사전 준비 (무료 $0)
1. [Microsoft Partner Center — Edge 프로그램](https://partner.microsoft.com/en-us/dashboard/microsoftedge/overview) 접속 후 개인 Microsoft 계정으로 무료 개발자 등록.
2. **Create new extension** 클릭.

---

## 2. 업로드할 패키지 & 이미지
- **Package (.zip)**: `dist/YTGuard-edge-store-v2.2.0.zip` *(개인 토큰·`config.js` 시크릿이 완전히 제외된 클린 패키지)*
- **Store Logo (300×300 PNG)**: `store_assets/logo_300x300.png`
- **Screenshots (1280×800 권장)**:
  1. YouTube 홈 검색 배너 화면 (`Search for a video to watch!`)
  2. YouTube 승인 요청 화면 (`Ask your parent to watch this video`)
  3. Parent Settings (`options.html`) 화면

---

## 3. Store Listing 복사·붙여넣기 정보

- **Extension Name**:
  ```text
  YTGuard - Parental Control for YouTube & Web
  ```
- **Short Description (Summary)**:
  ```text
  Distraction-free YouTube & web content filter with real-time parent approval via your own Telegram & Notion.
  ```
- **Detailed Description**:
  ```text
  YTGuard helps parents create a focused, safe browsing environment for children on Microsoft Edge.

  Key Features:
  - Distraction-Free YouTube: Automatically hides the Home recommendation feed, YouTube Shorts, sidebar recommendations, comments, and hover video previews while keeping YouTube Search available for homework.
  - Parent Approval Workflow: Unapproved videos are paused and locked until a parent approves them (30 min, 1 hour, single video, or entire educational channel whitelist) via their own self-hosted Cloudflare Worker + Telegram Bot + Notion database.
  - Google Search & Web Content Filter: Filters restricted topics (such as tattoos, violence, and adult terms) in Google Search queries, search results, and general webpages, with parent approval requests for false positives.
  - Parent Settings with PIN Lock: Configure your Worker URL, Device API Key, Teacher Notice contact, and an optional Parent PIN directly inside the extension Options page.
  - Privacy-First: Zero developer servers, zero ads, and zero third-party tracking. All approval data stays strictly inside your own Cloudflare Worker, Notion, and Telegram accounts.
  ```
- **Category**: `Productivity` (또는 `Accessibility`)
- **Visibility (공개 범위 선택)**:
  - 다른 부모님/선생님에게 링크로만 배포하고 싶다면 **`Hidden` (숨김)** 선택 (검색 노출 X, 링크 & `ExtensionInstallForcelist` 설치 O)
  - 누구나 검색해 쓰게 하려면 **`Public` (공개)** 선택
- **Privacy Policy URL**:
  ```text
  https://github.com/JinwookBaek/YTGuard/blob/main/PRIVACY.md
  ```
- **Website URL**:
  ```text
  https://github.com/JinwookBaek/YTGuard
  ```

---

## 4. Notes for Certification (심사관용 테스트 안내 — 그대로 복사!)
> 아래 내용을 Partner Center의 **Notes for certification** 칸에 붙여넣으면 심사관이 백엔드 설정 없이도 즉시 핵심 기능을 검증할 수 있습니다.

```text
Thank you for reviewing YTGuard.

YTGuard is a self-hosted parental control extension. Out of the box (without configuring any external backend), you can immediately test the core filtering features:

1. YouTube Distraction Blocking:
   - Visit https://www.youtube.com -> The Home recommendation feed and Shorts are hidden, and a clean "Search for a video to watch!" guide is shown.
   - Visit https://www.youtube.com/shorts/ -> Blocked with a "Shorts Blocked" screen.
   - Open any YouTube video -> Playback is locked and prompts to open Parent Settings (if Worker URL is not configured yet) or request approval.

2. Google Search & Web Content Filtering (works locally without external backend):
   - Visit https://www.google.com/search?q=tattoo -> Immediately blocked by the local keyword filter ("This search topic is restricted").
   - Search an innocent term on Google; any individual result containing restricted keywords is hidden locally.

3. Parent Settings Page:
   - Click the YTGuard toolbar icon (or Extension Options) to open options.html.
   - Parents can enter their own Cloudflare Worker URL and Device API Key (for optional Telegram/Notion approval workflow), toggle YouTube Search / Web Filter, customize the Teacher Notice, and set an optional Parent PIN.

Privacy Note: No data is sent to any developer server. All optional approval API calls go solely to the parent's own self-hosted Cloudflare Worker URL configured in Options.
```

---

## 5. 스토어 승인 완료 후! 아이 노트북 영구 강제 설치 (팝업 영원히 제거!)

스토어 심사가 통과되면 Partner Center에서 **32자리 공식 스토어 확장 ID**가 발급됩니다. 아이 노트북에서 아래 4단계만 실행하면 **개발자 모드 OFF + 팝업 영원히 제거 + 아이가 끄기/삭제 불가** 상태가 완성됩니다!

1. 기존 로컬(압축 풀린) YTGuard 제거 및 **`개발자 모드` OFF**
2. 관리자 명령 프롬프트에서 공식 스토어 강제 설치 등록:
   ```bat
   reg add "HKLM\SOFTWARE\Policies\Microsoft\Edge\ExtensionInstallForcelist" /v 1 /t REG_SZ /d "lkdchmfimiolflgmjapnbmblhdhmogjo;https://edge.microsoft.com/extensionwebstorebase/v1/crx" /f
   ```
3. *(선택)* 이제 `개발자 모드`가 필요 없으므로 F12 차단도 다시 켜고, `edge://extensions` 차단은 유지하거나 해제 가능:
   ```bat
   reg add "HKLM\SOFTWARE\Policies\Microsoft\Edge" /v DeveloperToolsAvailability /t REG_DWORD /d 2 /f
   ```
4. Edge 재시작 → YTGuard가 자동 강제 설치됨 → 툴바 YTGuard 아이콘 클릭 → **`WORKER_URL`**, **`DEVICE_API_KEY`**, **부모님 PIN 번호** 입력 후 저장하면 끝!
