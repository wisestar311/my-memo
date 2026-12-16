"use strict";

(() => {
  const folder = "17tBq8kzFsCWL4ZpAmiAggqgQ4joZ9IrO";
  const scope = "https://www.googleapis.com/auth/drive.file";
  const get = id => document.getElementById(id);
  const client = get("drive-client");
  const key = get("drive-picker-key");
  const connect = get("drive-connect");
  const upload = get("drive-upload");
  const status = get("drive-status");
  const sessionKey = "my-memo-drive-tab-v1";
  let session;
  let sdk;
  let busy = false;

  try {
    client.value = localStorage.getItem("drive-public-client") || "";
    key.value = localStorage.getItem("drive-public-picker-key") || "";
  } catch { /* 입력한 설정으로 현재 창에서 연결할 수 있다. */ }
  get("drive-setup").open = !client.value || !key.value;

  function clearSession() {
    session = null;
    try { sessionStorage.removeItem(sessionKey); } catch { /* 탭 저장소 사용 불가 */ }
  }

  try {
    const cached = JSON.parse(sessionStorage.getItem(sessionKey));
    if (cached?.token && cached.expires > Date.now() && cached.client === client.value && cached.folder === folder) {
      session = cached;
      status.textContent = "동기화 파일 폴더 연결됨 · 업로드할 파일을 선택하세요.";
    } else {
      clearSession();
    }
  } catch { clearSession(); }
  controls();
  get("drive-disconnect").onclick = () => {
    clearSession();
    controls();
    status.textContent = "이 탭의 Drive 연결을 해제했습니다.";
  };

  function script(url, ready) {
    if (ready()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const el = document.createElement("script");
      el.src = url;
      el.onload = resolve;
      el.onerror = () => {
        el.remove();
        reject(new Error("Google 연결 모듈을 불러오지 못했습니다."));
      };
      document.head.append(el);
    });
  }

  function controls() {
    get("drive-storage").setAttribute("aria-busy", String(busy));
    get("drive-disconnect").disabled = busy || !session;
    connect.disabled = busy;
    upload.disabled = busy || !session;
    client.disabled = key.disabled = busy;
  }

  async function prepare() {
    if (!sdk) sdk = Promise.all([
      script("https://accounts.google.com/gsi/client", () => window.google?.accounts?.oauth2),
      script("https://apis.google.com/js/api.js", () => window.gapi)
        .then(() => new Promise((resolve, reject) => {
          const failed = () => reject(new Error("폴더 선택기를 열 수 없습니다. 연결 상태를 확인하고 다시 시도하세요."));
          gapi.load("picker", { callback: resolve, onerror: failed, timeout: 15000, ontimeout: failed });
        }))
    ]).catch(error => { sdk = null; throw error; });
    return sdk;
  }

  function authorize(id) {
    return new Promise((resolve, reject) => {
      google.accounts.oauth2.initTokenClient({
        client_id: id, scope, include_granted_scopes: false,
        callback: r => r.access_token ? resolve(r) : reject(new Error("Google 계정 승인이 필요합니다.")),
        error_callback: () => reject(new Error("Google 로그인 창을 확인하고 다시 연결하세요."))
      }).requestAccessToken();
    });
  }

  function chooseFolder(credentials, project) {
    return new Promise((resolve, reject) => {
      const view = new google.picker.DocsView(google.picker.ViewId.FOLDERS)
        .setIncludeFolders(true).setSelectFolderEnabled(true).setMimeTypes("application/vnd.google-apps.folder");
      const picker = new google.picker.PickerBuilder().setAppId(project).setDeveloperKey(key.value.trim())
        .setOAuthToken(credentials.access_token).setOrigin(location.origin).addView(view)
        .setTitle("‘동기화 파일’ 폴더를 선택하세요").setCallback(data => {
          if (data.action === "picked") {
            picker.dispose();
            if (data.docs[0]?.id === folder) resolve();
            else reject(new Error("지정한 ‘동기화 파일’ 폴더를 선택하세요."));
          } else if (data.action === "error") {
            picker.dispose();
            reject(new Error("폴더 선택기에 연결하지 못했습니다. Google 앱 설정과 Picker API 키를 확인하세요."));
          } else if (data.action === "cancel") {
            picker.dispose();
            reject(new Error("폴더 선택을 취소했습니다."));
          }
        }).build();
      picker.setVisible(true);
    });
  }

  async function driveRequest(url, options = {}) {
    const response = await fetch(url, { ...options, headers: {
      ...options.headers, Authorization: "Bearer " + session.token
    } });
    if (response.status === 401) {
      clearSession();
      throw new Error("Google 연결이 만료되었습니다. 다시 연결하세요.");
    }
    if (!response.ok) {
      const error = new Error("Drive 요청 실패 (" + response.status + "). 폴더 권한과 저장 용량을 확인하세요.");
      error.status = response.status;
      throw error;
    }
    return response;
  }

  // 로그인 팝업은 사용자 클릭에서 바로 열리도록 SDK를 미리 준비한다.
  get("long-term").addEventListener("toggle", () => {
    if (get("long-term").open) prepare().catch(error => { status.textContent = error.message; });
  });
  connect.onclick = async () => {
    const id = client.value.trim();
    const project = /^(\d+)-[\w-]+\.apps\.googleusercontent\.com$/.exec(id)?.[1];
    if (!project || !key.value.trim()) {
      get("drive-setup").open = true;
      status.textContent = "Google 앱 설정에서 웹 클라이언트 ID와 브라우저용 Picker API 키를 입력하세요.";
      return;
    }
    busy = true;
    clearSession();
    controls();
    try {
      await prepare();
      const credentials = await authorize(id);
      session = { token: credentials.access_token, expires: Date.now() + Number(credentials.expires_in) * 1000 };
      const url = "https://www.googleapis.com/drive/v3/files/" + folder + "?supportsAllDrives=true&fields=id,trashed,capabilities(canAddChildren)";
      let info;
      try {
        info = await driveRequest(url);
      } catch (error) {
        if (!session || ![403, 404].includes(error.status)) throw error;
        await chooseFolder(credentials, project);
        info = await driveRequest(url);
      }
      const metadata = await info.json();
      if (metadata.trashed || !metadata.capabilities?.canAddChildren) throw new Error("이 계정에는 폴더에 파일을 추가할 권한이 없습니다.");
      try {
        sessionStorage.setItem(sessionKey, JSON.stringify({ ...session, client: id, folder }));
      } catch { /* 현재 창에서만 연결 유지 */ }
      try {
        localStorage.setItem("drive-public-client", id);
        localStorage.setItem("drive-public-picker-key", key.value.trim());
      } catch { /* 현재 세션에서는 계속 사용할 수 있다. */ }
      get("drive-setup").open = false;
      status.textContent = "동기화 파일 폴더 연결됨 · 업로드할 파일을 선택하세요.";
    } catch (error) {
      clearSession();
      status.textContent = error.message;
    } finally {
      busy = false;
      controls();
    }
  };
  upload.onclick = () => {
    if (!session || Date.now() >= session.expires) {
      clearSession();
      controls();
      status.textContent = "Google 연결이 만료되었습니다. 다시 연결하세요.";
      return;
    }
    get("drive-file").click();
  };
  get("drive-file").onchange = async event => {
    const file = event.target.files[0];
    event.target.value = "";
    if (!file || busy || !session) return;
    busy = true;
    controls();
    status.textContent = file.name + " 업로드 중…";
    try {
      const mime = file.type || "application/octet-stream";
      const metadata = { name: file.name, parents: [folder], mimeType: mime };
      const options = { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(metadata) };
      const query = "supportsAllDrives=true&fields=id,parents";
      let response;
      if (!file.size) {
        response = await driveRequest("https://www.googleapis.com/drive/v3/files?" + query, options);
      } else {
        options.headers["X-Upload-Content-Type"] = mime;
        options.headers["X-Upload-Content-Length"] = String(file.size);
        const start = await driveRequest("https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&" + query, options);
        const location = start.headers.get("Location");
        if (!location || new URL(location).origin !== "https://www.googleapis.com") throw new Error("Google 업로드 주소를 확인할 수 없습니다.");
        response = await driveRequest(location, { method: "PUT", headers: { "Content-Type": mime }, body: file });
      }
      const saved = await response.json();
      if (!saved.id || !saved.parents?.includes(folder)) throw new Error("저장 위치를 확인하지 못했습니다. 폴더를 열어 확인하세요.");
      status.textContent = file.name + " · 동기화 파일 폴더에 저장했습니다.";
    } catch (error) {
      status.textContent = error.message + " 다시 전송하기 전에 폴더를 확인하세요.";
    } finally {
      busy = false;
      controls();
    }
  };
})();
