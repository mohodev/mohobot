/**
 * Binary document text extraction for knowledge-base ingest.
 *
 * No new dependency: the supported formats are all ZIP containers of XML
 * (OOXML / ODF / EPUB), read with a minimal in-memory ZIP reader plus
 * Node's built-in zlib. PDF and legacy OLE formats (.xls/.doc/.ppt) have
 * no parser in the dependency tree, so they are rejected with an explicit
 * unsupported message instead of being silently stored as garbage text;
 * the dashboard states the same supported list.
 *
 * Safety: the archive is never written to disk and entry names are only
 * matched against fixed patterns, so path traversal does not apply.
 * Entry count, per-entry and total uncompressed size are capped before
 * inflation (declared sizes from the central directory) and inflation
 * itself is length-capped, so a zip bomb fails closed. Extracted text
 * still obeys the store's MAX_DOC cap at upsert time.
 */
import zlib from 'node:zlib';

/** ZIP-container formats this module can extract text from. */
export const BINARY_EXTENSIONS = new Set([
  'docx', 'pptx', 'xlsx', 'epub', 'odt', 'ods', 'odp',
]);

/** Human-readable supported list, shared by error messages and the UI copy. */
export const SUPPORTED_FORMATS_LABEL =
  'txt/md/markdown/rst/adoc/text/log/csv/tsv/json/yaml/yml/toml/ini/xml/html/htm'
  + ' and docx/pptx/xlsx/epub/odt/ods/odp (PDF and legacy .doc/.xls/.ppt are not supported)';

const MAX_ENTRIES = 2_000;
const MAX_ENTRY_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES = 16 * 1024 * 1024;

export class UnsupportedDocumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsupportedDocumentError';
  }
}

export function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : '';
}

interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localOffset: number;
}

