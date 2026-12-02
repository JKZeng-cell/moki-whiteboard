import {createHash, randomUUID} from 'node:crypto';
import {constants, createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync} from 'node:fs';
import {chmod, copyFile, lstat, mkdir, mkdtemp, readdir, rename, statfs, unlink, utimes, writeFile} from 'node:fs/promises';
import {basename, dirname, isAbsolute, join, parse, relative, resolve, sep} from 'node:path';
import {backup, DatabaseSync} from 'node:sqlite';
import {Transform} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {resourcePathUpdates} from '../server/resource-cache.js';
import type {DataLocationSettings} from '../shared/data-location-contract.js';

type LocationConfig = {path?: string; pendingPath?: string};
export type MigrationProgress = {phase: 'database' | 'materials' | 'verify'; completedBytes: number; totalBytes: number};
type Options = {configPath: string; defaultDataPath: string; installPath?: string; disabledReason?: string; lockTimeoutMs?: number};

function within(parent: string, child: string) {
  const suffix = relative(parent, child);
  return suffix === '' || (!suffix.startsWith('..' + sep) && suffix !== '..' && !isAbsolute(suffix));
}
function noLinks(path: string) {
  for (let current = resolve(path);; current = dirname(current)) {
    if (existsSync(current) && lstatSync(current).isSymbolicLink()) throw new Error('数据路径不能包含符号链接或目录联接');
    if (dirname(current) === current) return;
  }
}
async function digest(path: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}
function integrity(db: DatabaseSync) {
  if (db.prepare('PRAGMA integrity_check').all().some(row => Object.values(row)[0] !== 'ok')) throw new Error('白板数据库完整性检查失败');
}
function tableCounts(db: DatabaseSync) {
  return db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name!='app_settings'").all()
    .map(row => {const name = String(row.name); return [name, db.prepare(`SELECT count(*) AS n FROM "${name.replaceAll('"', '""')}"`).get()!.n];});
}
function cachePath(db: DatabaseSync, database: string) {
  if (db.prepare("SELECT name FROM sqlite_master WHERE name='app_settings'").get()) {
    const row = db.prepare("SELECT value_json FROM app_settings WHERE key='resource-cache'").get();
    if (row) {
      const value = JSON.parse(String(row.value_json)) as {path?: unknown};
      if (typeof value.path === 'string' && isAbsolute(value.path)) return resolve(value.path);
      if (value.path !== undefined) throw new Error('当前素材缓存路径无效，未迁移数据');
    }
  }
  return join(dirname(database), 'resources');
}

