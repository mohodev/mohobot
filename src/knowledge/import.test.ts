import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import zlib from 'node:zlib';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  fetchImportUrl,
  isPublicIp,
  KnowledgeImportError,
  MAX_IMPORT_BYTES,
  readImportFile,
  resolveImportPath,
  type ImportUrlDeps,
  type ImportUrlResponse,
  type ResolvedAddress,
} from './import.js';

describe('isPublicIp', () => {
  it('accepts globally routable addresses', () => {
    for (const ip of [
      '8.8.8.8', '1.1.1.1', '93.184.216.34', '172.32.0.1', '100.128.0.1',
      '2606:4700:4700::1111', '2001:4860:4860::8888', '::ffff:8.8.8.8', '::ffff:808:808',
    ]) {
      expect(isPublicIp(ip), ip).toBe(true);
    }
  });

  it('rejects loopback/private/link-local/CGNAT/reserved IPv4', () => {
    for (const ip of [
      '127.0.0.1', '127.1.2.3', '10.0.0.1', '172.16.0.1', '172.31.255.255',
      '192.168.1.1', '169.254.169.254', '100.64.0.1', '100.127.255.255',
      '0.0.0.0', '0.1.2.3', '224.0.0.1', '239.1.1.1', '240.0.0.1',
      '255.255.255.255', '192.0.0.1', '192.0.2.1', '198.51.100.1',
      '203.0.113.1', '198.18.0.1', '198.19.255.255', '192.88.99.1',
    ]) {
      expect(isPublicIp(ip), ip).toBe(false);
    }
  });

  it('rejects special IPv6 forms including mapped/6to4/Teredo/NAT64', () => {
    for (const ip of [
      '::1', '::', 'fe80::1', 'fe9f::1', 'fc00::1', 'fd12:3456::1', 'ff02::1',
      '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:10.0.0.1', '::ffff:a9fe:a9fe',
      '2001:db8::1', '2001::1', '2001:2::1', '2001:10::1', '2001:20::1',
      '2002:7f00:1::1', '64:ff9b::a9fe:a9fe', '100::1', '3fff::1', '5f00::1',
    ]) {
      expect(isPublicIp(ip), ip).toBe(false);
    }
  });

  it('fails closed on garbage', () => {
    for (const ip of ['', 'localhost', '999.1.1.1', '1.2.3', '::ffff:999.1.1.1', 'gggg::1']) {
      expect(isPublicIp(ip), ip).toBe(false);
    }
  });
});

describe('server-path import allowlist', () => {
  let root: string;
  let outside: string;

  beforeEach(async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-import-'));
    root = path.join(base, 'knowledge-import');
    outside = path.join(base, 'outside');
    await fs.mkdir(path.join(root, 'sub'), { recursive: true });
    await fs.mkdir(outside, { recursive: true });
    await fs.writeFile(path.join(root, 'a.md'), '# alpha doc');
    await fs.writeFile(path.join(root, 'sub', 'b.txt'), 'beta doc');
    await fs.writeFile(path.join(root, 'scan.pdf'), '%PDF-1.4');
    await fs.writeFile(path.join(outside, 'secret.txt'), 'top secret');
    await fs.symlink(path.join(outside, 'secret.txt'), path.join(root, 'escape.txt'));
    await fs.symlink(path.join(root, 'a.md'), path.join(root, 'alias.md'));
  });

  afterEach(async () => {
    await fs.rm(path.dirname(root), { recursive: true, force: true });
  });

  it('reads relative, nested, absolute-inside and internal-symlink files', async () => {
    expect((await readImportFile(root, 'a.md')).text).toContain('alpha');
    expect((await readImportFile(root, 'sub/b.txt')).name).toBe('b.txt');
    expect((await readImportFile(root, path.join(root, 'a.md'))).text).toContain('alpha');
    expect((await readImportFile(root, 'alias.md')).text).toContain('alpha');
    expect(await resolveImportPath(root, './sub/../a.md')).toBe(await fs.realpath(path.join(root, 'a.md')));
  });

  it('rejects traversal, absolute-outside and symlink escape with 403', async () => {
    for (const requested of [
      '../outside/secret.txt',
      'sub/../../outside/secret.txt',
      path.join(outside, 'secret.txt'),
      '/etc/passwd',
      'escape.txt',
      '../outside/missing.txt',
      '..',
    ]) {
      const error = await readImportFile(root, requested).catch((e: unknown) => e);
      expect(error, requested).toBeInstanceOf(KnowledgeImportError);
      expect((error as KnowledgeImportError).status, requested).toBe(403);
    }
  });

  it('rejects missing files, directories, non-text extensions and oversize', async () => {
    await expect(readImportFile(root, 'missing.txt')).rejects.toMatchObject({ status: 400 });
    await expect(readImportFile(root, 'sub')).rejects.toMatchObject({ status: 400 });
    await expect(readImportFile(root, 'scan.pdf')).rejects.toThrow(/unsupported document type/);
    await fs.writeFile(path.join(root, 'big.txt'), 'x'.repeat(MAX_IMPORT_BYTES + 1));
    await expect(readImportFile(root, 'big.txt')).rejects.toThrow(/too large/);
    await fs.writeFile(path.join(root, 'binary.txt'), Buffer.from([0xff, 0xfe, 0x41]));
    await expect(readImportFile(root, 'binary.txt')).rejects.toThrow(/not valid utf-8/);
  });

  it('rejects FIFOs instead of hanging on open', async () => {
    execFileSync('mkfifo', [path.join(root, 'pipe.txt')]);
    await expect(readImportFile(root, 'pipe.txt')).rejects.toThrow(/not a regular file/);
  });

  it('reports a missing import root explicitly', async () => {
    await expect(readImportFile(path.join(root, 'nope'), 'a.md'))
      .rejects.toThrow(/import directory does not exist/);
  });
});

