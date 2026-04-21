// ============================================================
// SLC LAW — Media Handler (Phase 5)
// src/lib/media-handler.ts
//
// Downloads Telegram media files (photos, documents, voice),
// stores them in R2 (MEDIA bucket), and returns a text
// description + R2 key for LLM context injection.
//
// Voice: transcribed via Anthropic's audio-capable model
//   (falls back to "[voice message, N seconds]" if unavailable)
// Photos: stored + described inline as "[photo attached: key]"
// Documents: text/code files read as text; binary stored in R2
// ============================================================

export interface MediaEnv {
  MEDIA:              R2Bucket;
  R2:                 R2Bucket;
  TELEGRAM_BOT_TOKEN: string;
  TELEGRAM_API_URL:   string;
  ANTHROPIC_API_KEY:  string;
  ANTHROPIC_MODEL:    string;
}

export interface MediaResult {
  r2Key:       string;
  contentType: string;
  sizeBytes:   number;
  textForLLM:  string;        // injected into user message context
  mimeType:    string;
}

// ── Entry point ───────────────────────────────────────────────

export async function handleTelegramMedia(
  fileId:      string,
  contentType: "photo" | "document" | "voice",
  caption:     string | undefined,
  chatId:      string,
  env:         MediaEnv
): Promise<MediaResult> {
  // 1. Get file path from Telegram
  const filePath = await getTelegramFilePath(fileId, env);
  if (!filePath) {
    return {
      r2Key:       "",
      contentType,
      sizeBytes:   0,
      textForLLM:  caption ? `[media: ${caption}]` : `[${contentType} — download failed]`,
      mimeType:    "application/octet-stream",
    };
  }

  // 2. Download file bytes
  const downloadUrl = `https://api.telegram.org/file/bot${env.TELEGRAM_BOT_TOKEN}/${filePath}`;
  const fileRes     = await fetch(downloadUrl);
  if (!fileRes.ok) {
    return { r2Key: "", contentType, sizeBytes: 0, textForLLM: `[${contentType} — download error ${fileRes.status}]`, mimeType: "application/octet-stream" };
  }

  const bytes    = await fileRes.arrayBuffer();
  const mimeType = inferTelegramMime(filePath, contentType);
  const ext      = filePath.split(".").pop() ?? contentType;
  const r2Key    = `media/${chatId}/${contentType}/${Date.now()}.${ext}`;

  // 3. Store in R2
  await env.MEDIA.put(r2Key, bytes, {
    httpMetadata:   { contentType: mimeType },
    customMetadata: {
      chat_id:      chatId,
      file_id:      fileId,
      original_path: filePath,
      uploaded_at:  new Date().toISOString(),
    },
  });

  // 4. Build LLM text representation
  let textForLLM: string;

  switch (contentType) {
    case "voice":
      textForLLM = await transcribeVoice(bytes, mimeType, env);
      break;

    case "photo":
      textForLLM = await describePhoto(bytes, caption, env);
      break;

    case "document":
      textForLLM = await extractDocumentText(bytes, mimeType, filePath, caption);
      break;

    default:
      textForLLM = `[${contentType} stored at ${r2Key}]`;
  }

  if (caption && contentType !== "photo") {
    textForLLM = `Caption: ${caption}\n\n${textForLLM}`;
  }

  return { r2Key, contentType, sizeBytes: bytes.byteLength, textForLLM, mimeType };
}

// ── Voice Transcription ───────────────────────────────────────
// Anthropic claude-3-5-sonnet supports audio input (base64).
// Falls back gracefully if the model doesn't support it.

async function transcribeVoice(
  bytes:    ArrayBuffer,
  mime:     string,
  env:      MediaEnv
): Promise<string> {
  try {
    const base64 = arrayBufferToBase64(bytes);

    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method:  "POST",
      headers: {
        "x-api-key":         env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
        "Content-Type":      "application/json",
      },
      body: JSON.stringify({
        model:      "claude-opus-4-6",   // best audio support
        max_tokens: 1024,
        messages: [{
          role:    "user",
          content: [
            {
              type:   "document",
              source: { type: "base64", media_type: mime, data: base64 },
            },
            {
              type: "text",
              text: "Transcribe this voice message verbatim. Output only the transcript, no preamble.",
            },
          ],
        }],
      }),
    });

    if (!res.ok) throw new Error(`Anthropic ${res.status}`);
    const data = await res.json<{ content: Array<{ type: string; text?: string }> }>();
    const text = data.content.filter((b) => b.type === "text").map((b) => b.text ?? "").join("").trim();
    return text ? `[Voice transcript]\n${text}` : "[voice message — transcript empty]";
  } catch (err) {
    console.warn("[MediaHandler] Voice transcription failed:", err);
    return `[voice message — transcription unavailable]`;
  }
}

