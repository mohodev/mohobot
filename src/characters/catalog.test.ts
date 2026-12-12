import fs from'node:fs/promises';import os from'node:os';import path from'node:path';import{afterEach,describe,expect,it}from'vitest';import{CharacterCatalog}from'./catalog.js';let root='';afterEach(async()=>{if(root)await fs.rm(root,{recursive:true,force:true});});describe('CharacterCatalog revisions',()=>{it('gets full detail and prevents lost updates',async()=>{root=await fs.mkdtemp(path.join(os.tmpdir(),'characters-'));const catalog=new CharacterCatalog(root);const first=await catalog.save({id:'alice',name:'Alice',prompt:'A sufficiently long first character prompt.'});expect(first.revision).toHaveLength(64);const next=await catalog.save({id:'alice',name:'Alice',prompt:'A sufficiently long updated character prompt.',expectedRevision:first.revision});expect(next.revision).not.toBe(first.revision);await expect(catalog.save({id:'alice',name:'Alice',prompt:'A stale update that must never overwrite content.',expectedRevision:first.revision})).rejects.toThrow('revision conflict');expect((await catalog.get('alice'))?.prompt).toContain('updated');});});

describe('CharacterCatalog delete', () => {
  it('really deletes the prompt file and reports missing ids', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'characters-'));
    const catalog = new CharacterCatalog(root);
    await catalog.save({ id: 'alice', name: 'Alice', prompt: 'A sufficiently long character prompt.' });
    expect(await catalog.delete('alice')).toBe(true);
    expect(await catalog.get('alice')).toBeUndefined();
    expect(await catalog.list()).toEqual([]);
    expect(await catalog.delete('alice')).toBe(false);
  });

  it('refuses to delete the default character', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'characters-'));
    const catalog = new CharacterCatalog(root);
    await catalog.save({ id: 'default', name: 'Default', prompt: 'A sufficiently long default prompt.' });
    await expect(catalog.delete('default')).rejects.toThrow('default');
    expect(await catalog.get('default')).toBeDefined();
  });

  it('deletes every file mapping to the same id', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'characters-'));
    const catalog = new CharacterCatalog(root);
    await catalog.save({ id: 'alice', name: 'Alice', prompt: 'A sufficiently long character prompt.' });
    await fs.writeFile(
      path.join(root, 'data', 'characters', 'alice.txt'),
      '# Alice\n\nA sufficiently long duplicate prompt.\n',
      'utf8',
    );
    expect(await catalog.delete('alice')).toBe(true);
    expect(await catalog.list()).toEqual([]);
  });
});
