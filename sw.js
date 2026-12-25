"use strict";

// 앱 버전. 새 버전을 배포할 때 app.js 의 APP_VERSION 과 같은 값으로 함께 올린다.
// (app.js 가 이 파일을 받아 아래 VERSION 문자열을 읽고, 다르면 "새 버전" 안내를 띄운다)
const VERSION = "v40";
const CACHE_NAME = `my-memo-shell-${VERSION}`;
const APP_SHELL = [
  "./",
  "./index.html",
  "./style.css",
  "./app.js",
  "./drive-upload.js",
  "./manifest.json",
  "./icon.svg"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      // 브라우저 HTTP 캐시를 건너뛰고 서버에서 새로 받아 담는다(예전 파일이 새 캐시에 섞이지 않게)
      .then((cache) => cache.addAll(APP_SHELL.map((url) => new Request(url, { cache: "reload" }))))
      .catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys.filter((key) => key.startsWith("my-memo-shell-") && key !== CACHE_NAME).map((key) => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

// 같은 출처 요청은 HTTP 캐시(GitHub Pages 는 max-age=600)를 그대로 쓰지 않고 서버에 다시 확인한다.
// 페이지가 이미 "no-store"·"reload" 로 요청했으면 그 방식을 그대로 둔다.
function fetchFresh(req) {
  const cacheMode = req.cache === "no-store" || req.cache === "reload" ? req.cache : "no-cache";
  if (req.mode === "navigate") {
    // 페이지 이동 요청은 Request 를 복사하면 mode 가 바뀌므로 주소로 다시 요청한다.
    return fetch(req.url, { cache: cacheMode, credentials: "same-origin" }).then((res) =>
      // 리디렉트(예: /my-memo → /my-memo/)는 브라우저 주소도 바뀌도록 리디렉트로 돌려준다(상대 경로 보호)
      res.redirected ? Response.redirect(res.url, 302) : res
    );
  }
  return fetch(req, { cache: cacheMode });
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET" || req.cache === "no-store" || req.headers.has("Authorization")) return;

  const url = new URL(req.url);
  // Only cache same-origin app shell files; never intercept Google requests
  if (url.origin !== self.location.origin) return;
  // Google 로그인에서 돌아온 주소(일회용 코드 포함)는 캐시에 남기지 않는다.
  if (url.searchParams.has("state")) return;

  event.respondWith(
    fetchFresh(req)
      .then((res) => {
        if (res && res.status === 200 && res.type === "basic") {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, clone)).catch(() => {});
        }
        return res;
      })
      // 오프라인·네트워크 오류면 지금처럼 캐시로 대체
      .catch(() => caches.match(req).then((cached) => cached || caches.match("./index.html")))
  );
});
