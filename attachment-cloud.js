"use strict";

const attachmentCloud = (() => {
  const chunkBytes = 3_000_000;
  const maxBytes = 1_000_000_000;
  const fileId = /^[a-zA-Z0-9_-]{1,100}$/;
  const encoder = new TextEncoder();
  const hex = (bytes) => Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const hash = (text) => crypto.subtle.digest("SHA-256", encoder.encode(text));

  function endpointUrl(value) {
    const url = new URL(value);
    const isLocal = url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    if ((!isLocal && url.protocol !== "https:") || url.username || url.password || url.search || url.hash) {
      throw new Error("올바른 HTTPS 저장소 주소를 입력해 주세요.");
    }
    return url;
  }

  async function connect(endpoint, code, syncKey) {
    const url = endpointUrl(endpoint);
    if (!/^[a-f0-9]{128}$/.test(code) || !syncKey) throw new Error("저장소 연결 코드와 메모 동기화 코드가 필요합니다.");
    const token = code.slice(0, 64);
    const secret = code.slice(64);
    const namespace = await hash(`my-memo-file-room-v1:${secret}:${syncKey}`);
    const room = hex(namespace);
    const keyBytes = await hash(`my-memo-file-cipher-v1:${secret}:${syncKey}`);
    const key = await crypto.subtle.importKey("raw", keyBytes, "AES-GCM", false, ["encrypt", "decrypt"]);

    function cipherOptions(iv, id, part) {
      return { name: "AES-GCM", iv, additionalData: encoder.encode(`v1:${room}:${id}:${part ?? "manifest"}`) };
    }

    async function encrypt(data, id, part) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const payload = await crypto.subtle.encrypt(cipherOptions(iv, id, part), key, data);
      return new Blob([iv, payload]);
    }

    async function decrypt(response, id, part) {
      const encrypted = new Uint8Array(await response.arrayBuffer());
      return crypto.subtle.decrypt(cipherOptions(encrypted.subarray(0, 12), id, part), key, encrypted.subarray(12));
    }

    async function request(method, { id, part, cursor, body, signal, allowMissing = false } = {}) {
      const target = new URL(url);
      target.searchParams.set("room", room);
      if (id !== undefined) target.searchParams.set("file", id);
      if (part !== undefined) target.searchParams.set("part", part);
      if (cursor) target.searchParams.set("cursor", cursor);
      const headers = { Authorization: `Bearer ${token}` };
      if (body) headers["Content-Type"] = "application/octet-stream";
      const response = await fetch(target, {
        method, headers, body, signal, cache: "no-store", credentials: "omit", redirect: "error"
      });
      if (response.status === 401 || response.status === 403) throw new Error("저장소가 연결 코드를 허용하지 않았습니다.");
      if (allowMissing && response.status === 404) return null;
      if (!response.ok) throw new Error(`저장소에 연결할 수 없습니다 (HTTP ${response.status}).`);
      return response;
    }

    async function catalog(previous = new Map(), signal) {
      const records = new Map();
      const seenCursors = new Set();
      let cursor;
      do {
        const page = await (await request("GET", { cursor, signal })).json();
        for (const id of page.ids) {
          if (!fileId.test(id)) continue;
          let record = previous.get(id);
          if (!record) {
            const response = await request("GET", { id, signal, allowMissing: true });
            if (!response) continue;
            record = JSON.parse(new TextDecoder().decode(await decrypt(response, id)));
            if (record.id !== id || typeof record.noteId !== "string" || typeof record.name !== "string" ||
                !Number.isSafeInteger(record.size) || record.size < 0 || record.size > maxBytes ||
                !Number.isFinite(record.createdAt)) throw new Error("첨부 정보가 올바르지 않습니다.");
          }
          records.set(id, record);
        }
        cursor = page.cursor;
        if (cursor && seenCursors.has(cursor)) throw new Error("첨부 목록을 불러올 수 없습니다.");
        seenCursors.add(cursor);
      } while (cursor);
      return records;
    }

    async function upload(record, file, signal) {
      const { id, noteId, name, createdAt } = record;
      const size = file.size;
      if (!fileId.test(id) || size > maxBytes) throw new Error("첨부할 수 없는 파일입니다.");
      for (let offset = 0; offset < size; offset += chunkBytes) {
        const part = offset / chunkBytes;
        const plain = await file.slice(offset, offset + chunkBytes).arrayBuffer();
        await request("PUT", { id, part, body: await encrypt(plain, id, part), signal });
      }
      const body = await encrypt(encoder.encode(JSON.stringify({ id, noteId, name, size, createdAt })), id);
      await request("PUT", { id, body, signal });
    }

    async function download(record, signal) {
      const { id, size } = record;
      const parts = [];
      for (let offset = 0; offset < size; offset += chunkBytes) {
        const part = offset / chunkBytes;
        const plain = await decrypt(await request("GET", { id, part, signal }), id, part);
        if (plain.byteLength !== Math.min(chunkBytes, size - offset)) throw new Error("첨부 파일이 손상되었습니다.");
        parts.push(new Blob([plain]));
      }
      return new Blob(parts, { type: "application/octet-stream" });
    }

    return { scope: `${url.href}#${room}`, catalog, upload, download,
      remove: (id, signal) => request("DELETE", { id, signal }) };
  }

  return {
    connect,
    createCode: () => hex(crypto.getRandomValues(new Uint8Array(64))),
    tokenHash: async (code) => hex(await hash(code.slice(0, 64)))
  };
})();
