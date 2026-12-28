const CACHE_NAME = 'dist-20261228-211339';
const ASSET_VER = '20261228-211339';

// ============================================================================
// Private Vault 超高速 HTTP Range 206 ストリーミング復号エンジン (PVLT v3)
// - 鍵シートは Service Worker メモリ内のみに保持（ロック時に即時全破棄・永続化ゼロ）
// - 動画再生時にファイル全体をダウンロードせず、必要な 4MiB ずつ Google Drive から
//   HTTP Range 取得 → 0.001 秒で XOR 復号 → 206 Partial Content で即再生開始！
// ============================================================================
const STREAM_V3_HEADER_BYTES = 32;
const KEY_SHEET_MASK = 65535; // 64 KiB - 1
const MAX_RANGE_CHUNK_BYTES = 4 * 1024 * 1024; // 1回のRange取得上限 4 MiB（即再生＆省メモリ）

/** @type {Map<string, { driveFileId: string; plainSize: number; mimeType: string; keySheet: Uint8Array; accessToken: string }>} */
const activeStreams = new Map();

function xorInPlace(bytes, keySheet, plainOffset) {
  const len = bytes.byteLength;
  let i = 0;
  const startSheetOff = plainOffset & KEY_SHEET_MASK;
  if (
    (bytes.byteOffset & 3) === 0 &&
    (startSheetOff & 3) === 0 &&
    (keySheet.byteOffset & 3) === 0
  ) {
    const data32 = new Uint32Array(bytes.buffer, bytes.byteOffset, len >>> 2);
    const key32 = new Uint32Array(
      keySheet.buffer,
      keySheet.byteOffset,
      keySheet.byteLength >>> 2
    );
    const mask32 = (keySheet.byteLength >>> 2) - 1;
    let k32 = startSheetOff >>> 2;
    for (let j = 0; j < data32.length; j++) {
      data32[j] ^= key32[k32];
      k32 = (k32 + 1) & mask32;
    }
    i = data32.length << 2;
  }
  for (; i < len; i++) {
    bytes[i] ^= keySheet[(plainOffset + i) & KEY_SHEET_MASK];
  }
}