// --- URL import with injected resolver/fetcher (no production backdoor) ---

function bodyOf(...chunks: Array<string | Buffer>): AsyncIterable<Uint8Array> {
  return (async function* () {
    for (const chunk of chunks) yield Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  })();
}

function response(status: number, headers: Record<string, string>, ...chunks: Array<string | Buffer>): ImportUrlResponse {
  return { status, headers, body: bodyOf(...chunks) };
}

interface Stub {
  deps: ImportUrlDeps;
  calls: Array<{ url: string; addresses: ResolvedAddress[] }>;
}

function stub(
  dnsMap: Record<string, ResolvedAddress[]>,
  handler: (url: URL) => ImportUrlResponse | Promise<ImportUrlResponse>,
  extra: Partial<ImportUrlDeps> = {},
): Stub {
  const calls: Stub['calls'] = [];
  return {
    calls,
    deps: {
      lookup: async (hostname) => {
        const rows = dnsMap[hostname];
        if (!rows) throw new Error(`ENOTFOUND ${hostname}`);
        return rows;
      },
      request: async (url, addresses) => {
        calls.push({ url: url.href, addresses });
        return handler(url);
      },
      ...extra,
    },
  };
}

const PUBLIC: ResolvedAddress[] = [{ address: '93.184.216.34', family: 4 }];

