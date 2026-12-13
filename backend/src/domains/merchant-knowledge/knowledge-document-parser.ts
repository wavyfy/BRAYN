import { Worker } from 'node:worker_threads';
import { extname } from 'node:path';

export type KnowledgeFileType = 'pdf' | 'docx' | 'txt' | 'md';

/** Stable, merchant-safe failure codes stored on the document row (never raw parser errors). */
export type KnowledgeParseFailure =
  | 'unsupported_type'
  | 'too_large'
  | 'empty_text'
  | 'parse_failed'
  | 'encrypted'
  | 'too_much_text'
  | 'timeout';

export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
export const MAX_EXTRACTED_CHARS = 500_000;
const MAX_PDF_PAGES = 500;
const PARSE_TIMEOUT_MS = 20_000;
/** Process memory a parse may add before its worker is killed (inflate buffers are outside the worker's heap limit). */
const MAX_PARSE_RSS_GROWTH_BYTES = 512 * 1024 * 1024;
/** Absolute limit: memory a killed parse leaves behind must not raise the next parse's allowance without end. */
const RSS_CEILING_BYTES = process.memoryUsage.rss() + 2 * MAX_PARSE_RSS_GROWTH_BYTES;

export type ParseResult = { ok: true; text: string } | { ok: false; reason: KnowledgeParseFailure };

const EXTENSIONS: Record<string, KnowledgeFileType> = { '.pdf': 'pdf', '.docx': 'docx', '.txt': 'txt', '.md': 'md', '.markdown': 'md' };

/**
 * The file type comes from the extension AND must be confirmed by the content's magic bytes — the
 * client-sent MIME type is never trusted. A renamed executable/zip/image is rejected here.
 */
export function detectFileType(fileName: string, data: Buffer): KnowledgeFileType | null {
  const type = EXTENSIONS[extname(fileName).toLowerCase()];
  if (!type) return null;
  if (type === 'pdf') return data.subarray(0, 5).toString('latin1') === '%PDF-' ? type : null;
  if (type === 'docx') return data.length >= 4 && data.readUInt32LE(0) === 0x04034b50 ? type : null;
  return type; // txt/md: validated as strict UTF-8 during extraction
}

export async function extractText(type: KnowledgeFileType, data: Buffer, maxRssGrowth = MAX_PARSE_RSS_GROWTH_BYTES): Promise<ParseResult> {
  const result = type === 'txt' || type === 'md' ? decodeUtf8(data) : await extractInWorker(type, data, maxRssGrowth);
  if (!result.ok) return result;
  // Bounds the main-thread work below before doing any of it.
  if (result.text.length > MAX_EXTRACTED_CHARS * 2) return { ok: false, reason: 'too_much_text' };
  const text = normalize(result.text);
  if (text.length === 0) return { ok: false, reason: 'empty_text' };
  if (text.length > MAX_EXTRACTED_CHARS) return { ok: false, reason: 'too_much_text' };
  return { ok: true, text };
}

function decodeUtf8(data: Buffer): ParseResult {
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(data);
    // A NUL byte means binary content, not a text document.
    return text.includes('\u0000') ? { ok: false, reason: 'parse_failed' } : { ok: true, text };
  } catch {
    return { ok: false, reason: 'parse_failed' };
  }
}

