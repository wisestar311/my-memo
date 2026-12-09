import { createHash, timingSafeEqual } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { del, get, list, put } from "@vercel/blob";

const ROOM = /^[a-f0-9]{64}$/;
const FILE = /^[a-zA-Z0-9_-]{1,100}$/;
const PART = /^(?:0|[1-9]\d{0,2})$/;
const MAX_PART = 333;
const BLOB_ACCESS = { access: "private" };

async function readBody(req, limit) {
  if (Buffer.isBuffer(req.body)) return req.body.length <= limit ? req.body : null;
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

export default async function handler(req, res) {
  const origin = process.env.MEMO_ORIGIN || "https://wisestar311.github.io";
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Vary", "Origin");
  if (req.headers.origin && req.headers.origin !== origin) return res.status(403).end();
  res.setHeader("Access-Control-Allow-Origin", origin);
  if (req.method === "OPTIONS") {
    res.setHeader("Access-Control-Allow-Headers", "authorization, content-type");
    res.setHeader("Access-Control-Allow-Methods", "GET, PUT, DELETE, OPTIONS");
    return res.status(204).end();
  }

  const expected = process.env.MEMO_ATTACHMENT_TOKEN_SHA256;
  if (!ROOM.test(expected ?? "")) return res.status(503).end();
  const authorization = req.headers.authorization ?? "";
  if (!/^Bearer [a-f0-9]{64}$/.test(authorization)) return res.status(401).end();
  const digest = createHash("sha256").update(authorization.slice(7)).digest();
  if (!timingSafeEqual(digest, Buffer.from(expected, "hex"))) return res.status(401).end();

  const query = new URL(req.url, "http://localhost").searchParams;
  const room = query.get("room") ?? "";
  const file = query.get("file");
  const part = query.get("part");
  if (!ROOM.test(room) || (file !== null && !FILE.test(file)) ||
      (part !== null && (!file || !PART.test(part) || Number(part) > MAX_PART))) {
    return res.status(400).end();
  }

  const catalog = `memo-files/v1/${room}/catalog/`;
  const chunks = `memo-files/v1/${room}/chunks/${file}/`;
  const manifest = catalog + file;
  const path = part === null ? manifest : chunks + part;
  try {
    if (req.method === "GET" && file === null) {
      const { blobs, cursor } = await list({ prefix: catalog, cursor: query.get("cursor") || undefined });
      return res.status(200).json({ ids: blobs.map(blob => blob.pathname.slice(catalog.length)), cursor });
    }
    if (req.method === "GET") {
      const result = await get(path, { ...BLOB_ACCESS, useCache: false });
      if (!result || result.statusCode !== 200) return res.status(404).end();
      res.setHeader("Content-Type", "application/octet-stream");
      await pipeline(Readable.fromWeb(result.stream), res);
      return;
    }
    if (req.method === "PUT" && file) {
      const limit = part === null ? 32_768 : 3_000_028;
      const body = await readBody(req, limit);
      if (!body || body.length < 28) return res.status(413).end();
      await put(path, body, {
        ...BLOB_ACCESS,
        addRandomSuffix: false,
        allowOverwrite: true,
        contentType: "application/octet-stream"
      });
      return res.status(204).end();
    }
    if (req.method === "DELETE" && file && part === null) {
      const { blobs: files } = await list({ prefix: chunks, limit: MAX_PART + 1 });
      await del([manifest, ...files.map(blob => blob.pathname)]);
      return res.status(204).end();
    }
    return res.status(405).end();
  } catch {
    if (res.headersSent) return res.destroy();
    return res.status(502).end();
  }
}
