import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';

import { buildZipArchive } from '../admin/v1/domains/plugin-install.js';
import { parseSkillMd, SkillError, SkillsStore, validateSkillName } from './store.js';

const tmpDirs: string[] = [];
function tmpStore(opts?: ConstructorParameters<typeof SkillsStore>[1]): SkillsStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moho-skills-'));
  tmpDirs.push(dir);
  return new SkillsStore(path.join(dir, 'skills'), opts);
}
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const SKILL_MD = '---\nname: demo-skill\ndescription: Helps with demos\n---\n# Demo\nUse the demo checklist.\n';

function packZip(entries: Array<{ name: string; data: string | Buffer }> = [
  { name: 'SKILL.md', data: SKILL_MD },
  { name: 'references/guide.md', data: '# Guide\nstep one\n' },
  { name: 'scripts/run.py', data: 'print("never executed")\n' },
]): Buffer {
  return buildZipArchive(entries.map((e) => ({
    name: e.name,
    data: Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data, 'utf8'),
  })));
}

/** Hand-crafted zip for entries buildZipArchive cannot express (symlinks, deflate bombs). */
function craftZip(entries: Array<{
  name: string;
  data: Buffer;
  method?: 0 | 8;
  externalAttrs?: number;
}>): Buffer {
  const crcTable = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c;
  }
  const crc32 = (data: Buffer): number => {
    let crc = 0xffffffff;
    for (const byte of data) crc = crcTable[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
  };
  const chunks: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const method = entry.method ?? 0;
    const compressed = method === 8 ? deflateRawSync(entry.data) : entry.data;
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const crc = crc32(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    chunks.push(local, nameBuf, compressed);
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(20, 6);
    header.writeUInt16LE(0x0800, 8);
    header.writeUInt16LE(method, 10);
    header.writeUInt32LE(crc, 16);
    header.writeUInt32LE(compressed.length, 20);
    header.writeUInt32LE(entry.data.length, 24);
    header.writeUInt16LE(nameBuf.length, 28);
    header.writeUInt32LE(entry.externalAttrs ?? 0, 38);
    header.writeUInt32LE(offset, 42);
    central.push(header, nameBuf);
    offset += local.length + nameBuf.length + compressed.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, centralBuf, end]);
}

describe('parseSkillMd / validateSkillName', () => {
  it('parses frontmatter and falls back to first paragraph', () => {
    const parsed = parseSkillMd(SKILL_MD);
    expect(parsed.name).toBe('demo-skill');
    expect(parsed.description).toBe('Helps with demos');
    expect(parsed.body).toContain('# Demo');
    expect(parseSkillMd('# Title\n\nFirst para here.\n').description).toBe('First para here.');
  });

  it('rejects reserved and malformed names', () => {
    for (const bad of ['neo', 'batch', 'by-name', '../etc', 'UPPER', '-lead', 'a'.repeat(65), 'has space']) {
      expect(() => validateSkillName(bad), bad).toThrow(SkillError);
    }
    expect(validateSkillName('ok-name_1.2')).toBe('ok-name_1.2');
  });
});

