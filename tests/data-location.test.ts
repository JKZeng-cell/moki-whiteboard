import {afterEach, describe, expect, it} from 'vitest';
import {createHash} from 'node:crypto';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename, join, parse} from 'node:path';
import {DesktopDataLocation} from '../src/desktop/data-location.js';
import {WhiteboardStore} from '../src/server/store.js';
import {ResourceCache} from '../src/server/resource-cache.js';
import {CachedWhiteboardRepository} from '../src/server/cached-whiteboard-repository.js';
import {createApp} from '../src/server/app.js';
import {mcpConnectionConfig} from '../src/web/mcp-connection.js';
import {shapes} from '../src/core/board.js';

const fixtures: Array<{root: string; stores: WhiteboardStore[]}> = [];
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'moki-data-migration-')), stores: WhiteboardStore[] = [];
  fixtures.push({root, stores});
  const old = join(root, 'old'), target = join(root, '新数据'), dataPath = join(old, 'moki-whiteboard.db');
  const store = new WhiteboardStore(dataPath);stores.push(store);
  store.db.exec('CREATE TABLE whiteboard_assets (id TEXT PRIMARY KEY,mime_type TEXT NOT NULL,file_name TEXT NOT NULL,byte_size INTEGER NOT NULL,width INTEGER,height INTEGER,content BLOB NOT NULL,created_at TEXT NOT NULL)');
  const options = {configPath: join(root, 'profile', 'data-location.json'), defaultDataPath: dataPath, installPath: join(root, 'program')};
  return {root, old, target, dataPath, store, stores, options, location: new DesktopDataLocation(options)};
}
afterEach(() => {
  for (const run of fixtures.splice(0)) {
    for (const store of run.stores) store.close();
    if (!basename(run.root).startsWith('moki-data-migration-')) throw new Error('Unsafe test cleanup');
    rmSync(run.root, {recursive: true, force: true});
  }
});