function readZipEntries(data: Buffer): ZipEntry[] {
  // End of central directory: scan the tail for the EOCD signature.
  const minEocd = 22;
  if (data.length < minEocd) throw new UnsupportedDocumentError('not a valid ZIP-based document (file too small)');
  const scanFrom = Math.max(0, data.length - (minEocd + 0xffff));
  let eocd = -1;
  for (let i = data.length - minEocd; i >= scanFrom; i -= 1) {
    if (data.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new UnsupportedDocumentError('not a valid ZIP-based document (no central directory)');
  const count = data.readUInt16LE(eocd + 10);
  if (count > MAX_ENTRIES) {
    throw new UnsupportedDocumentError(`document archive has too many entries: ${count} (max ${MAX_ENTRIES})`);
  }
  let offset = data.readUInt32LE(eocd + 16);
  const entries: ZipEntry[] = [];
  let total = 0;
  for (let i = 0; i < count; i += 1) {
    if (offset + 46 > data.length || data.readUInt32LE(offset) !== 0x02014b50) {
      throw new UnsupportedDocumentError('corrupt ZIP-based document (bad central directory)');
    }
    const method = data.readUInt16LE(offset + 10);
    const compressedSize = data.readUInt32LE(offset + 20);
    const uncompressedSize = data.readUInt32LE(offset + 24);
    const nameLen = data.readUInt16LE(offset + 28);
    const extraLen = data.readUInt16LE(offset + 30);
    const commentLen = data.readUInt16LE(offset + 32);
    const localOffset = data.readUInt32LE(offset + 42);
    const name = data.subarray(offset + 46, offset + 46 + nameLen).toString('utf8');
    if (uncompressedSize > MAX_ENTRY_BYTES) {
      throw new UnsupportedDocumentError(`document part too large: ${name} is ${uncompressedSize} bytes uncompressed (max ${MAX_ENTRY_BYTES})`);
    }
    total += uncompressedSize;
    if (total > MAX_TOTAL_BYTES) {
      throw new UnsupportedDocumentError(`document archive too large uncompressed (max ${MAX_TOTAL_BYTES} bytes)`);
    }
    entries.push({ name, method, compressedSize, uncompressedSize, localOffset });
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function readEntry(data: Buffer, entry: ZipEntry): Buffer {
  const at = entry.localOffset;
  if (at + 30 > data.length || data.readUInt32LE(at) !== 0x04034b50) {
    throw new UnsupportedDocumentError(`corrupt ZIP-based document (bad local header for ${entry.name})`);
  }
  const nameLen = data.readUInt16LE(at + 26);
  const extraLen = data.readUInt16LE(at + 28);
  const start = at + 30 + nameLen + extraLen;
  const compressed = data.subarray(start, start + entry.compressedSize);
  if (entry.method === 0) return Buffer.from(compressed);
  if (entry.method === 8) {
    try {
      return zlib.inflateRawSync(compressed, { maxOutputLength: MAX_ENTRY_BYTES });
    } catch {
      throw new UnsupportedDocumentError(`corrupt ZIP-based document (cannot inflate ${entry.name})`);
    }
  }
  throw new UnsupportedDocumentError(`unsupported ZIP compression method ${entry.method} in ${entry.name}`);
}

const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
};

export function decodeXmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (whole, body: string) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const code = Number.parseInt(body.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    if (body.startsWith('#')) {
      const code = Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[body] ?? whole;
  });
}

/**
 * Pull text out of an XML part: text runs in `textTag` elements (w:t/a:t/t)
 * joined per paragraph-ish container, or — with no textTag — every text
 * node with block tags turned into line breaks (ODF/EPUB XHTML).
 */
function xmlText(xml: string, textTag?: string): string {
  let work = xml
    .replace(/<\?[\s\S]*?\?>/g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '');
  if (textTag) {
    // Paragraph / row / slide breaks first, tabs and line breaks inline.
    work = work
      .replace(/<w:tab\b[^>]*\/>/g, '\t')
      .replace(/<(?:w:br|a:br)\b[^>]*\/>/g, '\n')
      .replace(/<\/(?:w:p|a:p|text:p|text:h|tr|row)>/g, '\n');
    const runs: string[] = [];
    const re = new RegExp(`<${textTag}(?:\\s[^>]*)?>([\\s\\S]*?)</${textTag}>|\\n`, 'g');
    let match: RegExpExecArray | null;
    let line = '';
    const flush = () => { if (line.trim()) runs.push(line.trim()); line = ''; };
    while ((match = re.exec(work)) !== null) {
      if (match[0] === '\n') { flush(); continue; }
      line += decodeXmlEntities(match[1] ?? '');
    }
    flush();
    return runs.join('\n');
  }
  work = work
    .replace(/<br\b[^>]*\/?>/gi, '\n')
    .replace(/<\/(?:p|h[1-6]|li|tr|div|section|article|text:p|text:h|table:table-row)>/gi, '\n')
    .replace(/<\/(?:td|th|table:table-cell)>/gi, '\t');
  return decodeXmlEntities(work.replace(/<[^>]+>/g, ''))
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
}

function partText(data: Buffer, entries: ZipEntry[], name: string, textTag?: string): string | undefined {
  const entry = entries.find((e) => e.name === name);
  if (!entry) return undefined;
  return xmlText(readEntry(data, entry).toString('utf8'), textTag);
}

function partsText(
  data: Buffer,
  entries: ZipEntry[],
  pattern: RegExp,
  textTag?: string,
): string {
  const matched = entries
    .filter((e) => pattern.test(e.name))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  return matched
    .map((e) => xmlText(readEntry(data, e).toString('utf8'), textTag))
    .filter((text) => text.trim())
    .join('\n\n');
}

function extractXlsx(data: Buffer, entries: ZipEntry[]): string {
  const shared: string[] = [];
  const sharedEntry = entries.find((e) => e.name === 'xl/sharedStrings.xml');
  if (sharedEntry) {
    const xml = readEntry(data, sharedEntry).toString('utf8');
    for (const si of xml.match(/<si>[\s\S]*?<\/si>/g) ?? []) {
      shared.push(xmlText(si, 't'));
    }
  }
  const sheets = entries
    .filter((e) => /^xl\/worksheets\/sheet\d+\.xml$/.test(e.name))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  const lines: string[] = [];
  for (const sheet of sheets) {
    const xml = readEntry(data, sheet).toString('utf8');
    for (const row of xml.match(/<row\b[^>]*>[\s\S]*?<\/row>/g) ?? []) {
      const cells: string[] = [];
      for (const cell of row.match(/<c\b[^>]*(?:\/>|>[\s\S]*?<\/c>)/g) ?? []) {
        const type = /\bt="([^"]+)"/.exec(cell)?.[1];
        const value = /<v>([\s\S]*?)<\/v>/.exec(cell)?.[1];
        if (type === 's' && value !== undefined) {
          const text = shared[Number.parseInt(value, 10)];
          if (text) cells.push(text);
        } else if (type === 'inlineStr') {
          const text = xmlText(cell, 't');
          if (text) cells.push(text);
        } else if (value !== undefined && value.trim() !== '') {
          cells.push(decodeXmlEntities(value.trim()));
        }
      }
      if (cells.length) lines.push(cells.join('\t'));
    }
  }
  // Shared strings not referenced by any sheet cell still carry content
  // when a producer omits worksheet parts; only fall back then.
  if (!lines.length && shared.length) return shared.filter(Boolean).join('\n');
  return lines.join('\n');
}