function normalize(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .split('\n')
    .map((line) => line.trimEnd()) // not a regex: /[ \t]+\n/ is quadratic on long runs of spaces
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * PDF and DOCX parsing runs in a throwaway worker thread with a heap cap and a wall-clock timeout:
 * a malformed or hostile file (PDF that never finishes, DOCX zip bomb) can exhaust only the worker,
 * which is terminated, never the API process or its event loop.
 */
const WORKER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads');
const { pathToFileURL } = require('node:url');
(async () => {
  const { type, data, mammothPath, pdfjsPath, maxChars, maxPages } = workerData;
  try {
    if (type === 'docx') {
      const mammoth = require(mammothPath);
      const result = await mammoth.extractRawText({ buffer: Buffer.from(data) });
      if (result.value.length > maxChars * 2) { parentPort.postMessage({ ok: false, reason: 'too_much_text' }); return; }
      parentPort.postMessage({ ok: true, text: result.value });
      return;
    }
    const pdfjs = await import(pathToFileURL(pdfjsPath).href);
    const doc = await pdfjs.getDocument({
      data: new Uint8Array(data), isEvalSupported: false, disableFontFace: true,
      useSystemFonts: false, verbosity: 0,
    }).promise;
    if (doc.numPages > maxPages) { parentPort.postMessage({ ok: false, reason: 'too_large' }); return; }
    let text = '';
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const content = await page.getTextContent();
      text += content.items.map((item) => (item.str || '') + (item.hasEOL ? '\\n' : ' ')).join('') + '\\n\\n';
      if (text.length > maxChars * 2) { parentPort.postMessage({ ok: false, reason: 'too_much_text' }); return; }
    }
    parentPort.postMessage({ ok: true, text });
  } catch (error) {
    const name = error && error.name;
    parentPort.postMessage({ ok: false, reason: name === 'PasswordException' ? 'encrypted' : 'parse_failed' });
  }
})();
`;

function extractInWorker(type: 'pdf' | 'docx', data: Buffer, maxRssGrowth: number): Promise<ParseResult> {
  return new Promise((resolve) => {
    let settled = false;
    const worker = new Worker(WORKER_SOURCE, {
      eval: true,
      workerData: {
        type,
        data: new Uint8Array(data),
        mammothPath: require.resolve('mammoth'),
        pdfjsPath: require.resolve('pdfjs-dist/legacy/build/pdf.mjs'),
        maxChars: MAX_EXTRACTED_CHARS,
        maxPages: MAX_PDF_PAGES,
      },
      resourceLimits: { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32, stackSizeMb: 4 },
      stdout: true,
      stderr: true,
    });
    const finish = (result: ParseResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(watchdog);
      // Resolve only once the worker is gone, so the caller's parse slot covers its memory.
      void worker.terminate().then(() => resolve(result));
    };
    const timer = setTimeout(() => finish({ ok: false, reason: 'timeout' }), PARSE_TIMEOUT_MS);
    // shortcut: watches whole-process RSS every 50 ms; move parsing to a memory-limited process if uploads grow.
    const startRss = process.memoryUsage.rss();
    const watchdog = setInterval(() => {
      const rss = process.memoryUsage.rss();
      if (rss - startRss > maxRssGrowth || rss > RSS_CEILING_BYTES) finish({ ok: false, reason: 'too_large' });
    }, 50);
    worker.on('message', (message: ParseResult) =>
      finish(message.ok ? { ok: true, text: String(message.text) } : { ok: false, reason: message.reason }),
    );
    // Out-of-memory (ERR_WORKER_OUT_OF_MEMORY) or any crash is a parse failure, never a process crash.
    worker.on('error', () => finish({ ok: false, reason: 'parse_failed' }));
    worker.on('exit', () => finish({ ok: false, reason: 'parse_failed' }));
  });
}

/**
 * Paragraph-aware chunking: ~1000-character chunks split on paragraph, then line, then sentence/word
 * boundaries, so a retrieved chunk is a readable passage a source reference can point at.
 */
export function chunkText(text: string, target = 1000): string[] {
  const chunks: string[] = [];
  let current = '';
  const push = () => {
    if (current.trim()) chunks.push(current.trim());
    current = '';
  };
  for (const paragraph of text.split(/\n{2,}/)) {
    const pieces = paragraph.length <= target ? [paragraph] : splitLong(paragraph, target);
    for (const piece of pieces) {
      if (current && current.length + piece.length + 2 > target) push();
      current = current ? `${current}\n\n${piece}` : piece;
    }
  }
  push();
  return chunks;
}

function splitLong(paragraph: string, target: number): string[] {
  const out: string[] = [];
  let rest = paragraph;
  while (rest.length > target) {
    const window = rest.slice(0, target);
    const cut = Math.max(window.lastIndexOf('\n'), window.lastIndexOf('. '), window.lastIndexOf(' '));
    const at = cut > target / 2 ? cut + 1 : target;
    out.push(rest.slice(0, at).trim());
    rest = rest.slice(at);
  }
  if (rest.trim()) out.push(rest.trim());
  return out;
}
