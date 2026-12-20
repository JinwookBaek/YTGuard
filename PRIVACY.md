# Privacy Policy — YTGuard

**Effective Date:** December 20, 2026

YTGuard ("the Extension") is an open-source parental control browser extension designed to help parents manage YouTube viewing and filter inappropriate web content for their children.

## 1. No Developer Data Collection
- The developer of YTGuard does **not** operate any central backend server.
- YTGuard does **not** collect, sell, rent, share, or transfer any personal data, browsing history, or analytics to the developer or any third-party advertising/tracking service.

## 2. How Data Is Processed (User-Owned Infrastructure Only)
All filtering and approval data is processed either **locally in your browser** or sent **exclusively to the self-hosted endpoint configured by the parent**:

- **Local Browser Processing**:
  - Hiding YouTube Home feed, Shorts, recommendations, and comments runs 100% locally in the browser.
  - Google Search query filtering and general webpage keyword scoring run 100% locally in the browser.
  - Parent preferences (Worker URL, Device API Key, display toggles, optional Parent PIN) are stored locally using `chrome.storage.local`.
- **Parent-Configured Self-Hosted Backend (Optional)**:
  - When a parent configures their own Cloudflare Worker URL (connected to their own Notion database and Telegram bot), the extension sends only the minimum metadata required to verify or request approval:
    - For YouTube videos: Video ID, video title, channel name/handle, and the child's optional approval reason.
    - For filtered webpages (only when the child clicks *Request Parent Approval*): Page hostname, URL, page title, matched filter keywords, and the child's optional reason.
  - This data is transmitted directly over HTTPS to the parent's own Cloudflare Worker and stored only in the parent's own Notion database and Telegram family chat.

## 3. Permissions Justification
- **`storage`**: Stores parent settings, temporary approval cache, and synced keyword lists locally.
- **`alarms` / `tabs`**: Keeps approval status synchronized across open tabs and enforces timed watch limits.
- **Host permissions (`youtube.com`, `*.workers.dev`, and webpage content scripts)**: Required to hide distracting YouTube elements, lock unapproved videos, filter Google Search results, and check webpage text locally against restricted keywords.

## 4. Data Retention & Deletion
- Local extension data is deleted immediately when you uninstall the extension.
- Records stored in the parent's own Notion database are under the parent's full control (and expired one-time/declined entries are automatically archived after 90 days by default).

## 5. Contact
For privacy questions or support, please open an issue on the project repository:
https://github.com/JinwookBaek/YTGuard

---

# 개인정보처리방침 (한국어 요약)

- **개발자 서버 수집 없음**: YTGuard는 개발자 서버로 어떠한 개인정보나 방문 기록도 수집·전송·판매하지 않으며, 광고나 추적 코드가 전혀 포함되어 있지 않습니다.
- **로컬 처리 및 부모님 개인 인프라 전용**: 유튜브 산만 요소 숨김, 구글 검색 및 웹페이지 키워드 검사는 브라우저 내부(로컬)에서 실행됩니다. 승인 요청 시 전송되는 최소 정보(영상 제목·채널·ID 또는 요청한 웹페이지 주소)는 **부모님이 직접 설정한 본인의 Cloudflare Worker, Notion DB, Telegram 가족방**으로만 전송됩니다.
- **삭제**: 확장 프로그램을 제거하면 브라우저 내 모든 설정과 캐시가 즉시 삭제됩니다.