describe('fetchImportUrl SSRF guard', () => {
  it('fetches a public text document and pins validated addresses', async () => {
    const { deps, calls } = stub({ 'example.com': PUBLIC }, () =>
      response(200, { 'content-type': 'text/markdown; charset=utf-8' }, '# hello ', 'world'));
    const file = await fetchImportUrl('https://example.com/docs/guide.md', deps);
    expect(file).toMatchObject({ name: 'guide.md', text: '# hello world' });
    expect(calls).toEqual([{ url: 'https://example.com/docs/guide.md', addresses: PUBLIC }]);
  });

  it('rejects non-http schemes, credentials and non-default ports before fetching', async () => {
    const { deps, calls } = stub({}, () => response(200, {}, 'x'));
    for (const url of [
      'file:///etc/passwd',
      'ftp://example.com/a.txt',
      'gopher://example.com/',
      'https://user:pass@example.com/a.txt',
      'http://example.com:8080/a.txt',
      'https://example.com:8443/a.txt',
      'not a url',
    ]) {
      await expect(fetchImportUrl(url, deps), url).rejects.toMatchObject({ status: 400 });
    }
    expect(calls).toHaveLength(0);
  });

  it('rejects IP-literal private/loopback/metadata hosts incl. obfuscated forms', async () => {
    const { deps, calls } = stub({}, () => response(200, {}, 'x'));
    for (const url of [
      'http://127.0.0.1/admin',
      'http://0x7f000001/admin',
      'http://2130706433/admin',
      'http://[::1]/admin',
      'http://[::ffff:127.0.0.1]/admin',
      'http://169.254.169.254/latest/meta-data/',
      'http://10.1.2.3/a.txt',
      'http://[fe80::1]/a.txt',
    ]) {
      await expect(fetchImportUrl(url, deps), url).rejects.toMatchObject({ status: 400 });
    }
    expect(calls).toHaveLength(0);
  });

  it('rejects hostnames resolving to non-public or mixed answers', async () => {
    const cases: Record<string, ResolvedAddress[]> = {
      'private.example': [{ address: '192.168.0.5', family: 4 }],
      'mixed.example': [...PUBLIC, { address: '127.0.0.1', family: 4 }],
      'v6.example': [{ address: 'fd00::1', family: 6 }],
      'empty.example': [],
    };
    for (const [host, rows] of Object.entries(cases)) {
      const { deps, calls } = stub({ [host]: rows }, () => response(200, {}, 'x'));
      const expected = rows.length === 0 ? 502 : 400;
      await expect(fetchImportUrl(`https://${host}/a.txt`, deps), host)
        .rejects.toMatchObject({ status: expected });
      expect(calls, host).toHaveLength(0);
    }
    const { deps } = stub({}, () => response(200, {}, 'x'));
    await expect(fetchImportUrl('https://missing.example/a.txt', deps))
      .rejects.toMatchObject({ status: 502 });
  });

  it('re-validates redirect hops and refuses private targets and downgrades', async () => {
    const toPrivate = stub(
      { 'example.com': PUBLIC, 'internal.example': [{ address: '10.0.0.9', family: 4 }] },
      (url) => url.hostname === 'example.com'
        ? response(302, { location: 'https://internal.example/secret.txt' })
        : response(200, { 'content-type': 'text/plain' }, 'secret'),
    );
    await expect(fetchImportUrl('https://example.com/a.txt', toPrivate.deps))
      .rejects.toMatchObject({ status: 400 });
    expect(toPrivate.calls).toHaveLength(1);

    const downgrade = stub({ 'example.com': PUBLIC }, () =>
      response(301, { location: 'http://example.com/a.txt' }));
    await expect(fetchImportUrl('https://example.com/a.txt', downgrade.deps))
      .rejects.toThrow(/downgrades/);

    const loop = stub({ 'example.com': PUBLIC }, () =>
      response(302, { location: '/loop.txt' }));
    await expect(fetchImportUrl('https://example.com/loop.txt', { ...loop.deps, maxRedirects: 3 }))
      .rejects.toThrow(/exceeded 3 redirects/);
    expect(loop.calls).toHaveLength(4);
  });

  it('follows a public redirect chain to the final document', async () => {
    const { deps, calls } = stub(
      { 'example.com': PUBLIC, 'cdn.example': [{ address: '8.8.4.4', family: 4 }] },
      (url) => url.hostname === 'example.com'
        ? response(302, { location: 'https://cdn.example/final.txt' })
        : response(200, { 'content-type': 'text/plain' }, 'final body'),
    );
    const file = await fetchImportUrl('https://example.com/a.txt', deps);
    expect(file).toMatchObject({ name: 'final.txt', text: 'final body' });
    expect(calls.map((c) => c.url)).toEqual([
      'https://example.com/a.txt',
      'https://cdn.example/final.txt',
    ]);
  });

  it('enforces content-type, declared and streamed size caps, and HTTP errors', async () => {
    const pdf = stub({ 'example.com': PUBLIC }, () =>
      response(200, { 'content-type': 'application/pdf' }, '%PDF'));
    await expect(fetchImportUrl('https://example.com/a.pdf', pdf.deps))
      .rejects.toThrow(/content type is not text/);

    const noType = stub({ 'example.com': PUBLIC }, () => response(200, {}, 'plain'));
    expect((await fetchImportUrl('https://example.com/a.md', noType.deps)).text).toBe('plain');
    await expect(fetchImportUrl('https://example.com/download', noType.deps))
      .rejects.toThrow(/content type is not text/);

    const declared = stub({ 'example.com': PUBLIC }, () =>
      response(200, { 'content-type': 'text/plain', 'content-length': String(MAX_IMPORT_BYTES + 1) }, 'x'));
    await expect(fetchImportUrl('https://example.com/a.txt', declared.deps))
      .rejects.toThrow(/too large/);

    const streamed = stub({ 'example.com': PUBLIC }, () =>
      response(200, { 'content-type': 'text/plain' }, 'x'.repeat(400 * 1024), 'y'.repeat(400 * 1024)));
    await expect(fetchImportUrl('https://example.com/a.txt', streamed.deps))
      .rejects.toThrow(/too large/);

    const missing = stub({ 'example.com': PUBLIC }, () => response(404, {}, 'nope'));
    await expect(fetchImportUrl('https://example.com/a.txt', missing.deps))
      .rejects.toMatchObject({ status: 502 });
  });

  it('times out a hanging fetch and decodes declared charsets', async () => {
    const hanging: ImportUrlDeps = {
      lookup: async () => PUBLIC,
      request: (_url, _addresses, signal) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')));
      }),
      timeoutMs: 30,
    };
    await expect(fetchImportUrl('https://example.com/a.txt', hanging))
      .rejects.toMatchObject({ status: 504 });

    // GBK bytes for 中文
    const gbk = stub({ 'example.com': PUBLIC }, () =>
      response(200, { 'content-type': 'text/plain; charset=gbk' }, Buffer.from([0xd6, 0xd0, 0xce, 0xc4])));
    expect((await fetchImportUrl('https://example.com/a.txt', gbk.deps)).text).toBe('中文');

    const badUtf8 = stub({ 'example.com': PUBLIC }, () =>
      response(200, { 'content-type': 'text/plain' }, Buffer.from([0xff, 0x41])));
    await expect(fetchImportUrl('https://example.com/a.txt', badUtf8.deps))
      .rejects.toThrow(/not valid utf-8/);
  });

  it('decodes gzip bodies with the cap applied after decompression', async () => {
    const gz = stub({ 'example.com': PUBLIC }, () =>
      response(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip' },
        zlib.gzipSync('zipped hello')));
    expect((await fetchImportUrl('https://example.com/a.txt', gz.deps)).text).toBe('zipped hello');

    const bomb = stub({ 'example.com': PUBLIC }, () =>
      response(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip' },
        zlib.gzipSync('x'.repeat(MAX_IMPORT_BYTES + 1))));
    await expect(fetchImportUrl('https://example.com/a.txt', bomb.deps))
      .rejects.toThrow(/too large/);
  });
});