async function handleVaultStreamRequest(request, streamId) {
  const meta = activeStreams.get(streamId);
  if (!meta) {
    return new Response('Vault stream locked or expired', { status: 404 });
  }

  const total = meta.plainSize;
  const rangeHeader = request.headers.get('Range');

  let start = 0;
  let end = Math.min(total - 1, MAX_RANGE_CHUNK_BYTES - 1);
  let isPartial = Boolean(rangeHeader);

  if (rangeHeader) {
    const m = rangeHeader.match(/bytes=(\d*)-(\d*)/);
    if (m) {
      if (m[1] === '' && m[2] !== '') {
        // suffix range: bytes=-N
        const suffix = Math.min(total, parseInt(m[2], 10));
        start = Math.max(0, total - suffix);
        end = total - 1;
      } else {
        start = m[1] ? parseInt(m[1], 10) : 0;
        const reqEnd = m[2] ? parseInt(m[2], 10) : total - 1;
        // 巨大なオープンエンド要求は 4 MiB でクランプし、即座に最初のフレーム再生を開始させる
        end = Math.min(total - 1, reqEnd, start + MAX_RANGE_CHUNK_BYTES - 1);
      }
    }
  } else if (total > MAX_RANGE_CHUNK_BYTES) {
    // Range ヘッダ無しでも巨大動画は 206 部分応答で即再生へ誘導
    isPartial = true;
    end = MAX_RANGE_CHUNK_BYTES - 1;
  } else {
    end = total - 1;
  }

  if (start >= total || start > end) {
    return new Response(null, {
      status: 416,
      headers: { 'Content-Range': `bytes */${total}` },
    });
  }

  // Google Drive 上の実ファイルは先頭 32 バイトが PVLT v3 ヘッダ
  const encStart = STREAM_V3_HEADER_BYTES + start;
  const encEnd = STREAM_V3_HEADER_BYTES + end;
  const driveUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
    meta.driveFileId
  )}?alt=media`;

  const driveRes = await fetch(driveUrl, {
    method: 'GET',
    cache: 'no-store',
    headers: {
      Authorization: `Bearer ${meta.accessToken}`,
      Range: `bytes=${encStart}-${encEnd}`,
    },
  });

  if (!driveRes.ok && driveRes.status !== 206) {
    return new Response(`Drive stream error (${driveRes.status})`, {
      status: driveRes.status,
    });
  }

  const encBuf = await driveRes.arrayBuffer();
  const bytes = new Uint8Array(encBuf);
  xorInPlace(bytes, meta.keySheet, start);

  const actualEnd = start + bytes.byteLength - 1;
  const headers = new Headers({
    'Content-Type': meta.mimeType || 'video/mp4',
    'Accept-Ranges': 'bytes',
    'Content-Length': String(bytes.byteLength),
    'Cache-Control': 'no-store, no-cache, must-revalidate',
  });

  if (isPartial || driveRes.status === 206) {
    headers.set('Content-Range', `bytes ${start}-${actualEnd}/${total}`);
    return new Response(bytes, { status: 206, headers });
  }

  return new Response(bytes, { status: 200, headers });
}

self.addEventListener('message', (event) => {
  const data = event.data || {};
  const port = event.ports && event.ports[0];

  if (data.type === 'REGISTER_STREAM') {
    activeStreams.set(data.streamId, {
      driveFileId: data.driveFileId,
      plainSize: data.plainSize,
      mimeType: data.mimeType,
      keySheet: new Uint8Array(data.keySheetBuffer),
      accessToken: data.accessToken,
    });
    if (port) port.postMessage({ ok: true });
    return;
  }

  if (data.type === 'UPDATE_STREAM_TOKEN') {
    for (const entry of activeStreams.values()) {
      entry.accessToken = data.accessToken;
    }
    if (port) port.postMessage({ ok: true });
    return;
  }

  if (data.type === 'UNREGISTER_STREAM') {
    const entry = activeStreams.get(data.streamId);
    if (entry && entry.keySheet) entry.keySheet.fill(0);
    activeStreams.delete(data.streamId);
    if (port) port.postMessage({ ok: true });
    return;
  }

  if (data.type === 'CLEAR_STREAMS') {
    for (const entry of activeStreams.values()) {
      if (entry && entry.keySheet) entry.keySheet.fill(0);
    }
    activeStreams.clear();
    if (port) port.postMessage({ ok: true });
  }
});

// ============================================================================
// PWA キャッシュ & 自動最新化 (webapp-auto-update 互換)
// ============================================================================
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      Promise.all(
        ['./', './index.html'].map((u) =>
          fetch(u, { cache: 'no-store' })
            .then((r) => (r && r.ok ? cache.put(u, r) : null))
            .catch(() => null)
        )
      )
    )
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const reqUrl = new URL(event.request.url);
  if (reqUrl.origin !== self.location.origin) return;

  // 1. Private Vault ストリーミング復号 URL を最優先でインターセプト（キャッシュ厳禁）
  const streamMarker = '/__vault_stream__/';
  const markerIdx = reqUrl.pathname.indexOf(streamMarker);
  if (markerIdx !== -1) {
    const streamId = decodeURIComponent(
      reqUrl.pathname.slice(markerIdx + streamMarker.length)
    );
    event.respondWith(handleVaultStreamRequest(event.request, streamId));
    return;
  }

  if (reqUrl.pathname.endsWith('/version.json')) {
    event.respondWith(fetch(event.request, { cache: 'no-store' }));
    return;
  }

  if (reqUrl.searchParams.has('_v')) {
    event.respondWith(
      fetch(event.request, { cache: 'no-store' })
        .then((res) => {
          if (res && res.status === 200) {
            const c1 = res.clone();
            const c2 = res.clone();
            caches.open(CACHE_NAME).then((cache) => {
              cache.put('./', c1);
              cache.put('./index.html', c2);
            });
          }
          return res;
        })
        .catch(() => caches.match('./index.html'))
    );
    return;
  }

  event.respondWith(
    caches.match(event.request).then((cached) => {
      const net = fetch(event.request)
        .then((res) => {
          if (res && res.status === 200 && res.type === 'basic') {
            const clone = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
          }
          return res;
        })
        .catch(() => cached);
      return cached || net;
    })
  );
});