describe('SkillsStore install / list / update / delete', () => {
  it('installs a zip pack, lists it enabled with runtime disclosure', async () => {
    const store = tmpStore();
    const { skill, replaced, warnings } = await store.installZip(packZip(), { filename: 'demo.zip' });
    expect(replaced).toBe(false);
    expect(skill.name).toBe('demo-skill');
    expect(skill.description).toBe('Helps with demos');
    expect(skill.enabled).toBe(true);
    expect(skill.active).toBe(true);
    expect(skill.source_type).toBe('local');
    expect(skill.file_count).toBe(3);
    expect(skill.runtime.injection).toBe('opt-in');
    expect(skill.runtime.scripts_executed).toBe(false);
    expect(skill.scripts_enabled).toBe(false);
    expect(skill.scripts).toEqual([
      { path: 'scripts/run.py', supported: true, interpreter: 'python3' },
    ]);
    expect(warnings.join(' ')).toContain('not executed on install');

    const listed = await store.list();
    expect(listed.map((s) => s.name)).toEqual(['demo-skill']);
    expect(fs.existsSync(path.join(store.root, 'demo-skill', 'scripts', 'run.py'))).toBe(true);
  });

  it('accepts a wrapper directory and a bare SKILL.md upload', async () => {
    const store = tmpStore();
    const wrapped = packZip([
      { name: 'wrapped-skill/SKILL.md', data: '---\ndescription: wrapped\n---\nbody\n' },
      { name: 'wrapped-skill/notes.txt', data: 'hi\n' },
    ]);
    const { skill } = await store.installZip(wrapped, { filename: 'whatever.zip' });
    expect(skill.name).toBe('wrapped-skill');

    const bare = await store.installMarkdown(
      Buffer.from('---\nname: bare-skill\ndescription: bare\n---\nbody\n'),
      { filename: 'SKILL.md' },
    );
    expect(bare.skill.name).toBe('bare-skill');
    expect((await store.list()).map((s) => s.name)).toEqual(['bare-skill', 'wrapped-skill']);
  });

  it('refuses duplicate install without overwrite; overwrite preserves enabled state', async () => {
    const store = tmpStore();
    await store.installZip(packZip(), { filename: 'demo.zip' });
    await expect(store.installZip(packZip(), { filename: 'demo.zip' }))
      .rejects.toMatchObject({ status: 409 });
    await store.update('demo-skill', { enabled: false });
    const { skill, replaced } = await store.installZip(
      packZip([{ name: 'SKILL.md', data: SKILL_MD.replace('demos', 'demos v2') }]),
      { filename: 'demo.zip', overwrite: true },
    );
    expect(replaced).toBe(true);
    expect(skill.enabled).toBe(false);
    expect(skill.description).toBe('Helps with demos v2');
    expect(skill.file_count).toBe(1);
  });

  it('updates metadata, toggles enabled, deletes', async () => {
    const store = tmpStore();
    await store.installZip(packZip(), { filename: 'demo.zip' });
    const patched = await store.update('demo-skill', {
      enabled: false, display_name: 'Demo!', description: 'overridden',
    });
    expect(patched.enabled).toBe(false);
    expect(patched.active).toBe(false);
    expect(patched.display_name).toBe('Demo!');
    expect(patched.description).toBe('overridden');
    await expect(store.update('missing', { enabled: true })).rejects.toMatchObject({ status: 404 });
    await expect(store.remove('demo-skill')).resolves.toEqual({ name: 'demo-skill', deleted: true });
    expect(await store.list()).toEqual([]);
    await expect(store.get('demo-skill')).rejects.toMatchObject({ status: 404 });
  });

  it('lists a hand-placed skill directory without a sidecar as enabled', async () => {
    const store = tmpStore();
    const dir = path.join(store.root, 'manual-skill');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: manual-skill\ndescription: by hand\n---\nbody\n');
    const listed = await store.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ name: 'manual-skill', enabled: true, description: 'by hand' });
  });
});

describe('SkillsStore upload safety', () => {
  it('rejects traversal, absolute, backslash and duplicate entries', async () => {
    const store = tmpStore();
    for (const evil of ['../evil.md', '/abs.md', 'a\\b.md', 'sub/../../evil.md']) {
      const zip = packZip([
        { name: 'SKILL.md', data: SKILL_MD },
        { name: evil, data: 'x' },
      ]);
      await expect(store.installZip(zip, { filename: 'evil.zip' }), evil)
        .rejects.toMatchObject({ status: 400 });
    }
    const duplicate = packZip([
      { name: 'SKILL.md', data: SKILL_MD },
      { name: 'skill.md', data: SKILL_MD },
    ]);
    await expect(store.installZip(duplicate, { filename: 'dup.zip' }))
      .rejects.toMatchObject({ status: 400 });
    expect(await store.list()).toEqual([]);
    expect(fs.existsSync(path.join(store.root, '..', 'evil.md'))).toBe(false);
  });

  it('rejects symlink entries and the reserved sidecar', async () => {
    const store = tmpStore();
    const symlinkZip = craftZip([
      { name: 'SKILL.md', data: Buffer.from(SKILL_MD) },
      { name: 'link.md', data: Buffer.from('/etc/passwd'), externalAttrs: (0o120777 << 16) >>> 0 },
    ]);
    await expect(store.installZip(symlinkZip, { filename: 'link.zip' }))
      .rejects.toMatchObject({ status: 400 });
    const sidecarZip = packZip([
      { name: 'SKILL.md', data: SKILL_MD },
      { name: '.mohobot-skill.json', data: '{"enabled":true}' },
    ]);
    await expect(store.installZip(sidecarZip, { filename: 'side.zip' }))
      .rejects.toMatchObject({ status: 400 });
  });

  it('rejects zip bombs by total-size and ratio caps', async () => {
    const store = tmpStore({ limits: { maxTotalBytes: 64 * 1024 } });
    const bomb = craftZip([
      { name: 'SKILL.md', data: Buffer.from(SKILL_MD) },
      { name: 'big.txt', data: Buffer.alloc(256 * 1024, 0x61), method: 8 },
    ]);
    await expect(store.installZip(bomb, { filename: 'bomb.zip' }))
      .rejects.toMatchObject({ status: 413 });

    const ratioStore = tmpStore();
    const ratioBomb = craftZip([
      { name: 'SKILL.md', data: Buffer.from(SKILL_MD) },
      { name: 'big.txt', data: Buffer.alloc(2 * 1024 * 1024, 0), method: 8 },
    ]);
    await expect(ratioStore.installZip(ratioBomb, { filename: 'ratio.zip' }))
      .rejects.toMatchObject({ status: 413 });
  });

  it('rejects packs without SKILL.md, with bad names, and non-zip uploads', async () => {
    const store = tmpStore();
    await expect(store.installZip(packZip([{ name: 'readme.md', data: 'x' }]), { filename: 'x.zip' }))
      .rejects.toMatchObject({ status: 400 });
    await expect(store.installZip(
      packZip([{ name: 'SKILL.md', data: '---\nname: neo\n---\nbody\n' }]),
      { filename: 'neo.zip' },
    )).rejects.toMatchObject({ status: 400 });
    await expect(store.installZip(Buffer.from('not a zip'), { filename: 'x.zip' }))
      .rejects.toMatchObject({ status: 400 });
    await expect(store.installZip(Buffer.alloc(0), { filename: 'x.zip' }))
      .rejects.toMatchObject({ status: 400 });
  });
});

