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
  let paused = false; // ‘Drive 연결 해제’를 누른 뒤에는 이 탭에서 자동으로 다시 연결하지 않는다.
  const keeper = window.myMemoDrive; // 로그인 유지(app.js). session.kept 이면 토큰을 여기서 받는다.
  const connectedText = "동기화 파일 폴더 연결됨 · 업로드할 파일을 선택하세요.";
  const folderUrl = "https://www.googleapis.com/drive/v3/files/" + folder + "?supportsAllDrives=true&fields=id,trashed,capabilities(canAddChildren)";
  const expired = () => !session || (!session.kept && Date.now() >= session.expires);

  // 저장된 Google 앱 설정을 입력란에 채운다. 동기화로 다른 기기의 설정을 받거나
  // 다른 탭에서 바뀌었을 때도 다시 읽는다(입력 중이거나 연결 중이면 건드리지 않는다).
  function loadConfig() {
    if (busy || [client, key].includes(document.activeElement)) return;
    try {
      client.value = localStorage.getItem("drive-public-client") || "";
      key.value = localStorage.getItem("drive-public-picker-key") || "";
    } catch { /* 입력한 설정으로 현재 창에서 연결할 수 있다. */ }
    get("drive-setup").open = !client.value || !key.value;
  }
  loadConfig();

  const clientPattern = /^(\d+)-[\w-]+\.apps\.googleusercontent\.com$/;
  const keyPattern = /^[A-Za-z0-9_-]{20,100}$/;

  // 설정을 이 브라우저에 저장하고, 메모 동기화(app.js)가 연결된 기기에 보내도록 알린다.
  function saveConfig(id, apiKey) {
    try {
      const changed = localStorage.getItem("drive-public-client") !== id ||
        localStorage.getItem("drive-public-picker-key") !== apiKey;
      localStorage.setItem("drive-public-client", id);
      localStorage.setItem("drive-public-picker-key", apiKey);
      // 처음 저장하거나 값이 바뀌었을 때만 시각을 올려, 다른 기기와 비교할 때 최신 설정이 이기게 한다.
      if (changed || !localStorage.getItem("drive-public-updated")) localStorage.setItem("drive-public-updated", String(Date.now()));
      document.dispatchEvent(new CustomEvent("drive-config-saved"));
      return true;
    } catch {
      return false; /* 현재 창에서는 입력한 값으로 계속 연결할 수 있다. */
    }
  }

  get("drive-save").onclick = () => {
    const id = client.value.trim();
    const apiKey = key.value.trim();
    if (!clientPattern.test(id)) {
      status.textContent = "웹 클라이언트 ID는 ‘숫자-문자.apps.googleusercontent.com’ 형식이어야 합니다.";
      client.focus();
      return;
    }
    if (!keyPattern.test(apiKey)) {
      status.textContent = "Picker API 키 형식을 확인하세요(영문·숫자·_·-, 20자 이상).";
      key.focus();
      return;
    }
    client.value = id;
    key.value = apiKey;
    status.textContent = saveConfig(id, apiKey)
      ? "Google 앱 설정을 저장했습니다. 메모 동기화가 연결되어 있으면 다른 기기에도 보냅니다."
      : "이 브라우저에 저장하지 못했습니다. 사이트 데이터 저장이 허용되어 있는지 확인하세요.";
  };
  document.addEventListener("drive-config-received", loadConfig);
  window.addEventListener("storage", event => {
    if (event.key === null || event.key.startsWith("drive-public-")) loadConfig();
  });

  function clearSession() {
    session = null;
    try { sessionStorage.removeItem(sessionKey); } catch { /* 탭 저장소 사용 불가 */ }
  }

  try {
    const cached = JSON.parse(sessionStorage.getItem(sessionKey));
    if (cached?.token && cached.expires > Date.now() && cached.client === client.value && cached.folder === folder) {
      session = cached;
      status.textContent = connectedText;
    } else {
      clearSession();
    }
  } catch { clearSession(); }
  controls();
  get("drive-disconnect").onclick = () => {
    paused = true;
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
    client.disabled = key.disabled = get("drive-save").disabled = busy;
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

  async function driveRequest(url, options = {}, renew = false) {
    if (session.kept) {
      const token = await keeper.token({ renew });
      if (!token) {
        clearSession();
        throw new Error("Google 연결이 끊겼습니다. 다시 연결하세요.");
      }
      session.token = token;
    }
    const response = await fetch(url, { ...options, headers: {
      ...options.headers, Authorization: "Bearer " + session.token
    } });
    if (response.status === 401 && session.kept && !renew) return driveRequest(url, options, true);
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

  async function checkFolder(response) {
    const metadata = await response.json();
    if (metadata.trashed || !metadata.capabilities?.canAddChildren) throw new Error("이 계정에는 폴더에 파일을 추가할 권한이 없습니다.");
  }

  // 로그인 유지가 켜져 있으면 ‘오래 보관’을 펼칠 때 누르지 않아도 연결한다.
  async function autoConnect() {
    if (busy || session || paused || !keeper?.kept(client.value.trim())) return;
    busy = true;
    controls();
    status.textContent = "Google Drive에 연결하는 중…";
    try {
      if (!await keeper.token()) {
        status.textContent = "‘Google 계정 연결’을 한 번 눌러 파일 권한을 허용하면, 오래 보관도 다시 로그인하지 않아도 됩니다.";
        return;
      }
      session = { kept: true };
      await checkFolder(await driveRequest(folderUrl));
      status.textContent = connectedText;
    } catch (error) {
      clearSession();
      status.textContent = [403, 404].includes(error.status)
        ? "‘Google 계정 연결’을 누르고 ‘동기화 파일’ 폴더를 한 번 선택하세요."
        : error.message;
    } finally {
      busy = false;
      controls();
    }
  }

  // 로그인 팝업은 사용자 클릭에서 바로 열리도록 SDK를 미리 준비한다.
  get("long-term").addEventListener("toggle", () => {
    if (!get("long-term").open) return;
    const kept = keeper?.kept(client.value.trim());
    prepare().catch(error => { if (!kept) status.textContent = error.message; });
    autoConnect();
  });
  connect.onclick = async () => {
    const id = client.value.trim();
    const project = clientPattern.exec(id)?.[1];
    if (!project || !key.value.trim()) {
      get("drive-setup").open = true;
      status.textContent = "Google 앱 설정에서 웹 클라이언트 ID와 브라우저용 Picker API 키를 입력하세요.";
      return;
    }
    busy = true;
    paused = false;
    clearSession();
    controls();
    try {
      if (keeper?.kept(id)) {
        if (!await keeper.token()) {
          status.textContent = "Google 화면으로 이동합니다…";
          keeper.relogin();
          return;
        }
        session = { kept: true };
      } else {
        await prepare();
        const credentials = await authorize(id);
        session = { token: credentials.access_token, expires: Date.now() + Number(credentials.expires_in) * 1000 };
      }
      let info;
      try {
        info = await driveRequest(folderUrl);
      } catch (error) {
        if (!session || ![403, 404].includes(error.status)) throw error;
        await prepare();
        await chooseFolder({ access_token: session.token }, project);
        info = await driveRequest(folderUrl);
      }
      await checkFolder(info);
      // 로그인 유지 중이면 토큰을 app.js 가 관리하므로 탭에 따로 저장하지 않는다.
      if (!session.kept) {
        try {
          sessionStorage.setItem(sessionKey, JSON.stringify({ ...session, client: id, folder }));
        } catch { /* 현재 창에서만 연결 유지 */ }
      }
      saveConfig(id, key.value.trim());
      get("drive-setup").open = false;
      status.textContent = connectedText;
    } catch (error) {
      clearSession();
      status.textContent = error.message;
    } finally {
      busy = false;
      controls();
    }
  };
  upload.onclick = () => {
    if (expired()) {
      clearSession();
      controls();
      status.textContent = "Google 연결이 만료되었습니다. 다시 연결하세요.";
      return;
    }
    get("drive-file").click();
  };
  // 파일 하나를 지정한 폴더에 올린다. 실패하면 오류를 던진다.
  async function uploadOne(file) {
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
  }

  // 고르거나 끌어다 놓은 파일을 차례로 올린다. 실패한 파일에서 멈추고 앞의 파일은 그대로 둔다.
  async function uploadFiles(files) {
    if (!files.length || busy) return;
    if (expired()) {
      clearSession();
      controls();
      status.textContent = "먼저 Google 계정 연결을 누르세요. 연결 후 파일을 올릴 수 있습니다.";
      return;
    }
    busy = true;
    controls();
    let done = 0;
    try {
      for (const file of files) {
        status.textContent = (files.length > 1 ? `(${done + 1}/${files.length}) ` : "") + file.name + " 업로드 중…";
        await uploadOne(file);
        done++;
      }
      status.textContent = files.length > 1
        ? files.length + "개 파일을 동기화 파일 폴더에 저장했습니다."
        : files[0].name + " · 동기화 파일 폴더에 저장했습니다.";
    } catch (error) {
      status.textContent = (done ? done + "개 저장 후 멈춤 · " : "") + error.message + " 다시 전송하기 전에 폴더를 확인하세요.";
    } finally {
      busy = false;
      controls();
    }
  }

  get("drive-file").onchange = event => {
    const files = [...event.target.files];
    event.target.value = "";
    uploadFiles(files);
  };

  // 오래 보관 영역에 파일을 끌어다 놓으면 폴더에 올린다.
  const storage = get("drive-storage");
  const hasFiles = event => [...(event.dataTransfer?.types || [])].includes("Files");
  let dragDepth = 0;
  // 놓을 자리를 조금 벗어나도 브라우저가 파일을 열며 앱 화면을 떠나지 않게 막는다.
  for (const type of ["dragover", "drop"]) {
    window.addEventListener(type, event => { if (hasFiles(event)) event.preventDefault(); });
  }
  storage.addEventListener("dragenter", event => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    dragDepth++;
    storage.classList.add("is-drop-target");
  });
  storage.addEventListener("dragover", event => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = session && !busy ? "copy" : "none";
  });
  storage.addEventListener("dragleave", () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) storage.classList.remove("is-drop-target");
  });
  storage.addEventListener("drop", event => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    dragDepth = 0;
    storage.classList.remove("is-drop-target");
    uploadFiles([...event.dataTransfer.files]);
  });

  // ‘오래 보관’을 펼칠 때 Drive 폴더를 새 탭으로 연다(클릭 안에서 열어야 팝업 차단을 피한다).
  get("long-term").querySelector("summary").addEventListener("click", () => {
    if (!get("long-term").open) window.open(get("drive-folder-link").href, "_blank", "noopener");
  });
})();