// ── Photo Description ─────────────────────────────────────────
// Uses Anthropic vision to describe photo content.

async function describePhoto(
  bytes:   ArrayBuffer,
  caption: string | undefined,
  env:     MediaEnv
): Promise<string> {
  try {
    const base64 = arrayBufferToBase64(bytes);

    const prompt = caption
      ? `Describe this image in detail. The user captioned it: "${caption}"`
      : "Describe this image in detail. What does it show?";

    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method:  "POST",
      headers: {
        "x-api-key":         env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
        "Content-Type":      "application/json",
      },
      body: JSON.stringify({
        model:      env.ANTHROPIC_MODEL,
        max_tokens: 512,
        messages: [{
          role:    "user",
          content: [
            { type: "image", source: { type: "base64", media_type: "image/jpeg", data: base64 } },
            { type: "text",  text: prompt },
          ],
        }],
      }),
    });

    if (!res.ok) throw new Error(`Anthropic ${res.status}`);
    const data = await res.json<{ content: Array<{ type: string; text?: string }> }>();
    const desc = data.content.filter((b) => b.type === "text").map((b) => b.text ?? "").join("").trim();
    return `[Photo]\n${desc}`;
  } catch (err) {
    console.warn("[MediaHandler] Photo description failed:", err);
    return caption ? `[photo: ${caption}]` : "[photo attached]";
  }
}

// ── Document Text Extraction ──────────────────────────────────
// Text/code files decoded as UTF-8; binary files described by type.

async function extractDocumentText(
  bytes:    ArrayBuffer,
  mimeType: string,
  filePath: string,
  caption:  string | undefined
): Promise<string> {
  const TEXT_MIMES = [
    "text/plain", "text/markdown", "text/html", "text/css",
    "text/javascript", "application/json", "application/xml",
    "application/x-typescript", "application/x-python",
  ];
  const textExtensions = ["ts","js","py","go","rs","java","rb","php","sh","bash",
    "md","txt","json","yaml","yml","toml","sql","html","css","xml","csv","log"];

  const ext = filePath.split(".").pop()?.toLowerCase() ?? "";
  const isText = TEXT_MIMES.some((m) => mimeType.startsWith(m)) || textExtensions.includes(ext);

  if (isText) {
    try {
      const text = new TextDecoder("utf-8").decode(bytes);
      const truncated = text.length > 12_000
        ? text.slice(0, 12_000) + `\n\n[… truncated, ${text.length - 12_000} chars omitted]`
        : text;
      const filename = filePath.split("/").pop() ?? filePath;
      return `[Document: ${filename}]\n\`\`\`${ext}\n${truncated}\n\`\`\``;
    } catch {
      return `[document — text decode failed]`;
    }
  }

  // Binary: just describe
  const kb = Math.round(bytes.byteLength / 1024);
  return caption
    ? `[Binary document: ${filePath.split("/").pop() ?? "file"}, ${kb}KB — ${caption}]`
    : `[Binary document: ${filePath.split("/").pop() ?? "file"}, ${kb}KB, type: ${mimeType}]`;
}

// ── Telegram File Path ────────────────────────────────────────

async function getTelegramFilePath(fileId: string, env: MediaEnv): Promise<string | null> {
  try {
    const res = await fetch(
      `${env.TELEGRAM_API_URL}/bot${env.TELEGRAM_BOT_TOKEN}/getFile?file_id=${fileId}`
    );
    if (!res.ok) return null;
    const data = await res.json<{ ok: boolean; result?: { file_path?: string } }>();
    return data.result?.file_path ?? null;
  } catch {
    return null;
  }
}

// ── Utilities ─────────────────────────────────────────────────

function inferTelegramMime(filePath: string, contentType: string): string {
  const ext = filePath.split(".").pop()?.toLowerCase() ?? "";
  if (contentType === "voice") return ext === "oga" ? "audio/ogg" : "audio/mpeg";
  if (contentType === "photo") return "image/jpeg";

  const MAP: Record<string, string> = {
    pdf:  "application/pdf",
    png:  "image/png",
    jpg:  "image/jpeg",
    jpeg: "image/jpeg",
    gif:  "image/gif",
    webp: "image/webp",
    mp4:  "video/mp4",
    mp3:  "audio/mpeg",
    ogg:  "audio/ogg",
    wav:  "audio/wav",
    ts:   "text/plain",
    js:   "text/javascript",
    py:   "text/x-python",
    json: "application/json",
    md:   "text/markdown",
    txt:  "text/plain",
    zip:  "application/zip",
  };
  return MAP[ext] ?? "application/octet-stream";
}

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let binary  = "";
  const chunk = 8192;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}
