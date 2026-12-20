// ============================================================================
// YTGuard 설정 템플릿 파일
// 이 파일을 복사하여 같은 폴더에 "config.js" 이름으로 저장한 뒤 값을 수정하세요.
// 상세 설정 방법은 README.md 를 참고하세요.
// ============================================================================

const YTGUARD_CONFIG = Object.freeze({
  // 1. 기기 이름 (텔레그램 승인 요청 메시지에 표시됩니다)
  DEVICE_NAME: "Child Laptop",

  // 2. Telegram 설정 (직접 모드 사용 시 입력 / Cloudflare Workers 모드 사용 시 "" 로 비워두세요)
  TELEGRAM_BOT_TOKEN: "",
  TELEGRAM_CHAT_ID: "",
  ALLOWED_PARENT_USER_IDS: [],

  // 3. Notion 설정 (직접 모드 사용 시 입력 / Cloudflare Workers 모드 사용 시 "" 로 비워두세요)
  NOTION_TOKEN: "",
  NOTION_DATABASE_ID: "",
  NOTION_API_VERSION: "2022-06-28",

  // 4. 기능 및 동작 옵션
  ALLOW_SEARCH: true,
  CACHE_TTL_SECONDS: 120,
  REQUEST_COOLDOWN_SECONDS: 60,
  TELEGRAM_POLL_TIMEOUT_SECONDS: 20,
  AUTO_CLEANUP_DAYS: 90,

  // 4-B. Cloudflare Workers 중계 모드 설정 (권장 - 여러 기기 동시 사용 & 토큰 은닉)
  WORKER_URL: "YOUR_CLOUDFLARE_WORKER_URL", // 예: "https://ytguard-worker.your-subdomain.workers.dev"
  DEVICE_API_KEY: "YOUR_DEVICE_API_KEY",    // Cloudflare Worker Secrets의 DEVICE_API_KEY와 동일하게 입력

  // 5. 빠른 요청 사유 버튼 목록 (자녀 화면 영문 버튼)
  QUICK_REASONS: [
    "Homework",
    "Class Video",
    "Science / Math",
    "Music / Art"
  ],

  // 6. 국제학교 선생님 안내 및 연락처 (유튜브 홈 배너와 승인 요청 화면 하단에 표시됩니다)
  TEACHER_NOTICE: {
    ENABLED: true,
    TITLE: "For Teachers",
    MESSAGE:
      "This laptop uses YTGuard, a parent-managed YouTube filter. Educational channels and class videos can be approved instantly by parents. Interested in this system or need a channel whitelisted?",
    CONTACT: "Contact parent: your-email@example.com"
  },

  // 7. v2: 구글 검색 및 일반 웹페이지 유해 콘텐츠(타투·폭력·성인물 등) 필터 설정
  WEB_FILTER: {
    ENABLED: true,
    SAFE_DOMAINS: [
      "youtube.com",
      "youtu.be",
      "youtube-nocookie.com",
      "notion.so",
      "notion.site",
      "notion.com",
      "cloudflare.com",
      "khanacademy.org",
      "wikipedia.org",
      "britannica.com",
      "classroom.google.com",
      "docs.google.com",
      "drive.google.com",
      "slides.google.com",
      "sheets.google.com",
      "quizlet.com",
      "duolingo.com",
      "readinggate.com"
    ],
    // Notion에 금지어가 등록되기 전 오프라인 폴백용 기본 금지어
    BLOCKED_KEYWORDS: [
      "tattoo", "tattoos", "tattooed", "tattooing", "타투", "문신", "이레즈미",
      "gore", "gory", "beheading", "dismember", "brutal fight", "street fight",
      "bloodbath", "massacre", "self-harm", "suicide", "살인", "참수", "고어",
      "폭행", "잔인한", "유혈", "자해", "자살",
      "porn", "porno", "xxx", "nsfw", "hentai", "야동", "성인물", "포르노"
    ],
    BLOCK_SCORE_THRESHOLD: 3,
    SYNC_INTERVAL_SECONDS: 300
  }
});

if (typeof globalThis !== "undefined") {
  globalThis.YTGUARD_CONFIG = YTGUARD_CONFIG;
}
