import{describe,expect,it}from'vitest';import{can,requirePermission}from'./rbac.js';describe('RBAC',()=>{it('keeps viewer read-only and developer explicit',()=>{expect(can({id:'u',role:'viewer',enabled:true},'status.read')).toBe(true);expect(can({id:'u',role:'viewer',enabled:true},'world.write')).toBe(false);expect(can({id:'d',role:'developer',enabled:true},'code.write')).toBe(true);expect(()=>requirePermission(undefined,'status.read')).toThrow('forbidden');expect(can({id:'v',role:'viewer',enabled:true},'memory.metadata.read')).toBe(true);expect(can({id:'v',role:'viewer',enabled:true},'memory.read')).toBe(false);expect(can({id:'o',role:'operator',enabled:true},'memory.read')).toBe(true);expect(can({id:'o',role:'operator',enabled:true},'behavior.dry-run')).toBe(true);expect(can({id:'a',role:'admin',enabled:true},'memory.delete')).toBe(true);});});

describe('v1 misc permissions',()=>{
  const as=(role:'viewer'|'operator'|'admin')=>({id:'u',role,enabled:true});
  it('viewer reads updates/trace/t2i but no misc writes',()=>{
    for(const perm of ['updates.read','trace.read','t2i.read','commands.read','tools.read','skills.read','cron.read'] as const){
      expect(can(as('viewer'),perm),perm).toBe(true);
    }
    for(const perm of ['updates.write','trace.write','t2i.write','commands.write','tools.write','skills.write','sessions.write','backups.read','backups.write','sessions.read','cron.write'] as const){
      expect(can(as('viewer'),perm),perm).toBe(false);
    }
  });
  it('operator gets t2i/trace/cron writes, admin gets the rest',()=>{
    for(const perm of ['t2i.write','trace.write','cron.write'] as const){
      expect(can(as('operator'),perm),perm).toBe(true);
    }
    for(const perm of ['skills.write','backups.write','updates.write','commands.write','tools.write','sessions.write'] as const){
      expect(can(as('operator'),perm),perm).toBe(false);
      expect(can(as('admin'),perm),perm).toBe(true);
    }
  });
});