/** The small bootstrap file stays in the app profile so the next launch can locate the database. */
export class DesktopDataLocation {
  private saved: LocationConfig = {};
  error: string | null = null;
  constructor(private readonly options: Options) {
    if (options.disabledReason) return;
    if (existsSync(options.configPath)) {
      const value: unknown = JSON.parse(readFileSync(options.configPath, 'utf8'));
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('数据位置配置损坏，请恢复 data-location.json');
      for (const key of ['path', 'pendingPath'] as const) {
        const path = (value as LocationConfig)[key];
        if (path !== undefined && (typeof path !== 'string' || !isAbsolute(path))) throw new Error('数据位置配置包含无效路径');
      }
      this.saved = value as LocationConfig;
    }
  }
  get dataPath() {
    if (this.options.disabledReason) return this.options.defaultDataPath;
    const path = this.saved.path ? join(this.saved.path, basename(this.options.defaultDataPath)) : this.options.defaultDataPath;
    // An unavailable custom drive must not silently create an empty replacement database.
    if (this.saved.path && !existsSync(path)) throw new Error('当前白板数据库不可用，请连接原磁盘后重试：' + path);
    return path;
  }
  get(): DataLocationSettings {
    const dataPath = this.dataPath;
    return {path: dirname(dataPath), dataPath, defaultPath: dirname(this.options.defaultDataPath), pendingPath: this.options.disabledReason ? null : this.saved.pendingPath ?? null,
      error: this.error, canChange: !this.options.disabledReason, reason: this.options.disabledReason ?? null};
  }
  private persist(value: LocationConfig) {
    mkdirSync(dirname(this.options.configPath), {recursive: true});
    const temporary = this.options.configPath + '.' + randomUUID() + '.tmp';
    writeFileSync(temporary, JSON.stringify(value, null, 2), {flag: 'wx', mode: 0o600});
    try {renameSync(temporary, this.options.configPath);} catch (error) {unlinkSync(temporary); throw error;}
    this.saved = value;
  }
  private validate(input: string, materialPath?: string) {
    if (this.options.disabledReason) throw new Error(this.options.disabledReason);
    if (!input.trim() || !isAbsolute(input.trim())) throw new Error('请选择绝对路径的数据目录');
    const target = resolve(input.trim()), current = dirname(this.dataPath);
    if (target === current) return target;
    if (target === parse(target).root) throw new Error('不能将磁盘根目录设为数据目录');
    if (within(current, target) || within(target, current)) throw new Error('新旧数据目录不能相互包含');
    if (this.options.installPath && (within(this.options.installPath, target) || within(target, this.options.installPath))) throw new Error('数据目录必须与客户端程序目录隔离');
    if (materialPath && (within(materialPath, target) || within(target, materialPath))) throw new Error('数据目录不能与现有素材目录相互包含');
    noLinks(target);
    mkdirSync(target, {recursive: true});
    if (!lstatSync(target).isDirectory()) throw new Error('数据路径不是目录');
    if (readdirSync(target).length) throw new Error('请选择空文件夹，迁移不会覆盖已有文件');
    const probe = join(target, '.moki-write-check-' + randomUUID());
    try {writeFileSync(probe, '', {flag: 'wx'});unlinkSync(probe);} catch {throw new Error('数据目录不可写，请选择其他位置');}
    return target;
  }
  schedule(input: string, materialPath?: string) {
    const target = this.validate(input, materialPath), current = dirname(this.dataPath);
    this.persist({path: current, ...(target !== current ? {pendingPath: target} : {})});
    this.error = null;
    return this.get();
  }
  cancel() {
    if (this.options.disabledReason) throw new Error(this.options.disabledReason);
    this.persist({path: dirname(this.dataPath)});this.error = null;return this.get();
  }
  async activate(progress: (value: MigrationProgress) => void = () => {}) {
    if (!this.saved.pendingPath || this.options.disabledReason) return this.get();
    let lock: DatabaseSync | undefined, source: DatabaseSync | undefined, copied: DatabaseSync | undefined;
    let sourceLocked = false;
    try {
      const oldDatabase = this.dataPath;
      if (!existsSync(oldDatabase)) throw new Error('原白板数据库不存在，未切换目录');
      noLinks(oldDatabase);
      lock = new DatabaseSync(oldDatabase);lock.exec(`PRAGMA busy_timeout=${Math.max(0, Math.floor(this.options.lockTimeoutMs ?? 15000))}; BEGIN IMMEDIATE`);sourceLocked = true;
      source = new DatabaseSync(oldDatabase, {readOnly: true});integrity(source);
      const oldMaterials = cachePath(source, oldDatabase), target = this.validate(this.saved.pendingPath, oldMaterials);
      noLinks(oldMaterials);
      const files: Array<{source: string; name: string; size: number}> = [];
      const directories: string[] = [];
      const walk = async (directory: string) => {
        for (const item of await readdir(directory, {withFileTypes: true})) {
          const path = join(directory, item.name), metadata = await lstat(path);
          if (metadata.isSymbolicLink()) throw new Error('素材目录包含符号链接或目录联接，未迁移');
          if (metadata.isDirectory()) {directories.push(relative(oldMaterials,path));await walk(path);}
          else if (metadata.isFile()) files.push({source: path, name: relative(oldMaterials, path), size: metadata.size});
          else throw new Error('素材目录包含不支持的文件类型');
        }
      };
      if (existsSync(oldMaterials)) await walk(oldMaterials);
      const databaseBytes = Number(source.prepare('PRAGMA page_count').get()!.page_count) * Number(source.prepare('PRAGMA page_size').get()!.page_size);
      const totalBytes = databaseBytes + files.reduce((sum, file) => sum + file.size, 0), capacity = await statfs(target);
      // Promotion uses an exclusive copy to avoid overwriting a concurrently created database.
      if (capacity.bavail * capacity.bsize < totalBytes + databaseBytes + 16 * 1024 * 1024) throw new Error('目标磁盘空间不足以容纳数据和临时校验副本，原数据保持不变');
      progress({phase: 'database', completedBytes: 0, totalBytes});
      const stage = await mkdtemp(join(target, '.moki-migration-')), stagedDatabase = join(stage, basename(oldDatabase)), stagedMaterials = join(stage, 'resources');
      await backup(source, stagedDatabase);
      copied = new DatabaseSync(stagedDatabase);integrity(copied);
      if (JSON.stringify(tableCounts(source)) !== JSON.stringify(tableCounts(copied))) throw new Error('数据库记录数校验失败');
      let completedBytes = databaseBytes, lastProgress = 0;
      await mkdir(stagedMaterials,{mode:0o700});
      for(const directory of directories)await mkdir(join(stagedMaterials,directory),{recursive:true});
      for (const file of files) {
        const destination = join(stagedMaterials, file.name), original = await lstat(file.source), hash = createHash('sha256');
        await mkdir(dirname(destination), {recursive: true});
        await pipeline(createReadStream(file.source), new Transform({transform(chunk: Buffer, _encoding, next) {
          hash.update(chunk);completedBytes += chunk.length;
          if (Date.now() - lastProgress > 150) {progress({phase: 'materials', completedBytes, totalBytes});lastProgress = Date.now();}
          next(null, chunk);
        }}), createWriteStream(destination, {flags: 'wx'}));
        const after = await lstat(file.source), sha = hash.digest('hex');
        if (original.size !== after.size || original.mtimeMs !== after.mtimeMs || after.size !== file.size || await digest(destination) !== sha || await digest(file.source) !== sha) throw new Error('素材在迁移期间发生变化或校验失败：' + file.name);
        await utimes(destination,original.atime,original.mtime);
        await chmod(destination,original.mode & 0o777);
      }
      // Disk-backed images and videos must exist at the destination; embedded assets stay in SQLite.
      if (copied.prepare("SELECT name FROM sqlite_master WHERE name='whiteboard_assets'").get()) {
        for (const row of copied.prepare('SELECT id,byte_size FROM whiteboard_assets WHERE length(content)=0').iterate()) {
          const id = String(row.id);if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('素材标识无效');
          const path = join(stagedMaterials, 'images', id);
          if (!existsSync(path) || (await lstat(path)).size !== Number(row.byte_size) || await digest(path) !== id) throw new Error('原素材缺失或内容校验失败：' + id);
        }
      }
      const newMaterials = join(target, 'resources');
      copied.exec('BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY,value_json TEXT NOT NULL)');
      for (const change of resourcePathUpdates(copied, oldMaterials, newMaterials)) copied.prepare(`UPDATE "${change.table}" SET ${change.column}=? WHERE rowid=?`).run(change.value, change.rowid);
      copied.prepare('INSERT OR REPLACE INTO app_settings VALUES (?,?)').run('resource-cache', JSON.stringify({path: newMaterials}));
      copied.exec('COMMIT; PRAGMA wal_checkpoint(TRUNCATE)');integrity(copied);copied.close();copied = undefined;
      progress({phase: 'verify', completedBytes: totalBytes, totalBytes});
      const sha256 = await digest(stagedDatabase);
      // The target was empty; refuse a concurrent file appearing during the copy.
      if ((await readdir(target)).some(name => name !== basename(stage))) throw new Error('目标目录在迁移期间被其他程序修改，未切换数据位置');
      await rename(stagedMaterials, newMaterials);
      const newDatabase = join(target, basename(oldDatabase));
      await copyFile(stagedDatabase, newDatabase, constants.COPYFILE_EXCL);
      await chmod(newDatabase,0o600);
      if (await digest(newDatabase) !== sha256) throw new Error('目标数据库写入校验失败');
      await unlink(stagedDatabase);
      await writeFile(join(stage, 'receipt.json'), JSON.stringify({source: oldDatabase, target, oldMaterials, newMaterials, files: files.length, directories:directories.length, bytes: totalBytes, sha256, completedAt: new Date().toISOString()}, null, 2), {flag: 'wx'});
      this.persist({path: target});this.error = null;
    } catch (error) {
      this.error = '数据迁移失败，继续使用原位置：' + (error instanceof Error ? error.message : String(error));
    } finally {
      copied?.close();source?.close();
      if (lock) {try {if (sourceLocked) lock.exec('ROLLBACK');} finally {lock.close();}}
    }
    return this.get();
  }
}

