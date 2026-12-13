import { describe, expect, it } from 'vitest';
import { chunkText, detectFileType, extractText } from './knowledge-document-parser';
import { buildDocx, buildPdf, buildZip } from './knowledge-test-fixtures';

describe('detectFileType', () => {
  it('accepts supported extensions only when the magic bytes agree', () => {
    expect(detectFileType('a.pdf', buildPdf(['x']))).toBe('pdf');
    expect(detectFileType('a.DOCX', buildDocx(['x']))).toBe('docx');
    expect(detectFileType('notes.md', Buffer.from('# hi'))).toBe('md');
    expect(detectFileType('notes.txt', Buffer.from('hi'))).toBe('txt');
  });

  it('rejects unsupported extensions and spoofed content', () => {
    expect(detectFileType('a.exe', Buffer.from('MZ'))).toBeNull();
    expect(detectFileType('a.html', Buffer.from('<script>'))).toBeNull();
    expect(detectFileType('fake.pdf', Buffer.from('MZ\x90\x00'))).toBeNull();
    expect(detectFileType('fake.docx', Buffer.from('%PDF-1.4'))).toBeNull();
    expect(detectFileType('noext', Buffer.from('hello'))).toBeNull();
  });
});

describe('extractText', () => {
  it('extracts text from a PDF in the isolated worker', async () => {
    const result = await extractText('pdf', buildPdf(['Refunds within 30 days', 'Ships from Pune']));
    expect(result).toEqual({ ok: true, text: expect.stringContaining('Refunds within 30 days') });
  });

  it('rejects a huge run of spaces quickly instead of blocking the event loop', async () => {
    const started = Date.now();
    const result = await extractText('txt', Buffer.from(`a${' '.repeat(2_000_000)}b`));
    expect(result).toEqual({ ok: false, reason: 'too_much_text' });
    expect(await extractText('txt', Buffer.from(`a${' '.repeat(900_000)}b`))).toEqual({ ok: false, reason: 'too_much_text' });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('kills a parse that grows process memory past the limit', async () => {
    const bomb = buildDocx(['x'.repeat(200 * 1024 * 1024)], true);
    expect(bomb.length).toBeLessThan(1024 * 1024);
    expect(await extractText('docx', bomb, 128 * 1024 * 1024)).toEqual({ ok: false, reason: 'too_large' });
  });

  it('extracts text from a DOCX', async () => {
    const result = await extractText('docx', buildDocx(['Wholesale minimum is 50 units.', 'Second paragraph.']));
    expect(result.ok && result.text).toContain('Wholesale minimum is 50 units.');
  });

  it('reports encrypted PDFs', async () => {
    expect(await extractText('pdf', buildPdf(['secret'], { encrypted: true }))).toEqual({ ok: false, reason: 'encrypted' });
  });

  it('reports corrupt PDF and DOCX as parse failures', async () => {
    expect(await extractText('pdf', Buffer.from('%PDF-1.4\n garbage'))).toEqual({ ok: false, reason: 'parse_failed' });
    expect(await extractText('docx', buildZip({ 'hello.txt': 'not a docx' }))).toEqual({ ok: false, reason: 'parse_failed' });
  });

  it('rejects invalid UTF-8 and binary text files', async () => {
    expect(await extractText('txt', Buffer.from([0xff, 0xfe, 0x41]))).toEqual({ ok: false, reason: 'parse_failed' });
    expect(await extractText('txt', Buffer.from('ab\u0000cd'))).toEqual({ ok: false, reason: 'parse_failed' });
  });

  it('reports empty and oversized text', async () => {
    expect(await extractText('md', Buffer.from('  \n\n '))).toEqual({ ok: false, reason: 'empty_text' });
    expect(await extractText('txt', Buffer.from('a'.repeat(500_001)))).toEqual({ ok: false, reason: 'too_much_text' });
  });
});

describe('chunkText', () => {
  it('keeps short text as one chunk and splits long text near the target size', () => {
    expect(chunkText('one\n\ntwo')).toEqual(['one\n\ntwo']);
    const long = Array.from({ length: 50 }, (_, i) => `Paragraph ${i} ${'word '.repeat(40)}`).join('\n\n');
    const chunks = chunkText(long);
    expect(chunks.length).toBeGreaterThan(5);
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(1000);
    expect(chunks.join(' ').replace(/\s+/g, ' ')).toBe(long.replace(/\s+/g, ' ').trim());
  });

  it('hard-splits a single word longer than the target', () => {
    const chunks = chunkText('x'.repeat(2500));
    expect(chunks.map((c) => c.length)).toEqual([1000, 1000, 500]);
  });
});
