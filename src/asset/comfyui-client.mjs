import path from 'node:path';
import { Pilot2DError, MAX_JSON_BYTES, parseSafeJson } from '../security/safe-io.mjs';

export const MAX_COMFY_IMAGE_BYTES = 50 * 1024 * 1024; // 50 MiB
export const DEFAULT_COMFY_TIMEOUT_MS = 300_000;

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/**
 * Assert that a ComfyUI endpoint is either loopback HTTP or HTTPS.
 * Hard-rejects plaintext non-loopback http:// endpoints with exit code 2.
 */
export function assertSafeComfyEndpoint(urlStr) {
  if (typeof urlStr !== 'string' || urlStr.trim().length === 0) {
    throw new Pilot2DError('ComfyUI endpoint URL must be a non-empty string', 2, 'UNSAFE_ENDPOINT');
  }
  let parsed;
  try {
    parsed = new URL(urlStr.trim());
  } catch {
    throw new Pilot2DError(`Invalid ComfyUI endpoint URL: "${urlStr}"`, 2, 'UNSAFE_ENDPOINT');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Pilot2DError(
      `Unsupported ComfyUI endpoint protocol "${parsed.protocol}". Expected http:// (loopback only) or https://`,
      2,
      'UNSAFE_ENDPOINT',
    );
  }
  if (parsed.protocol === 'http:' && !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Pilot2DError(
      `Unsafe plaintext non-loopback ComfyUI endpoint "${urlStr}". Use SSH tunnel to 127.0.0.1 or https://`,
      2,
      'UNSAFE_ENDPOINT',
    );
  }
  if (parsed.username || parsed.password) {
    throw new Pilot2DError(
      'ComfyUI endpoint URL must not embed credentials',
      2,
      'UNSAFE_ENDPOINT',
    );
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${cleanPath}`;
}

async function readResponseBytesBounded(response, maxBytes, label) {
  const contentLen = response.headers?.get?.('content-length');
  if (contentLen !== null && contentLen !== undefined) {
    const parsedLen = Number.parseInt(contentLen, 10);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      throw new Pilot2DError(
        `${label} exceeds maximum allowed size (${parsedLen} > ${maxBytes} bytes)`,
        2,
        'RESPONSE_TOO_LARGE',
      );
    }
  }
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          throw new Pilot2DError(
            `${label} exceeded maximum allowed size of ${maxBytes} bytes`,
            2,
            'RESPONSE_TOO_LARGE',
          );
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks, total);
  }
  const arr = await response.arrayBuffer();
  if (arr.byteLength > maxBytes) {
    throw new Pilot2DError(
      `${label} exceeded maximum allowed size (${arr.byteLength} > ${maxBytes} bytes)`,
      2,
      'RESPONSE_TOO_LARGE',
    );
  }
  return Buffer.from(arr);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sanitizeUploadFilename(filename) {
  const base = path.basename(String(filename ?? 'input.png'))
    .replaceAll(/[^A-Za-z0-9._-]+/g, '_')
    .replaceAll(/\.{2,}/g, '.');
  if (!base || base === '.' || base === '..') {
    return 'input.png';
  }
  return base.slice(0, 128);
}

/**
 * Create a safe loopback-only ComfyUI HTTP API client using native fetch.
 */
export function createComfyClient({
  endpoint = 'http://127.0.0.1:8188',
  timeoutMs = DEFAULT_COMFY_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
} = {}) {
  const baseUrl = assertSafeComfyEndpoint(endpoint);
  if (typeof fetchImpl !== 'function') {
    throw new Pilot2DError('No fetch implementation available', 2, 'RUNTIME_ERROR');
  }

  async function requestWithTimeout(url, init = {}, reqTimeoutMs = timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(100, reqTimeoutMs));
    try {
      return await fetchImpl(url, { ...init, redirect: 'error', signal: controller.signal });
    } catch (err) {
      if (err?.name === 'AbortError') {
        throw new Pilot2DError(`ComfyUI request timed out after ${reqTimeoutMs}ms: ${url}`, 1, 'COMFY_TIMEOUT');
      }
      throw new Pilot2DError(`ComfyUI request failed: ${err?.message ?? String(err)}`, 1, 'COMFY_NETWORK_ERROR');
    } finally {
      clearTimeout(timer);
    }
  }

  async function getJson(relPath, reqTimeoutMs) {
    const res = await requestWithTimeout(`${baseUrl}${relPath}`, { method: 'GET' }, reqTimeoutMs);
    const bytes = await readResponseBytesBounded(res, MAX_JSON_BYTES, `ComfyUI ${relPath}`);
    const text = bytes.toString('utf8');
    if (!res.ok) {
      throw new Pilot2DError(`ComfyUI GET ${relPath} failed (HTTP ${res.status}): ${text.slice(0, 400)}`, 1, 'COMFY_HTTP_ERROR');
    }
    return parseSafeJson(text, `ComfyUI ${relPath}`);
  }

  return {
    endpoint: baseUrl,

    async getSystemStats() {
      return getJson('/system_stats', Math.min(timeoutMs, 15_000));
    },

    async getObjectInfo(nodeClass) {
      const target = nodeClass
        ? `/object_info/${encodeURIComponent(String(nodeClass))}`
        : '/object_info';
      return getJson(target, Math.min(timeoutMs, 30_000));
    },

    async uploadImage(buffer, filename, { overwrite = true, type = 'input' } = {}) {
      const safeName = sanitizeUploadFilename(filename);
      const rawBuf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
      if (rawBuf.length > MAX_COMFY_IMAGE_BYTES) {
        throw new Pilot2DError(
          `Upload image exceeds ${MAX_COMFY_IMAGE_BYTES} byte limit`,
          2,
          'FILE_TOO_LARGE',
        );
      }
      const form = new FormData();
      form.append('image', new Blob([rawBuf], { type: 'image/png' }), safeName);
      form.append('overwrite', overwrite ? 'true' : 'false');
      form.append('type', String(type));

      const res = await requestWithTimeout(
        `${baseUrl}/upload/image`,
        { method: 'POST', body: form },
        Math.min(timeoutMs, 60_000),
      );
      const bytes = await readResponseBytesBounded(res, MAX_JSON_BYTES, 'ComfyUI /upload/image');
      const text = bytes.toString('utf8');
      if (!res.ok) {
        throw new Pilot2DError(
          `ComfyUI upload failed (HTTP ${res.status}): ${text.slice(0, 400)}`,
          1,
          'COMFY_UPLOAD_ERROR',
        );
      }
      const parsed = parseSafeJson(text, 'ComfyUI /upload/image');
      if (!parsed?.name || typeof parsed.name !== 'string') {
        throw new Pilot2DError('ComfyUI /upload/image response missing "name"', 1, 'COMFY_UPLOAD_ERROR');
      }
      return {
        name: parsed.name,
        subfolder: typeof parsed.subfolder === 'string' ? parsed.subfolder : '',
        type: typeof parsed.type === 'string' ? parsed.type : 'input',
      };
    },

    async queuePrompt(graph, clientId = 'pilot2d') {
      const res = await requestWithTimeout(
        `${baseUrl}/prompt`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ prompt: graph, client_id: String(clientId) }),
        },
        Math.min(timeoutMs, 30_000),
      );
      const bytes = await readResponseBytesBounded(res, MAX_JSON_BYTES, 'ComfyUI /prompt');
      const text = bytes.toString('utf8');
      if (!res.ok) {
        throw new Pilot2DError(
          `ComfyUI /prompt rejected (HTTP ${res.status}): ${text.slice(0, 500)}`,
          1,
          'COMFY_PROMPT_ERROR',
        );
      }
      const parsed = parseSafeJson(text, 'ComfyUI /prompt');
      const nodeErrors = parsed?.node_errors;
      if (nodeErrors && typeof nodeErrors === 'object' && Object.keys(nodeErrors).length > 0) {
        throw new Pilot2DError(
          `ComfyUI prompt node errors: ${JSON.stringify(nodeErrors).slice(0, 500)}`,
          1,
          'COMFY_PROMPT_ERROR',
        );
      }
      if (!parsed?.prompt_id || typeof parsed.prompt_id !== 'string') {
        throw new Pilot2DError('ComfyUI /prompt response missing "prompt_id"', 1, 'COMFY_PROMPT_ERROR');
      }
      return { promptId: parsed.prompt_id, number: parsed.number ?? null };
    },

    async pollHistory(promptId, { timeoutMs: pollTimeoutMs = timeoutMs, pollIntervalMs = 250 } = {}) {
      const id = String(promptId);
      const deadline = Date.now() + Math.max(100, pollTimeoutMs);
      for (;;) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new Pilot2DError(
            `ComfyUI prompt "${id}" timed out after ${pollTimeoutMs}ms`,
            1,
            'COMFY_TIMEOUT',
          );
        }
        const history = await getJson(`/history/${encodeURIComponent(id)}`, Math.min(remaining, 15_000));
        const entry = history?.[id];
        if (entry) {
          const status = entry.status;
          if (status?.status_str === 'error') {
            const messages = Array.isArray(status.messages) ? status.messages : [];
            const execErr = messages.find((m) => Array.isArray(m) && m[0] === 'execution_error');
            const detail = execErr?.[1]
              ? `node=${execErr[1].node_id ?? '?'} (${execErr[1].node_type ?? '?'}): ${execErr[1].exception_message ?? 'error'}`
              : JSON.stringify(messages).slice(0, 400);
            throw new Pilot2DError(
              `ComfyUI execution error for "${id}": ${detail}`,
              1,
              'COMFY_EXECUTION_ERROR',
            );
          }
          const messages = Array.isArray(status?.messages) ? status.messages : [];
          const execErr = messages.find((m) => Array.isArray(m) && m[0] === 'execution_error');
          if (execErr) {
            const info = execErr[1] ?? {};
            throw new Pilot2DError(
              `ComfyUI execution error for "${id}": node=${info.node_id ?? '?'} (${info.node_type ?? '?'}): ${info.exception_message ?? 'error'}`,
              1,
              'COMFY_EXECUTION_ERROR',
            );
          }
          const hasOutputs =
            entry.outputs &&
            typeof entry.outputs === 'object' &&
            Object.values(entry.outputs).some((o) => Array.isArray(o?.images) && o.images.length > 0);
          if (hasOutputs || status?.completed === true) {
            return entry;
          }
        }
        const waitMs = Math.min(Math.max(10, pollIntervalMs), Math.max(10, deadline - Date.now()));
        await sleep(waitMs);
      }
    },

    async downloadOutputImage({ filename, subfolder = '', type = 'output' }) {
      if (typeof filename !== 'string' || filename.length === 0) {
        throw new Pilot2DError('downloadOutputImage requires non-empty filename', 2, 'INVALID_ARGS');
      }
      const params = new URLSearchParams({
        filename,
        subfolder: String(subfolder ?? ''),
        type: String(type ?? 'output'),
      });
      const res = await requestWithTimeout(
        `${baseUrl}/view?${params.toString()}`,
        { method: 'GET' },
        Math.min(timeoutMs, 60_000),
      );
      if (!res.ok) {
        throw new Pilot2DError(
          `ComfyUI /view download failed (HTTP ${res.status}) for "${filename}"`,
          1,
          'COMFY_DOWNLOAD_ERROR',
        );
      }
      const buf = await readResponseBytesBounded(res, MAX_COMFY_IMAGE_BYTES, `ComfyUI /view (${filename})`);
      if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
        throw new Pilot2DError(
          `ComfyUI /view returned non-PNG payload for "${filename}"`,
          2,
          'PNG_INVALID',
        );
      }
      return buf;
    },
  };
}
