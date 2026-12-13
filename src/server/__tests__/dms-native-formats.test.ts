import { describe, expect, it } from 'vitest';
import { matchesDmsSignature } from '@/server/dms-file-verification';
import { effectiveDmsMime } from '@/lib/dms/batch-admission';

describe('autonomous and native format agreement', () => {
  it.each(['text/plain', 'text/markdown'])('accepts bilingual Markdown as %s', (mime) => {
    expect(effectiveDmsMime('sample.MD', mime)).toBe(mime);
    expect(matchesDmsSignature(Buffer.from('\uFEFFعربي\nEnglish'), mime)).toBe(true);
  });
  it.each([Buffer.from(' \t'),Buffer.from([0xf0,0x9f]),Buffer.from('binary\0'),Buffer.from('%PDF-1.7'),
    Buffer.from('PK\x03\x04'),Buffer.from('<html>content'),Buffer.from('<svg>')])('refuses ambiguous text', (bytes) => {
    expect(matchesDmsSignature(bytes,'text/plain')).toBe(false);
  });
  it('requires the actual slide deck package', () => {
    const mime = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
    expect(effectiveDmsMime('sample.pptx',mime)).toBe(mime);
    expect(effectiveDmsMime('sample.xls',mime)).toBeNull();
    expect(matchesDmsSignature(Buffer.from('PK\x03\x04ppt/presentation.xml'),mime)).toBe(false);
  });
});