describe('SkillsStore files', () => {
  it('lists files recursively without the sidecar, reads and edits text', async () => {
    const store = tmpStore();
    await store.installZip(packZip(), { filename: 'demo.zip' });
    const files = await store.listFiles('demo-skill');
    expect(files.map((f) => f.path)).toEqual([
      'SKILL.md', 'references', 'references/guide.md', 'scripts', 'scripts/run.py',
    ]);
    expect(files.find((f) => f.path === 'references/guide.md')?.editable).toBe(true);

    const sub = await store.listFiles('demo-skill', 'references');
    expect(sub.map((f) => f.path)).toEqual(['references', 'references/guide.md']);

    const read = await store.readTextFile('demo-skill', 'references/guide.md');
    expect(read.content).toContain('step one');

    const written = await store.writeTextFile('demo-skill', 'references/guide.md', '# Guide v2\n');
    expect(written.size).toBe(Buffer.byteLength('# Guide v2\n'));
    expect((await store.readTextFile('demo-skill', 'references/guide.md')).content).toBe('# Guide v2\n');
  });

  it('refuses binary reads, traversal, symlink crossing and oversized edits', async () => {
    const store = tmpStore();
    await store.installZip(packZip([
      { name: 'SKILL.md', data: SKILL_MD },
      { name: 'logo.png', data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]) },
      { name: 'fake.md', data: Buffer.from([0x61, 0, 0x62]) },
    ]), { filename: 'demo.zip' });

    await expect(store.readTextFile('demo-skill', 'logo.png')).rejects.toMatchObject({ status: 415 });
    await expect(store.readTextFile('demo-skill', 'fake.md')).rejects.toMatchObject({ status: 415 });
    await expect(store.readTextFile('demo-skill', '../demo-skill/SKILL.md'))
      .rejects.toMatchObject({ status: 400 });
    await expect(store.readTextFile('demo-skill', '.mohobot-skill.json'))
      .rejects.toMatchObject({ status: 400 });
    await expect(store.writeTextFile('demo-skill', 'new-file.md', 'x'))
      .rejects.toMatchObject({ status: 404 });
    await expect(store.writeTextFile('demo-skill', 'SKILL.md', 'x'.repeat(600 * 1024)))
      .rejects.toMatchObject({ status: 413 });

    const linkPath = path.join(store.root, 'demo-skill', 'escape.md');
    fs.symlinkSync('/etc/passwd', linkPath);
    await expect(store.readTextFile('demo-skill', 'escape.md')).rejects.toMatchObject({ status: 400 });
    const files = await store.listFiles('demo-skill');
    expect(files.map((f) => f.path)).not.toContain('escape.md');
  });

  it('archives the pack as a re-installable zip without the sidecar', async () => {
    const store = tmpStore();
    await store.installZip(packZip(), { filename: 'demo.zip' });
    const zip = await store.archive('demo-skill');
    const other = tmpStore();
    const { skill } = await other.installZip(zip, { filename: 'demo-skill.zip' });
    expect(skill.name).toBe('demo-skill');
    expect(skill.file_count).toBe(3);
    await expect(store.archive('missing')).rejects.toMatchObject({ status: 404 });
  });
});

describe('SkillsStore contextBlock (opt-in injection source)', () => {
  it('includes only enabled skills, bounded, with untrusted framing header', async () => {
    const store = tmpStore();
    expect(await store.contextBlock()).toBeUndefined();
    await store.installZip(packZip(), { filename: 'demo.zip' });
    await store.installMarkdown(
      Buffer.from('---\nname: off-skill\ndescription: disabled one\n---\nsecret body\n'),
      { filename: 'SKILL.md' },
    );
    await store.update('off-skill', { enabled: false });

    const block = await store.contextBlock(4000);
    expect(block).toContain('[Installed skills]');
    expect(block).toContain('untrusted reference material');
    expect(block).toContain('not executed');
    expect(block).toContain('demo-skill');
    expect(block).toContain('Use the demo checklist.');
    expect(block).not.toContain('off-skill');
    expect(block).not.toContain('secret body');

    const tiny = await store.contextBlock(200);
    expect(tiny!.length).toBeLessThanOrEqual(200);

    await store.update('demo-skill', { enabled: false });
    expect(await store.contextBlock()).toBeUndefined();
  });
});
