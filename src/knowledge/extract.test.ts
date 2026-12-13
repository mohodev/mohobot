import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';

import {
  BINARY_EXTENSIONS,
  extractBinaryDocumentText,
  UnsupportedDocumentError,
} from './extract.js';

/** Minimal ZIP writer (stored or raw-deflate) for building fixtures. */
function zip(parts: Record<string, string>, method: 0 | 8 = 8): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(parts)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const raw = Buffer.from(content, 'utf8');
    const stored = method === 8 ? zlib.deflateRawSync(raw) : raw;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(stored.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, stored);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(stored.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + stored.length;
  }
  const centralSize = centrals.reduce((n, b) => n + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(parts).length, 8);
  eocd.writeUInt16LE(Object.keys(parts).length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, eocd]);
}

describe('extractBinaryDocumentText', () => {
  it('extracts docx paragraphs, entities and headers', () => {
    const data = zip({
      'word/document.xml':
        '<w:document><w:body>'
        + '<w:p><w:r><w:t>部署 &amp; 回滚</w:t></w:r><w:r><w:t>指南</w:t></w:r></w:p>'
        + '<w:p><w:r><w:t>第二段 &#x4E2D;&#25991;</w:t></w:r></w:p>'
        + '</w:body></w:document>',
      'word/header1.xml': '<w:hdr><w:p><w:r><w:t>页眉</w:t></w:r></w:p></w:hdr>',
    });
    expect(extractBinaryDocumentText('guide.docx', data)).toBe('部署 & 回滚指南\n第二段 中文\n\n页眉');
  });

  it('extracts pptx slides in numeric order (stored entries too)', () => {
    const data = zip({
      'ppt/slides/slide10.xml': '<p:sld><a:p><a:r><a:t>第十页</a:t></a:r></a:p></p:sld>',
      'ppt/slides/slide2.xml': '<p:sld><a:p><a:r><a:t>第二页</a:t></a:r></a:p></p:sld>',
    }, 0);
    expect(extractBinaryDocumentText('deck.pptx', data)).toBe('第二页\n\n第十页');
  });

  it('extracts xlsx shared/inline/number cells per row', () => {
    const data = zip({
      'xl/sharedStrings.xml': '<sst><si><t>名称</t></si><si><t>洛天依</t></si></sst>',
      'xl/worksheets/sheet1.xml':
        '<worksheet><sheetData>'
        + '<row><c t="s"><v>0</v></c><c t="s"><v>1</v></c><c><v>42</v></c></row>'
        + '<row><c t="inlineStr"><is><t>内联</t></is></c></row>'
        + '</sheetData></worksheet>',
    });
    expect(extractBinaryDocumentText('table.xlsx', data)).toBe('名称\t洛天依\t42\n内联');
  });

  it('extracts epub chapters in spine order', () => {
    const data = zip({
      'META-INF/container.xml': '<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>',
      'OEBPS/content.opf':
        '<package><manifest>'
        + '<item id="c2" href="ch2.xhtml"/><item id="c1" href="ch1.xhtml"/>'
        + '</manifest><spine><itemref idref="c1"/><itemref idref="c2"/></spine></package>',
      'OEBPS/ch1.xhtml': '<html><body><h1>第一章</h1><p>正文一</p><script>evil()</script></body></html>',
      'OEBPS/ch2.xhtml': '<html><body><p>正文二</p></body></html>',
    });
    expect(extractBinaryDocumentText('book.epub', data)).toBe('第一章\n正文一\n\n正文二');
  });

  it('extracts odt content.xml', () => {
    const data = zip({
      'content.xml': '<office:document-content><office:body><office:text>'
        + '<text:h>标题</text:h><text:p>段落 &lt;一&gt;</text:p>'
        + '</office:text></office:body></office:document-content>',
    });
    expect(extractBinaryDocumentText('note.odt', data)).toBe('标题\n段落 <一>');
  });

  it('rejects pdf and legacy formats explicitly, listing what is supported', () => {
    expect(BINARY_EXTENSIONS.has('pdf')).toBe(false);
    expect(() => extractBinaryDocumentText('scan.pdf', Buffer.from('%PDF-1.4')))
      .toThrow(/unsupported document type: pdf.*docx.*PDF.*not supported/);
    expect(() => extractBinaryDocumentText('old.xls', Buffer.from('x')))
      .toThrow(UnsupportedDocumentError);
  });

  it('rejects corrupt archives and missing parts instead of returning garbage', () => {
    expect(() => extractBinaryDocumentText('x.docx', Buffer.from('not a zip at all, plain text')))
      .toThrow(/not a valid ZIP/);
    expect(() => extractBinaryDocumentText('x.docx', zip({ 'word/styles.xml': '<w:styles/>' })))
      .toThrow(/word\/document\.xml missing/);
    const empty = zip({ 'word/document.xml': '<w:document><w:body/></w:document>' });
    expect(() => extractBinaryDocumentText('x.docx', empty)).toThrow(/no extractable text/);
  });

  it('caps uncompressed size (zip bomb fails closed)', () => {
    const bomb = zip({ 'word/document.xml': `<w:document>${'a'.repeat(9 * 1024 * 1024)}</w:document>` });
    expect(bomb.length).toBeLessThan(1024 * 1024);
    expect(() => extractBinaryDocumentText('bomb.docx', bomb)).toThrow(/too large/);
  });
});