function extractEpub(data: Buffer, entries: ZipEntry[]): string {
  const byName = new Map(entries.map((e) => [e.name, e]));
  const container = byName.get('META-INF/container.xml');
  let opfPath: string | undefined;
  if (container) {
    const xml = readEntry(data, container).toString('utf8');
    opfPath = /full-path="([^"]+)"/.exec(xml)?.[1];
  }
  const ordered: string[] = [];
  if (opfPath && byName.has(opfPath)) {
    const opf = readEntry(data, byName.get(opfPath)!).toString('utf8');
    const base = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : '';
    const manifest = new Map<string, string>();
    for (const item of opf.match(/<item\b[^>]*>/g) ?? []) {
      const id = /\bid="([^"]+)"/.exec(item)?.[1];
      const href = /\bhref="([^"]+)"/.exec(item)?.[1];
      if (id && href) manifest.set(id, base + decodeURIComponent(href.split('#')[0]!));
    }
    for (const ref of opf.match(/<itemref\b[^>]*>/g) ?? []) {
      const idref = /\bidref="([^"]+)"/.exec(ref)?.[1];
      const href = idref ? manifest.get(idref) : undefined;
      if (href && byName.has(href)) ordered.push(href);
    }
  }
  const names = ordered.length
    ? ordered
    : entries.filter((e) => /\.x?html?$/i.test(e.name)).map((e) => e.name).sort();
  return names
    .map((name) => xmlText(readEntry(data, byName.get(name)!).toString('utf8')))
    .filter((text) => text.trim())
    .join('\n\n');
}

/**
 * Extract plain text from a ZIP-container document. Throws
 * UnsupportedDocumentError for unknown extensions (including PDF) and for
 * corrupt/oversized archives; never returns binary garbage.
 */
export function extractBinaryDocumentText(name: string, data: Buffer): string {
  const ext = extensionOf(name);
  if (!BINARY_EXTENSIONS.has(ext)) {
    throw new UnsupportedDocumentError(
      `unsupported document type: ${ext || '(none)'} (supported: ${SUPPORTED_FORMATS_LABEL})`,
    );
  }
  const entries = readZipEntries(data);
  let text: string;
  switch (ext) {
    case 'docx': {
      const main = partText(data, entries, 'word/document.xml', 'w:t');
      if (main === undefined) throw new UnsupportedDocumentError('invalid .docx: word/document.xml missing');
      const extra = partsText(data, entries, /^word\/(?:header|footer)\d+\.xml$/, 'w:t');
      text = [main, extra].filter((part) => part.trim()).join('\n\n');
      break;
    }
    case 'pptx':
      text = partsText(data, entries, /^ppt\/slides\/slide\d+\.xml$/, 'a:t');
      if (!text) throw new UnsupportedDocumentError('invalid .pptx: no slide text found');
      break;
    case 'xlsx':
      text = extractXlsx(data, entries);
      if (!text) throw new UnsupportedDocumentError('invalid .xlsx: no cell text found');
      break;
    case 'epub':
      text = extractEpub(data, entries);
      if (!text) throw new UnsupportedDocumentError('invalid .epub: no chapter text found');
      break;
    default: { // odt / ods / odp
      const content = partText(data, entries, 'content.xml');
      if (content === undefined) throw new UnsupportedDocumentError(`invalid .${ext}: content.xml missing`);
      text = content;
    }
  }
  if (!text.trim()) throw new UnsupportedDocumentError(`no extractable text in ${name}`);
  return text;
}