describe('whiteboard data location migration', () => {
  it('keeps WAL data, histories, thumbnails, sharing settings and media usable after restarting in the new directory', async () => {
    const f = fixture(), cache = new ResourceCache(f.store);cache.activate();
    const material = join(cache.path, '资料.txt');writeFileSync(material, 'managed file');mkdirSync(join(cache.path,'空资料夹'));
    const external = join(f.root, 'external.txt');writeFileSync(external, 'external file');
    const bytes = Buffer.alloc(2 * 1024 * 1024, 7);
    const asset = new CachedWhiteboardRepository(f.store.db, cache, 1).saveAsset(bytes, {mimeType: 'video/mp4', fileName: 'video.mp4'});
    const board = f.store.get(), pageId = String(board.snapshot.session.currentPageId);
    board.snapshot.document.store['shape:file'] = {id: 'shape:file', typeName: 'shape', type: 'resource', parentId: pageId, index:'a1', x: 0, y: 0, props: {localPath: material, name: '资料.txt', kind: 'local_file'}};
    board.snapshot.document.store['shape:external'] = {id: 'shape:external', typeName: 'shape', type: 'resource', parentId: pageId, index:'a2', x: 10, y: 10, props: {localPath: external}};
    f.store.replaceSnapshot(board.id, board.snapshot, 'test');
    f.store.saveThumbnail(board.id, f.store.get(board.id).version, pageId, Buffer.from('thumbnail bytes'), 100, 60);
    f.store.db.exec('CREATE TABLE native_abcdef_versions (snapshot_json TEXT); CREATE TABLE native_library (id TEXT PRIMARY KEY,item_json TEXT); CREATE TABLE lan_sharing_settings (id INTEGER PRIMARY KEY,enabled INTEGER,port INTEGER,preference_set INTEGER); INSERT INTO lan_sharing_settings VALUES(1,0,NULL,1)');
    f.store.db.prepare('INSERT INTO native_abcdef_versions VALUES (?)').run(JSON.stringify(board.snapshot));
    f.store.db.prepare('INSERT INTO native_library VALUES (?,?)').run('owned', JSON.stringify({target: material}));
    f.store.db.exec('CREATE TABLE whiteboard_documents (board_id TEXT PRIMARY KEY,path TEXT NOT NULL,path_key TEXT NOT NULL UNIQUE,file_version TEXT,saved_board_version INTEGER)');
    f.store.db.prepare('INSERT INTO whiteboard_documents VALUES (?,?,?,?,?)').run(board.id,material,material,'file-hash',2);
    const audits = f.store.history(board.id);
    expect(existsSync(f.dataPath + '-wal')).toBe(true);
    expect(f.location.schedule(f.target, cache.path)).toMatchObject({path: f.old, pendingPath: f.target});
    expect(shapes(f.store.get(board.id).snapshot).find(shape=>shape.id==='shape:file')?.props).toMatchObject({localPath: material});
    const restarted = new DesktopDataLocation(f.options), progress: string[] = [];
    expect(await restarted.activate(value => progress.push(value.phase))).toMatchObject({path: f.target, pendingPath: null, error: null});
    const migrated = new WhiteboardStore(restarted.dataPath);f.stores.push(migrated);
    expect(shapes(migrated.get(board.id).snapshot).find(shape=>shape.id==='shape:file')?.props).toMatchObject({localPath: join(f.target, 'resources', '资料.txt')});
    expect(shapes(migrated.get(board.id).snapshot).find(shape=>shape.id==='shape:external')?.props).toMatchObject({localPath: external});
    expect(migrated.history(board.id)).toEqual(audits);
    expect(migrated.thumbnail(board.id)?.content).toEqual(Buffer.from('thumbnail bytes'));
    expect(migrated.db.prepare('SELECT enabled FROM lan_sharing_settings').get()?.enabled).toBe(0);
    expect(String(migrated.db.prepare('SELECT snapshot_json FROM native_abcdef_versions').get()?.snapshot_json)).toContain(JSON.stringify(join(f.target, 'resources', '资料.txt')).slice(1, -1));
    expect(JSON.parse(String(migrated.db.prepare('SELECT item_json FROM native_library').get()?.item_json)).target).toBe(join(f.target, 'resources', '资料.txt'));
    expect(migrated.db.prepare('SELECT path,file_version FROM whiteboard_documents').get()).toMatchObject({path:join(f.target,'resources','资料.txt'),file_version:'file-hash'});
    const migratedCache = new ResourceCache(migrated);migratedCache.activate();
    expect(new CachedWhiteboardRepository(migrated.db, migratedCache, 1).findAsset(asset.id)!.content).toEqual(bytes);
    expect(readFileSync(material, 'utf8')).toBe('managed file');
    expect(existsSync(join(f.target,'resources','空资料夹'))).toBe(true);
    expect(shapes(f.store.get(board.id).snapshot).find(shape=>shape.id==='shape:file')?.props).toMatchObject({localPath: material});
    expect(progress).toEqual(expect.arrayContaining(['database', 'materials', 'verify']));
    expect(new DesktopDataLocation(f.options).dataPath).toBe(restarted.dataPath);
    const app = await createApp({store: migrated, resourceCache: migratedCache});
    try {
      const config = (await app.inject('/api/config')).json();
      const connection = JSON.parse(mcpConnectionConfig(config, false, 'http://localhost'));
      expect(connection.mcpServers['moki-whiteboard'].env.MOKI_WHITEBOARD_DATA).toBe(restarted.dataPath.replaceAll('\\', '/'));
      expect((await app.inject({url: asset.src, headers: {range: 'bytes=0-7'}})).rawPayload).toEqual(bytes.subarray(0, 8));
    } finally {await app.close();}
  }, 20000);

  it('cancels a pending location change without copying or switching data', () => {
    const f = fixture();f.location.schedule(f.target);
    expect(new DesktopDataLocation(f.options).get().pendingPath).toBe(f.target);
    expect(f.location.cancel()).toMatchObject({path: f.old, pendingPath: null});
    expect(new DesktopDataLocation(f.options).dataPath).toBe(f.dataPath);
    expect(readdirSync(f.target)).toHaveLength(0);
  });

  it('keeps the source selected when a destination file appears after scheduling', async () => {
    const f = fixture();f.location.schedule(f.target);writeFileSync(join(f.target, 'keep.txt'), 'keep');
    expect(await f.location.activate()).toMatchObject({path: f.old, pendingPath: f.target, error: expect.stringContaining('空文件夹')});
    expect(new DesktopDataLocation(f.options).dataPath).toBe(f.dataPath);
    expect(readFileSync(join(f.target, 'keep.txt'), 'utf8')).toBe('keep');
    expect(f.store.get().title).toBe('我的白板');
  });

  it('does not switch when a disk-backed asset is missing', async () => {
    const f = fixture(), cache = new ResourceCache(f.store);cache.activate();
    const id = createHash('sha256').update('missing').digest('hex');
    new CachedWhiteboardRepository(f.store.db, cache, 1);
    f.store.db.prepare('INSERT INTO whiteboard_assets (id,mime_type,file_name,width,height,byte_size,content,created_at) VALUES (?,?,?,?,?,?,?,?)').run(id, 'image/png', 'missing.png', 10, 10, 7, Buffer.alloc(0), new Date().toISOString());
    f.location.schedule(f.target);
    const state = await f.location.activate();
    expect(state.path).toBe(f.old);expect(state.error).toContain('原素材缺失');
    expect(new DesktopDataLocation(f.options).dataPath).toBe(f.dataPath);
    expect(existsSync(join(f.target, 'moki-whiteboard.db'))).toBe(false);
  });

  it('rejects roots, nested locations, program files, nonempty directories and directory junctions', () => {
    const f = fixture();mkdirSync(f.options.installPath);const occupied = join(f.root, 'occupied');mkdirSync(occupied);writeFileSync(join(occupied, 'keep'), 'keep');
    for (const path of [parse(f.root).root, 'relative', join(f.old, 'nested'), f.root, f.options.installPath, occupied]) expect(() => f.location.schedule(path)).toThrow();
    const real = join(f.root, 'real');mkdirSync(real);const linked = join(f.root, 'linked');symlinkSync(real, linked, process.platform === 'win32' ? 'junction' : 'dir');
    expect(() => f.location.schedule(join(linked, 'data'))).toThrow('符号链接');
  });

  it('preserves malformed configuration instead of creating a fresh database', () => {
    const f = fixture();mkdirSync(join(f.root, 'profile'));writeFileSync(f.options.configPath, '{bad json');
    expect(() => new DesktopDataLocation(f.options)).toThrow();
    expect(readFileSync(f.options.configPath, 'utf8')).toBe('{bad json');
  });

  it('does not create an empty database when the configured data disk is unavailable', () => {
    const f=fixture(),missing=join(f.root,'unavailable');mkdirSync(join(f.root,'profile'));
    writeFileSync(f.options.configPath,JSON.stringify({path:missing}));
    expect(()=>new DesktopDataLocation(f.options).dataPath).toThrow('数据库不可用');
    expect(existsSync(missing)).toBe(false);
  });

  it('keeps the original active if migration is interrupted after copying but before switching', async () => {
    const f=fixture();f.location.schedule(f.target);
    const state=await f.location.activate(value=>{if(value.phase==='verify')throw new Error('模拟迁移中断');});
    expect(state).toMatchObject({path:f.old,pendingPath:f.target,error:expect.stringContaining('模拟迁移中断')});
    expect(new DesktopDataLocation(f.options).dataPath).toBe(f.dataPath);
    expect(f.location.cancel().pendingPath).toBeNull();
    expect(f.store.get().title).toBe('我的白板');
  });

  it('reports a busy source database without switching paths or masking the original error', async () => {
    const f=fixture();f.location.schedule(f.target);f.store.db.exec('BEGIN IMMEDIATE');
    try{
      const location=new DesktopDataLocation({...f.options,lockTimeoutMs:25});
      const state=await location.activate();
      expect(state.path).toBe(f.old);expect(state.error).toContain('locked');
      expect(state.error).not.toContain('rollback');
      expect(existsSync(join(f.target,'moki-whiteboard.db'))).toBe(false);
    }finally{f.store.db.exec('ROLLBACK');}
  });

  it('disables UI migration for an explicitly supplied database path', () => {
    const f = fixture();f.location.schedule(f.target);
    const location = new DesktopDataLocation({...f.options, disabledReason: '环境变量指定的数据位置'});
    expect(location.get()).toMatchObject({canChange: false, reason: '环境变量指定的数据位置'});
    expect(() => location.schedule(f.target)).toThrow('环境变量');
    expect(location.dataPath).toBe(f.dataPath);
    expect(location.get().pendingPath).toBeNull();
    expect(new DesktopDataLocation(f.options).get().pendingPath).toBe(f.target);
  });
});
