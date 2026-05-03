import { readFileSync } from 'node:fs';
import path from 'node:path';
import fetch from 'node-fetch';

const UPLOAD_URL = 'https://kieai.redpandaai.co/api/file-stream-upload';

export async function uploadRefs(refs) {
  // refs = { C1: '/path/c1.jpg', C2: ..., C3: ..., C4: ... }
  // Returns { filePath: url } — keyed by file path, not creator
  const apiKey = process.env.KIE_API_KEY;
  if (!apiKey) throw new Error('KIE_API_KEY not set in environment');

  const cache = {};
  for (const [creator, filePath] of Object.entries(refs)) {
    if (!filePath) {
      console.log(`[B04] ${creator} — no ref image provided, skipping`);
      continue;
    }
    console.log(`[B04] Uploading ref for ${creator}: ${filePath}`);
    const url = await uploadFile(filePath, apiKey);
    cache[filePath] = url;
    console.log(`[B04] ${creator} → ${url}`);
  }
  return cache;
}

export async function uploadFilePath(filePath, apiKey) {
  return uploadFile(filePath, apiKey);
}

async function uploadFile(filePath, apiKey) {
  const resolved = path.resolve(filePath);
  const buffer = readFileSync(resolved);
  const filename = path.basename(resolved);
  const ext = path.extname(filename).toLowerCase();
  const mime = ext === '.png' ? 'image/png' : 'image/jpeg';

  // Build multipart form manually for Node 18+ compatibility
  const boundary = `----FormBoundary${Math.random().toString(36).slice(2)}`;
  const CRLF = '\r\n';
  const pathPart =
    `--${boundary}${CRLF}` +
    `Content-Disposition: form-data; name="uploadPath"${CRLF}${CRLF}` +
    `nalena/refs${CRLF}`;
  const header =
    `--${boundary}${CRLF}` +
    `Content-Disposition: form-data; name="file"; filename="${filename}"${CRLF}` +
    `Content-Type: ${mime}${CRLF}${CRLF}`;
  const footer = `${CRLF}--${boundary}--${CRLF}`;

  const body = Buffer.concat([
    Buffer.from(pathPart, 'binary'),
    Buffer.from(header, 'binary'),
    buffer,
    Buffer.from(footer, 'binary'),
  ]);

  const res = await fetch(UPLOAD_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
      'Content-Length': String(body.length),
    },
    body,
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Upload failed for ${filename}: ${res.status} ${text}`);
  }

  const json = await res.json();
  const url = json?.data?.downloadUrl ?? json?.data?.fileUrl ?? json?.fileUrl ?? json?.downloadUrl;
  if (!url) throw new Error(`Upload response missing URL for ${filename}: ${JSON.stringify(json)}`);
  return url;
}
