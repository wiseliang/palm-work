import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream, mkdirSync, mkdtempSync, renameSync, rmSync, linkSync, statfsSync, statSync, readdirSync, readFileSync } from 'node:fs';
import { readdir, rm, stat, writeFile } from 'node:fs/promises';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Busboy from 'busboy';
import { date, fail, today } from './store.mjs';
import { installTransfers, transferResource } from './material-transfers.mjs';
import { installDriveLinks } from './material-drive-links.mjs';
import { installExportJobs } from './material-export-jobs.mjs';
import { installTextSearch, textMatch, recognitionFormats } from './material-text-search.mjs';
import { installTranscripts } from './material-transcripts.mjs';

const exporter = fileURLToPath(new URL('./annual_export.py', import.meta.url));
const MiB = 1024 ** 2;
const thumbnailer = fileURLToPath(new URL('./material_thumbnail.py', import.meta.url));
const excerpt = fileURLToPath(new URL('./material_excerpt.py', import.meta.url));
const runFile = promisify(execFile);
const previewTtl = 24 * 60 * 60 * 1000;
const thumbnailLimit = 128 * 1024;
const imageTypes = new Map([['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.png', 'image/png'], ['.webp', 'image/webp'], ['.gif', 'image/gif']]);
const audioTypes = new Map([
  ['.mp3','audio/mpeg'], ['.m4a','audio/mp4'], ['.aac','audio/aac'],
  ['.wav','audio/wav'], ['.ogg','audio/ogg'], ['.opus','audio/ogg'],
  ['.flac','audio/flac'], ['.amr','audio/amr']
]);
const videoTypes = new Map([['.mp4','video/mp4'],['.m4v','video/mp4'],['.mov','video/quicktime'],['.webm','video/webm']]);
const photoExts = [...imageTypes.keys(), '.heic', '.heif'];
const photoSql = photoExts.map(ext=>"'"+ext+"'").join(',');
const audioSql = [...audioTypes.keys()].map(ext=>"'"+ext+"'").join(',');
const videoSql = [...videoTypes.keys()].map(ext=>"'"+ext+"'").join(',');
const typeFilters = {video:'f.ext IN ('+videoSql+')',photos:'f.ext IN ('+photoSql+')',audio:'f.ext IN ('+audioSql+')',
  documents:'f.ext NOT IN ('+photoSql+','+audioSql+','+videoSql+')'};
const uploadBatchBytes = 75 * MiB;
const localQuota = 256 * MiB;
const allowed = new Set([...imageTypes.keys(), ...audioTypes.keys(), ...videoTypes.keys(), '.heic', '.heif', '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.txt', '.csv']);
const cleanName = name => name.replace(/[\u0000-\u001f\x7f<>:"/\\|?*]/g, '_').trim().slice(-140);
const safeRemove = file => {
  try { rmSync(file, {recursive: true, force: true}); }
  catch (err) { console.error('资料文件清理失败', err.code); }
};

class MaterialCloudError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
    this.publicMessage = true;
  }
}

const cloudErrors = {
  'base-table-missing': [404, '飞书里还没有「工作簿资料」数据表，请回到工作簿重新同步年度资料'],
  privateFolder: [503, '当前账号的飞书目录权限或位置未通过核验，请联系管理员'],
  paused: [503, '飞书上传暂未开启，已有原件仍可读取'],
  preparing: [503, '当前账号的飞书目录尚待确认，请稍后重试'],
  forbidden: [403, '飞书附件权限不足'],
  missing: [404, '飞书附件已不存在'],
  size: [413, '此文件超过飞书试点允许的单份大小'],
  limited: [429, '飞书请求过于频繁，请稍后重试'],
  quota: [507, '飞书存储空间不足'],
  interrupted: [503, '飞书连接中断，请重试原上传作业'],
  uncertain: [503, '飞书上传结果待确认，请稍后重试原上传作业']
};

function cloudError(error) {
  if (error instanceof MaterialCloudError) return error;
  return new MaterialCloudError(...(cloudErrors[error?.code] ?? [503, '飞书附件暂时不可用，请稍后重试']));
}

function requestClosed(res) {
  const controller = new AbortController();
  res.once('close', () => controller.abort());
  return controller.signal;
}

function verifiedCopy(input, output, file, signal) {
  const hash = createHash('sha256');
  let size = 0;
  let lastChunk;
  const verify = new Transform({
    transform(chunk, _encoding, callback) {
      size += chunk.length;
      if (size > file.size) return callback(new MaterialCloudError(502, '飞书附件大小与登记不一致'));
      hash.update(chunk);
      const previous = lastChunk;
      lastChunk = chunk;
      callback(null, previous);
    },
    flush(callback) {
      if (size !== file.size || hash.digest('hex') !== file.sha256) {
        return callback(new MaterialCloudError(502, '飞书附件内容与登记不一致'));
      }
      callback(null, lastChunk);
    }
  });
  return pipeline(input, verify, output, {signal});
}

async function receive(req, temp, limits) {
  let parser;
  try {
    parser = Busboy({ headers: req.headers, defParamCharset: 'utf8', limits: {
      files: limits.maxBatchFiles, fields: 1, parts: limits.maxBatchFiles + 2, fieldSize: 16 * 1024, fileSize: 25 * MiB + 1
    }});
  } catch { fail(400, '上传格式无效'); }
  let data, size = 0, error;
  const files = [];
  const writes = [];
  const stop = message => {
    error ??= message;
    parser.destroy(new Error(message));
  };
  parser.on('field', (name, value, info) => {
    if (name !== 'metadata' || info.valueTruncated) { error ??= '资料信息格式无效'; return; }
    try { data = JSON.parse(value); } catch { error ??= '资料信息格式无效'; }
  });
  parser.on('file', (field, source, {filename}) => {
    const name = cleanName(filename ?? '');
    const ext = path.extname(name).toLowerCase();
    if (field !== 'files' || !allowed.has(ext)) {
      source.resume();
      error ??= '请选择支持的照片或文档格式';
      return;
    }
    const file = {id: randomUUID(), name, ext, size: 0};
    files.push(file);
    const hash = createHash('sha256');
    source.on('data', chunk => { size += chunk.length; file.size += chunk.length; hash.update(chunk); });
    source.once('end', () => { file.sha256 = hash.digest('hex'); });
    source.once('limit', () => { error ??= '单个文件最多 25 MB'; });
    const output = createWriteStream(path.join(temp, file.id), { flags: 'wx', mode: 0o600 });
    writes.push(pipeline(source, output).catch(err => {
      error ??= err.code === 'ENOSPC' ? '服务器存储空间不足' : '文件上传中断';
      if (!parser.destroyed) parser.destroy(err);
    }));
  });
  parser.on('filesLimit', () => { error ??= '每次最多上传 ' + limits.maxBatchFiles + ' 个文件'; });
  parser.on('fieldsLimit', () => { error ??= '资料信息格式无效'; });
  parser.on('partsLimit', () => { error ??= '上传内容过多'; });
  const abort = () => parser.destroy(new Error('上传连接已断开'));
  let received = 0;
  const bound = chunk => {
    received += chunk.length;
    if (received > 76 * MiB && !parser.destroyed) stop('每批文件合计最多 75 MB');
  };
  req.once('aborted', abort);
  try {
    await new Promise((resolve, reject) => {
      parser.once('close', resolve);
      parser.once('error', reject);
      req.pipe(parser);
      req.on('data', bound);
    });
  } catch {
    error ??= '上传中断，请重试';
  } finally {
    req.off('aborted', abort);
    req.off('data', bound);
    req.unpipe(parser);
    if (!req.destroyed) req.resume();
    await Promise.all(writes);
  }
  if (error) fail(400, error);
  if (size > 75 * MiB) fail(413, '每批文件合计最多 75 MB');
  if (!data || typeof data !== 'object' || Array.isArray(data)) fail(400, '请填写资料信息');
  if (files.some(file => !file.size || file.size > 25 * MiB)) fail(400, '单个文件需大于 0 且不超过 25 MB');
  return {data, files, size};
}

function field(value, label, max, required = false) {
  if (typeof value !== 'string' || value.trim().length > max || (required && !value.trim()) || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value)) {
    fail(400, label + '格式有误或超过 ' + max + ' 个字符');
  }
  return value.trim();
}

export function installMaterials(app, db, store, dataDir, cloud, publicUrl) {
  const root = path.resolve(dataDir, 'material-files');
  const scratch = path.resolve(dataDir, 'material-tmp');
  mkdirSync(root, {recursive: true, mode: 0o700});
  mkdirSync(scratch, {recursive: true, mode: 0o700});
  for (const entry of readdirSync(scratch, {withFileTypes: true})) {
    if (!entry.isDirectory() || !/^(upload|export|preview|text-search)-[a-zA-Z0-9]{6}$/.test(entry.name)) continue;
    const dir = path.join(scratch, entry.name);
    if (statSync(dir).mtimeMs < Date.now() - previewTtl) safeRemove(dir);
  }
  const previewRoot = path.join(dataDir, 'material-thumbnails');
  mkdirSync(previewRoot, {recursive: true, mode: 0o700});
  const thumbnailTasks = new Map();
  const thumbnailQueue=[];
  let activeThumbnails=0;

  function nextThumbnail(){
    if(activeThumbnails>=2||!thumbnailQueue.length)return;
    activeThumbnails++;
    thumbnailQueue.shift()().finally(()=>{activeThumbnails--;nextThumbnail();});
  }

  async function cacheThumbnail(id, bytes) {
    const dirEntries = await readdir(previewRoot, {withFileTypes: true});
    const entries = (await Promise.all(
      dirEntries
        .filter(entry => entry.isFile() && /^[0-9a-f-]{36}\.jpg$/.test(entry.name))
        .map(async entry => {
          const filename = path.join(previewRoot, entry.name);
          try {
            const {size, mtimeMs} = await stat(filename);
            return {filename, size, mtimeMs};
          } catch { return null; }
        })
    )).filter(Boolean).sort((left, right) => left.mtimeMs - right.mtimeMs);
    let used = entries.reduce((sum, file) => sum + file.size, 0);
    for (const file of entries) {
      if (used + bytes.length <= 24 * MiB && file.mtimeMs >= Date.now() - previewTtl) break;
      await rm(file.filename, {force: true});
      used -= file.size;
    }
    await writeFile(path.join(previewRoot, id + '.jpg'), bytes, {mode: 0o600});
  }

  async function materialSource(file, dir, signal) {
    if (file.storage !== 'feishu') return path.join(root,file.id);
    const target = path.join(dir,file.id);
    const input = await openCloud(file,signal);
    await verifiedCopy(input,createWriteStream(target,{flags:'wx',mode:0o600}),file,signal);
    return target;
  }
  async function thumbnail(file) {
    const cached = path.join(previewRoot, file.id + '.jpg');
    if ((statSync(cached, {throwIfNoEntry: false})?.mtimeMs ?? 0) > Date.now() - previewTtl) return readFileSync(cached);
    if (thumbnailTasks.has(file.id)) return thumbnailTasks.get(file.id);
    if(thumbnailTasks.size>=32)fail(429,'缩略图正在生成，请稍后重试');
    const build = new Promise((resolve,reject)=>{
      thumbnailQueue.push(async()=>{try{resolve(await renderThumbnail());}catch(error){reject(error);}});
    });
    async function renderThumbnail(){
      const dir = mkdtempSync(path.join(scratch, 'preview-'));
      try {
        const signal = AbortSignal.timeout(25_000);
        const source = await materialSource(file,dir,signal);
        const isPdf = file.ext === '.pdf';
        const command = isPdf ? '/usr/bin/pdftoppm' : '/usr/bin/python3';
        const args = isPdf ? ['-f','1','-l','1','-scale-to','480','-jpeg','-singlefile',source] : [thumbnailer,source];
        const bytes = await runFile(command,args,{encoding:'buffer',maxBuffer:thumbnailLimit,signal})
          .then(({stdout})=>stdout,()=>fail(422,'无法生成此附件的缩略图'));
        if (!bytes.length) fail(422,'此附件没有可预览的封面');
        if (db.prepare('SELECT 1 FROM material_files WHERE id=?').get(file.id)) await cacheThumbnail(file.id, bytes);
        return bytes;
      } finally {
        safeRemove(dir);
        thumbnailTasks.delete(file.id);
      }
    }
    thumbnailTasks.set(file.id,build);
    nextThumbnail();
    return build;
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS material_records (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, task_id TEXT, occurred TEXT NOT NULL,
      title TEXT NOT NULL, project TEXT NOT NULL, outcome TEXT NOT NULL, representative TEXT,
      updated_at TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1,
      FOREIGN KEY(user_id) REFERENCES users(id), FOREIGN KEY(task_id) REFERENCES tasks(id)
    );
    CREATE INDEX IF NOT EXISTS material_owner_date ON material_records(user_id, occurred DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS material_task ON material_records(user_id, task_id) WHERE task_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS material_files (
      id TEXT PRIMARY KEY, record_id TEXT NOT NULL CHECK(length(record_id)=36),
      name TEXT NOT NULL, ext TEXT NOT NULL, size INTEGER NOT NULL,
      FOREIGN KEY(record_id) REFERENCES material_records(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS material_file_record ON material_files(record_id);
    CREATE TABLE IF NOT EXISTS material_account_folders (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      alias TEXT NOT NULL UNIQUE,
      remote_folder TEXT UNIQUE,
      state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','creating'))
    );
    CREATE TABLE IF NOT EXISTS material_account_bases (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      remote_base TEXT UNIQUE,
      state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','creating'))
    );
    CREATE TABLE IF NOT EXISTS material_base_readers (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      open_id TEXT NOT NULL UNIQUE
    );
    CREATE TABLE IF NOT EXISTS material_base_syncs (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      year TEXT NOT NULL, state TEXT NOT NULL, report TEXT, at TEXT NOT NULL,
      PRIMARY KEY(user_id,year)
    );
    CREATE TABLE IF NOT EXISTS material_upload_jobs (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      job_id TEXT NOT NULL, fingerprint TEXT NOT NULL, folder TEXT NOT NULL,
      files TEXT NOT NULL, result_id TEXT, size INTEGER NOT NULL,
      PRIMARY KEY(user_id, job_id)
    );
    CREATE INDEX IF NOT EXISTS material_jobs_record ON material_upload_jobs(user_id,result_id);

  `);
  if (!db.prepare('PRAGMA table_info(material_records)').all().some(column=>column.name==='inbox')) {
    db.exec('ALTER TABLE material_records ADD COLUMN inbox INTEGER NOT NULL DEFAULT 0');
  }
  db.exec('CREATE INDEX IF NOT EXISTS material_inbox_owner ON material_records(user_id,updated_at DESC) WHERE inbox=1');
  const columns = new Set(db.prepare('PRAGMA table_info(material_files)').all().map(column => column.name));
  for (const [name, definition] of [
    ['storage', "TEXT NOT NULL DEFAULT 'local'"],
    ['remote_ref', 'TEXT'],
    ['sha256', 'TEXT'],
    ['folder_path', "TEXT NOT NULL DEFAULT ''"]
  ]) {
    if (!columns.has(name)) db.exec('ALTER TABLE material_files ADD COLUMN ' + name + ' ' + definition);
  }
  const filesFor = db.prepare('SELECT * FROM material_files WHERE record_id=? ORDER BY rowid');
  const jobFor = db.prepare('SELECT * FROM material_upload_jobs WHERE user_id=? AND job_id=?');
  const jobsInFlight = new Set();
  const publicFile = ({id, name, ext, size, storage, folder_path}) => ({
    id, name, ext, size, storage, ...(folder_path ? {folder:folder_path} : {}), preview:imageTypes.has(ext), audio:audioTypes.has(ext), video:videoTypes.has(ext),
    category:photoExts.includes(ext)?'photos':videoTypes.has(ext)?'video':audioTypes.has(ext)?'audio':'documents'
  });
  const organizationTag=record=>createHash('sha256').update(JSON.stringify([
    record.id,record.title,record.project,record.occurred,record.outcome,record.task_id,record.representative,...(record.inbox?[true]:[])
  ])).digest('hex');
  const withFiles = ({user_id, ...record}) => {
    const files=filesFor.all(record.id).map(publicFile);
    const links=linkedStats.get(record.id,record.id);
    const pending=backupQueue.get(record.id,user_id);
    return {...record,organizationTag:organizationTag(record),files,links,backup:{
      feishu:files.filter(file=>file.storage==='feishu').length,
      local:files.filter(file=>file.storage==='local').length,
      pending:pending.remaining,paused:pending.paused
    }};
  };
  const own = (id, user) => {
    const record = db.prepare('SELECT * FROM material_records WHERE id=? AND user_id=?').get(id, user);
    if (!record) fail(404, '找不到这条资料');
    return record;
  };
  const driveLinks=installDriveLinks(app,db,cloud?.readPersonalDrive,own);
  const linkedStats=db.prepare(`SELECT
    (SELECT count(*) FROM material_drive_links WHERE record_id=?) AS sources,
    (SELECT count(DISTINCT f.file_key) FROM material_drive_files f JOIN material_drive_links l ON l.id=f.link_id
      WHERE l.record_id=? AND f.available=1) AS files`);
  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try { const value = fn(); db.exec('COMMIT'); return value; }
    catch (err) { db.exec('ROLLBACK'); throw err; }
  }
  const textSearch=installTextSearch(db,path.join(dataDir,'material-text-tmp'),materialSource);
  const closeTranscripts=installTranscripts(app,db,dataDir,materialSource,audioTypes);
  function selection(query, user, range) {
    const year = query.year ?? today().slice(0, 4);
    if (typeof year !== 'string' || !/^[1-9]\d{3}$/.test(year)) fail(400, '请选择有效年份');
    const month = query.month ?? '';
    if (typeof month !== 'string' || (month && !/^(0[1-9]|1[0-2])$/.test(month))) fail(400, '请选择有效月份');
    const project = field(query.project ?? '', '项目', 80);
    const keyword = field(query.q ?? '', '关键词', 100);
    const params = [user, range?.from??year+'-01-01', range?.to??year+'-12-31'];
    let where = 'user_id=? AND inbox=0 AND occurred BETWEEN ? AND ?';
    if (month) { where += ' AND substr(occurred,6,2)=?'; params.push(month); }
    if (project) { where += ' AND project=?'; params.push(project); }
    if (query.pending === '1') where += " AND project=''";
    const type = query.type ?? '';
    if (type) {
      if (typeof type !== 'string' || !Object.hasOwn(typeFilters,type)) fail(400,'附件类型无效');
      where += ' AND (EXISTS (SELECT 1 FROM material_files f WHERE f.record_id=material_records.id AND '+typeFilters[type]+') OR EXISTS (SELECT 1 FROM material_drive_files x JOIN material_drive_links l ON l.id=x.link_id WHERE l.record_id=material_records.id AND x.available=1 AND x.category=?))';
      params.push(type);
    }
    if (keyword) {
      where += " AND (instr(lower(title || char(10) || project || char(10) || outcome),lower(?))>0 OR EXISTS (SELECT 1 FROM material_files f WHERE f.record_id=material_records.id AND instr(lower(CASE WHEN f.folder_path='' THEN f.name ELSE f.folder_path || '/' || f.name END),lower(?))>0) OR EXISTS (SELECT 1 FROM material_drive_links l LEFT JOIN material_drive_files x ON x.link_id=l.id AND x.available=1 WHERE l.record_id=material_records.id AND (instr(lower(l.label),lower(?))>0 OR instr(lower(x.name),lower(?))>0)) OR " + textMatch + ')';
      params.push(keyword,keyword,keyword,keyword,keyword);
    }
    return {year, where, params, keyword};
  }
  app.get('/api/materials', (req, res) => {
    const {year, where, params, keyword} = selection(req.query, req.user.id);
    const page = Number(req.query.page ?? 1);
    if (!Number.isInteger(page) || page < 1 || page > 50) fail(400, '页码无效');
    const total = db.prepare('SELECT count(*) AS n FROM material_records WHERE ' + where).get(...params).n;
    const records = db.prepare('SELECT * FROM material_records WHERE ' + where + ' ORDER BY occurred DESC, updated_at DESC, id LIMIT 50 OFFSET ?').all(...params, (page - 1) * 50).map(withFiles);
    const projects = db.prepare("SELECT DISTINCT project FROM material_records WHERE user_id=? AND inbox=0 AND occurred BETWEEN ? AND ? AND project<>'' ORDER BY project").all(req.user.id, year + '-01-01', year + '-12-31').map(row => row.project);
    const years = db.prepare('SELECT DISTINCT substr(occurred,1,4) AS year FROM material_records WHERE user_id=? AND inbox=0 ORDER BY year DESC').all(req.user.id).map(row => row.year);
    if (keyword) for (const record of records) record.textMatches=textSearch.matches(record.id,keyword);
    res.json({records, total, projects, years});
  });
  function cloudEnabled(user) {
    return Boolean(cloud?.uploadsEnabled || cloud?.folderFor?.(user));
  }

  const accountFolder = db.prepare('SELECT * FROM material_account_folders WHERE user_id=?');
  const provisioning = new Map();
  function resolveFolder(user) {
    if (provisioning.has(user)) return provisioning.get(user);
    const pending = provision().finally(() => provisioning.delete(user));
    provisioning.set(user, pending);
    return pending;

    async function provision() {
      let entry = accountFolder.get(user);
      if (!entry) {
        db.prepare('INSERT OR IGNORE INTO settings(key,value) VALUES(?,?)').run('material_cloud_namespace', randomUUID());
        const namespace = store.setting('material_cloud_namespace');
        const alias = '掌心工作簿-' + createHash('sha256').update(JSON.stringify([namespace,user])).digest('hex').slice(0,32);
        db.prepare('INSERT OR IGNORE INTO material_account_folders(user_id,alias) VALUES(?,?)').run(user,alias);
        entry = accountFolder.get(user);
      }
      const {alias} = entry;
      try {
        let ref = entry.remote_folder;
        if (!ref) ref = await cloud.findAccountFolder(alias);
        if (!ref) {
          const claimed = db.prepare("UPDATE material_account_folders SET state='creating' WHERE user_id=? AND remote_folder IS NULL AND state='pending'").run(user);
          if (!claimed.changes) throw cloudError({code: 'preparing'});
          try {
            ref = await cloud.createAccountFolder(alias);
          } catch (err) {
            if (err?.rejected) db.prepare("UPDATE material_account_folders SET state='pending' WHERE user_id=? AND remote_folder IS NULL").run(user);
            throw err;
          }
        }
        if (!ref) throw cloudError({code: 'preparing'});
        await cloud.checkAccountFolder(alias,ref);
        db.prepare('UPDATE material_account_folders SET remote_folder=? WHERE user_id=? AND remote_folder IS NULL').run(ref,user);
        if (accountFolder.get(user).remote_folder !== ref) throw cloudError({code: 'preparing'});
        return ref;
      } catch (err) {
        throw cloudError({code: err?.code==='forbidden' || err?.code==='missing' ? 'privateFolder' : err?.code ?? 'preparing'});
      }
    }
  }

  const retainedCloudUsage = db.prepare(`SELECT
    coalesce((SELECT sum(size) FROM material_upload_jobs WHERE user_id=? AND result_id IS NOT NULL),0) +
    coalesce((SELECT sum(f.size) FROM material_files f JOIN material_records r ON r.id=f.record_id
      WHERE r.user_id=? AND f.storage='feishu' AND NOT EXISTS (
        SELECT 1 FROM material_upload_jobs j JOIN json_each(j.files) part
        WHERE j.user_id=r.user_id AND j.result_id=r.id AND json_extract(part.value,'$.id')=f.id
      )),0) AS bytes`);
  const cloudUsed = user => retainedCloudUsage.get(user,user).bytes;
  function limitsFor(user){
    const remote=cloudEnabled(user);
    return {
      storage: remote?'feishu':'local', maxFileBytes: remote ? cloud.uploadLimit ?? 25 * MiB : 25 * MiB,
      maxBatchFiles: remote ? 30 : 10, maxBatchBytes: uploadBatchBytes,
      maxRecordFiles: remote ? 200 : 30, canResume: remote && Boolean(cloud?.uploadsEnabled)
    };
  }
  app.get('/api/materials/upload-limits', (req, res) => {
    const limits = limitsFor(req.user.id);
    const snapshot = cloud?.capacity;
    const hasCapacity = Number.isSafeInteger(snapshot?.total) && snapshot.total > 0 &&
      Number.isSafeInteger(snapshot.used) && snapshot.used >= 0 && !isNaN(Date.parse(snapshot.asOf));
    const cloudSpace = limits.storage === 'feishu' ? {
      accountUsedBytes: cloudUsed(req.user.id), canSyncBase: Boolean(publicUrl&&cloud.syncBase),
      organizationUsagePercent: hasCapacity ? snapshot.used / snapshot.total * 100 : null,
      organizationCapacityAsOf: hasCapacity ? new Date(snapshot.asOf).toISOString() : null
    } : {};
    res.json({...limits, ...cloudSpace});
  });

  function reviewRows(query,user,limit=2500,offset=0,range) {
    const {where,params}=selection(query,user,range);
    const rows=db.prepare(`SELECT id,project,occurred,title,outcome,task_id AS taskId FROM material_records
      WHERE ${where} ORDER BY project='',project,occurred,id LIMIT ? OFFSET ?`).all(...params,limit,offset);
    const excerpts=db.prepare(`SELECT id,name,ext,section,origin,start,excerpt FROM (
      SELECT f.id,f.name,f.ext,t.section,t.origin,t.start_ms AS start,substr(t.body,1,180) AS excerpt,
      row_number() OVER (PARTITION BY f.id ORDER BY t.section) AS position
      FROM material_files f JOIN material_text_sections t ON t.file_id=f.id WHERE f.record_id=?
    ) WHERE position=1 ORDER BY origin='speech' DESC,name LIMIT 3`);
    for (const row of rows) row.evidence=excerpts.all(row.id);
    return rows;
  }
  app.get('/api/materials/review',(req,res)=>res.json({rows:reviewRows(req.query,req.user.id)}));
  const reviewLink=id=>publicUrl?new URL('?material='+encodeURIComponent(id),publicUrl).href:null;
  const reviewPageSize=50;
  function reviewPage(raw,maximum) {
    const page=Number(raw??1);
    if (!Number.isSafeInteger(page)||page<1||page>maximum) fail(400,'回顾页码无效');
    return page;
  }
  function reviewRange(query) {
    if (query.year!==undefined) {
      if (query.from!==undefined||query.to!==undefined) fail(400,'请使用年份或起止日期');
      return undefined;
    }
    if (query.month!==undefined&&query.month!=='') fail(400,'按月份查询还需指定年份');
    const from=date(query.from??'1000-01-01');
    const to=date(query.to??'9999-12-31');
    if (from<'1000-01-01'||to<from) fail(400,'请填写有效的回顾日期范围');
    return {from,to};
  }
  app.get('/api/v1/review',(req,res)=>{
    const range=reviewRange(req.query);
    const page=reviewPage(req.query.page,50);
    const result=reviewRows(req.query,req.user.id,reviewPageSize+1,(page-1)*reviewPageSize,range);
    const rows=result.slice(0,reviewPageSize).map(({id,taskId,evidence,...row})=>({
      id,...row,link:reviewLink(id),evidence:evidence.map(({id:attachmentId,...excerpt})=>excerpt)
    }));
    res.json({rows,next:result.length>reviewPageSize?page+1:null});
  });
  const reviewEvidence=db.prepare(`SELECT name,ext,section,origin,start,
    substr(body,CASE WHEN at>0 THEN max(1,at-100) ELSE 1 END,600) AS excerpt FROM (
    SELECT f.rowid AS fileOrder,f.name,f.ext,t.section,t.origin,t.start_ms AS start,t.body,
      instr(lower(t.body),lower(?)) AS at
    FROM material_files f JOIN material_text_sections t ON t.file_id=f.id WHERE f.record_id=?
  ) WHERE ?='' OR at>0 ORDER BY fileOrder,section LIMIT ? OFFSET ?`);
  app.get('/api/v1/review/:id',(req,res)=>{
    const {id,title,project,occurred,outcome,inbox}=own(req.params.id,req.user.id);
    if (inbox) fail(404,'找不到这条资料');
    const page=reviewPage(req.query.page,1000);
    const keyword=field(req.query.q??'','关键词',100);
    const evidence=reviewEvidence.all(keyword,id,keyword,reviewPageSize+1,(page-1)*reviewPageSize);
    res.json({id,title,project,occurred,outcome,link:reviewLink(id),evidence:evidence.slice(0,reviewPageSize),
      next:evidence.length>reviewPageSize?page+1:null});
  });

  app.get('/api/materials/overview', (req, res) => {
    const {year,where,params}=selection(req.query,req.user.id);
    const totals=db.prepare(`SELECT count(*) AS records,
      coalesce(sum(CASE WHEN project='' THEN 1 ELSE 0 END),0) AS pending,
      count(DISTINCT nullif(project,'')) AS projects FROM material_records WHERE ${where}`).get(...params);
    const months=db.prepare(`SELECT substr(occurred,6,2) AS month,count(*) AS count FROM material_records
      WHERE ${where} GROUP BY month ORDER BY month`).all(...params);
    const projects=db.prepare(`SELECT project,count(*) AS count FROM material_records
      WHERE ${where} GROUP BY project ORDER BY count DESC,project LIMIT 12`).all(...params);
    const extensions=db.prepare(`SELECT ext,storage,count(*) AS count FROM material_files
      WHERE record_id IN (SELECT id FROM material_records WHERE ${where}) GROUP BY ext,storage`).all(...params);
    const photos=db.prepare(`SELECT f.*,r.title AS title FROM material_files f
      JOIN (SELECT id,title,occurred,updated_at FROM material_records WHERE ${where}) r ON f.record_id=r.id
      WHERE f.ext IN (?,?,?,?,?) ORDER BY r.occurred DESC,r.updated_at DESC,f.rowid DESC LIMIT 12`).all(...params,...imageTypes.keys());
    const files={photos:0,video:0,audio:0,documents:0,total:0,feishu:0};
    for(const {ext,storage,count} of extensions){
      files[photoExts.includes(ext)?'photos':videoTypes.has(ext)?'video':audioTypes.has(ext)?'audio':'documents']+=count;
      files.total+=count;
      if(storage==='feishu')files.feishu+=count;
    }
    const linked=db.prepare(`SELECT category,count(*) AS count FROM
      (SELECT DISTINCT l.record_id,x.file_key,x.category FROM material_drive_files x JOIN material_drive_links l ON l.id=x.link_id
       WHERE x.available=1 AND l.record_id IN (SELECT id FROM material_records WHERE ${where})) GROUP BY category`).all(...params);
    const linkedFiles=linked.reduce((sum,row)=>sum+row.count,0);
    for (const {category,count} of linked) files[category]+=count;
    res.json({year,totals,months,projects,files,linkedFiles,photos:photos.map(file=>({...publicFile(file),title:file.title}))});
  });

  const syncingBases = new Set();
  const authorize = cloud?.authorizeReader;
  const authorizations = new Map();
  const authorizing = new Set();
  const getBase = db.prepare('SELECT remote_base FROM material_account_bases WHERE user_id=?');
  const getReader = db.prepare('SELECT open_id FROM material_base_readers WHERE user_id=?');
  const getBaseSync = db.prepare('SELECT state,report,at FROM material_base_syncs WHERE user_id=? AND year=?');
  const setBaseSync = db.prepare(`INSERT INTO material_base_syncs(user_id,year,state,report,at) VALUES(?,?,?,?,?)
    ON CONFLICT(user_id,year) DO UPDATE SET state=excluded.state,report=excluded.report,at=excluded.at`);
  const canAuthorize = Boolean(authorize && publicUrl && cloud?.uploadsEnabled);
  const baseState = (user,year) => {
    const entry = getBaseSync.get(user,year);
    return {enabled:Boolean(cloud?.uploadsEnabled&&cloud.syncBase&&publicUrl),canAuthorize,
      bound:Boolean(getReader.get(user)),baseAvailable:Boolean(getBase.get(user)?.remote_base),
      sync:entry ? {state:entry.state,report:entry.report&&JSON.parse(entry.report),at:entry.at} : null};
  };
  app.get('/api/materials/record/:id', (req,res) => res.json({record:withFiles(own(req.params.id,req.user.id))}));
  app.get('/api/materials/base/status', (req,res) => {
    const {year} = selection({year:req.query.year},req.user.id);
    res.json(baseState(req.user.id,year));
  });
  const activeAuthorization = user => {
    const entry = authorizations.get(user);
    if (entry && entry.expiresAt<=Date.now()) {
      authorizations.delete(user);
      return null;
    }
    return entry;
  };
  const publicAuthorization = ({url,userCode,expiresAt})=>({url,userCode,expiresAt});
  app.post('/api/materials/base/authorize', async (req,res) => {
    if (!canAuthorize) fail(409,'飞书应用尚未配置个人只读授权');
    const user = req.user.id;
    if (getReader.get(user)) fail(409,'请先撤销现有飞书账号授权');
    if (authorizing.has(user)) fail(429,'正在准备授权，请稍后');
    const pending = activeAuthorization(user);
    if (pending) return res.json(publicAuthorization(pending));
    for (const key of authorizations.keys()) activeAuthorization(key);
    if (authorizations.size>=300) fail(429,'当前授权请求较多，请稍后再试');
    authorizing.add(user);
    try {
      const result = await authorize.beginReaderAuthorization();
      const interval = Math.max(5,Number(result.interval)||5)*1000;
      const expiresAt = Date.now()+Math.min(900,Math.max(30,Number(result.expiresIn)||240))*1000;
      const entry = {...result,interval,expiresAt,nextPoll:Date.now()+interval};
      authorizations.set(user,entry);
      res.json(publicAuthorization(entry));
    } catch (error) { throw cloudError(error); }
    finally { authorizing.delete(user); }
  });
  app.post('/api/materials/base/authorize/check', async (req,res) => {
    if (!canAuthorize) fail(404,'飞书授权尚未开放');
    const user = req.user.id;
    const entry = activeAuthorization(user);
    if (!entry) return res.json({state:getReader.get(user)?'bound':'expired'});
    const respondPending = () => res.json({state:'pending',retryAfter:Math.max(1000,entry.nextPoll-Date.now())});
    if (entry.nextPoll>Date.now() || syncingBases.has(user)) return respondPending();
    syncingBases.add(user);
    entry.nextPoll = Date.now()+entry.interval;
    try {
      const identity = await authorize.pollReaderAuthorization(entry.deviceCode);
      if (identity.state==='slow_down') {
        entry.interval += 5000;
        entry.nextPoll = Date.now()+entry.interval;
      }
      if (['authorization_pending','slow_down'].includes(identity.state)) return respondPending();
      authorizations.delete(user);
      if (identity.state!=='authorized') return res.json({state:'declined'});
      if (db.prepare('SELECT 1 FROM material_base_readers WHERE open_id=?').get(identity.openId)) fail(409,'此飞书账号已绑定到工作簿');
      const driveBound=db.prepare('SELECT user_id,open_id FROM material_drive_identities WHERE user_id=? OR open_id=?').all(user,identity.openId);
      if (driveBound.some(item=>item.user_id!==user||item.open_id!==identity.openId)) fail(409,'请使用这个工作簿绑定的飞书身份');
      db.prepare('INSERT INTO material_base_readers(user_id,open_id) VALUES(?,?)').run(user,identity.openId);
      const ref = getBase.get(user)?.remote_base;
      let state = 'bound';
      if (ref) {
        try { await authorize.grantBase(await resolveFolder(user),ref,identity.openId); }
        catch { state = 'reader-pending'; }
      }
      res.json({state});
    } catch (error) { throw error.status ? error : cloudError(error); }
    finally { syncingBases.delete(user); }
  });
  app.get('/api/materials/base/open', async (req,res) => {
    if (!authorize) fail(404,'飞书看板授权尚未开放');
    const user = req.user.id;
    const reader = getReader.get(user)?.open_id;
    const ref = getBase.get(user)?.remote_base;
    if (!reader || !ref) fail(404,'请先同步并绑定飞书账号');
    try {
      if (!(await cloud.checkBase(await resolveFolder(user),ref,{reader})).reader) fail(403,'请先同步一次以完成飞书的只读授权');
      res.redirect(303,await authorize.baseLink(ref));
    } catch (error) { throw error.status ? error : cloudError(error); }
  });
  app.post('/api/materials/base/revoke', async (req,res) => {
    if (!authorize) fail(404,'飞书看板授权尚未开放');
    const user = req.user.id;
    if (syncingBases.has(user)) fail(429,'请等本次同步结束再撤销');
    syncingBases.add(user);
    try {
      const reader = getReader.get(user)?.open_id;
      const ref = getBase.get(user)?.remote_base;
      if (reader && ref) await authorize.revokeBase(await resolveFolder(user),ref,reader);
      db.prepare('DELETE FROM material_base_readers WHERE user_id=?').run(user);
      authorizations.delete(user);
      res.json({ok:true});
    } catch (error) { throw cloudError(error); }
    finally { syncingBases.delete(user); }
  });
  app.post('/api/materials/sync-base', async (req,res) => {
    if(!cloud?.uploadsEnabled||!cloud.syncBase||!publicUrl)fail(409,'尚未开启飞书看板同步');
    const user=req.user.id;
    const {year,where,params}=selection({year:req.body.year},user);
    if(syncingBases.has(user))fail(429,'该账号的看板正在同步');
    syncingBases.add(user);
    try {
      const records=db.prepare(`SELECT id,title,project,occurred,
        (SELECT count(*) FROM material_files f WHERE f.record_id=material_records.id) AS count
        FROM material_records WHERE ${where} ORDER BY occurred,id`).all(...params);
      const folder=await resolveFolder(user);
      db.prepare('INSERT OR IGNORE INTO material_account_bases(user_id) VALUES(?)').run(user);
      const saved=getBase.get(user).remote_base;
      let ref=saved??await cloud.findBase(folder);
      if(!ref){
        const claim=db.prepare("UPDATE material_account_bases SET state='creating' WHERE user_id=? AND state='pending'").run(user);
        if(!claim.changes)throw cloudError({code:'preparing'});
        try{ref=await cloud.createBase(folder);}
        catch(error){
          if(error?.rejected)db.prepare("UPDATE material_account_bases SET state='pending' WHERE user_id=? AND remote_base IS NULL").run(user);
          throw error;
        }
      }
      const reader = getReader.get(user)?.open_id ?? null;
      await cloud.checkBase(folder,ref,{initial:!saved,reader});
      db.prepare('UPDATE material_account_bases SET remote_base=? WHERE user_id=? AND remote_base IS NULL').run(ref,user);
      if(getBase.get(user).remote_base!==ref)throw cloudError({code:'uncertain'});
      const entries=records.map(record=>{
        const url=new URL(publicUrl);
        url.searchParams.set('material',record.id);
        return {...record,link:url.href};
      });
      const result = await cloud.syncBase(ref,entries,year);
      if (reader && authorize) {
        try { await authorize.grantBase(folder,ref,reader); }
        catch { result.readerPending = true; }
      }
      setBaseSync.run(user,year,'saved',JSON.stringify(result),new Date().toISOString());
      res.json(result);
    } catch(err) {
      const error = cloudError(err);
      setBaseSync.run(user,year,'failed',JSON.stringify({message:error.message}),new Date().toISOString());
      throw error;
    } finally {
      syncingBases.delete(user);
    }
  });

  app.get('/api/materials/task/:taskId', (req, res) => {
    const task = store.get(req.params.taskId, req.user.id);
    const record = db.prepare('SELECT * FROM material_records WHERE user_id=? AND task_id=?').get(req.user.id, task.id);
    res.json({record: record ? withFiles(record) : null});
  });
  let uploads = 0;
  async function save(req, transfer) {
    const respond = (record, status, duplicates = []) => ({status,record,duplicates});
    const user = req.user.id;
    if (req.params.id) own(req.params.id, user);
    if (uploads >= 3) fail(429, '上传繁忙，请稍后重试');
    let temp;
    uploads++;
    const moved = [];
    try {
      const disk = statfsSync(root);
      if (disk.bavail * disk.bsize < 768 * MiB) fail(507, '服务器存储空间不足');
      temp = mkdtempSync(path.join(scratch, 'upload-'));
      const limits=limitsFor(user);
      if (transfer && !limits.canResume) throw cloudError({code:'paused'});
      const {data, files} = transfer ?? await receive(req, temp, limits);
      const queueState=()=>transfer?.queueId&&req.params.id?queueOrganization.get(transfer.queueId):null;
      const appendOnly=()=>Boolean(req.params.id&&(transfer?.appendOnly||queueState()?.organization_changed));
      const title = field(data.title, '标题', 160, true);
      const inbox=data.inbox===true;
      const project = field(data.project ?? '', '项目', 80);
      const outcome = field(data.outcome ?? '', '成果说明', 4000);
      const driveLink = data.drive_url == null || data.drive_url === ''
        ? null : driveLinks.prepareLink(data.drive_url);
      const addDriveLink=driveLink&&!transfer?.appendOnly;
      const occurred = date(data.occurred);
      if (occurred < '1000-01-01') fail(400, '请选择有效工作日期');
      const taskId = data.task_id ? field(data.task_id, '关联事项', 50, true) : null;
      if (inbox&&!req.params.id&&(taskId||project)) fail(400,'请在收件箱整理时填写项目或关联事项');
      if (taskId&&!appendOnly()) store.get(taskId,user);
      const requestedJob = transfer?.id ?? req.get('Idempotency-Key');
      const remoteUpload = Boolean(files.length && limits.storage === 'feishu');
      const directFolder = remoteUpload ? cloud?.folderFor?.(user) : null;
      if (files.some(file => file.size > limits.maxFileBytes)) throw cloudError({code: 'size'});
      if ((remoteUpload || requestedJob) && !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(requestedJob ?? '')) {
        fail(400, '请使用有效的上传作业号');
      }
      const jobId = requestedJob?.toLowerCase();
      const jobKey = jobId ? user + ':' + jobId : null;
      if (jobKey && jobsInFlight.has(jobKey)) fail(429, '这批资料正在上传，请稍后查看或重试');
      const fingerprint = createHash('sha256').update(JSON.stringify([
        req.params.id ?? null, title, project, outcome, occurred, taskId, data.version, data.representative,
        files.map(({name, size, sha256, folder_path}) => folder_path ? [name,size,sha256,folder_path] : [name,size,sha256]),
        ...(driveLink ? [driveLink.url] : []),...(inbox?[true]:[])
      ])).digest('hex');
      const job = jobId ? jobFor.get(user, jobId) : null;
      if (job && job.fingerprint !== fingerprint) fail(409, '上传作业内容已变更，请重新选择资料');
      if (job?.result_id) {
        return respond(withFiles(own(job.result_id, user)),req.params.id ? 200 : 201,JSON.parse(job.files).filter(file=>file.state==='duplicate').map(file=>file.name));
      }
      let folder = job?.folder ?? directFolder;
      if (job && (!cloud || (directFolder && directFolder !== folder))) throw cloudError({code: 'uncertain'});
      if (job && cloud.uploadsEnabled === false) throw cloudError({code: 'paused'});
      const useCloud = Boolean(folder || remoteUpload);
      const content = new Map();
      const originalByContent = new Map();
      const contentKey = file => JSON.stringify([file.size,file.sha256]);
      const attachmentKey = file => file.folder_path
        ? JSON.stringify([file.size,file.sha256,file.folder_path,file.name]) : contentKey(file);
      if (req.params.id) {
        for (const file of filesFor.all(req.params.id)) {
          if (!file.sha256) continue;
          content.set(attachmentKey(file),file.id);
          if (file.storage==='feishu' && file.remote_ref) originalByContent.set(contentKey(file),file.remote_ref);
        }
      }
      const reserved = job ? JSON.parse(job.files) : files.map(file => {
        const key = attachmentKey(file);
        const target = content.get(key);
        if (target) return {id:file.id,state:'duplicate',target,name:file.name};
        content.set(key,file.id);
        const reuse = file.reuseRef ?? (file.folder_path ? originalByContent.get(contentKey(file)) : null);
        return reuse
          ? {id:file.id,state:'saved',reference:reuse,reused:true}
          : {id:file.id,state:'ready'};
      });
      const workingFiles = files.map((file, index) => ({...file, source: file.source ?? path.join(temp, file.id), id: reserved[index].id}));
      const newFiles = workingFiles.filter((file,index)=>reserved[index].state!=='duplicate');
      const newBytes = workingFiles.reduce((sum,file,index)=>
        sum+(reserved[index].state==='duplicate'||reserved[index].reused?0:file.size),0);
      const duplicates = reserved.filter(file=>file.state==='duplicate').map(file=>file.name);
      const recordId = req.params.id ?? randomUUID();

      function validate() {
        const old = req.params.id ? own(recordId, user) : null;
        const append=appendOnly();
        const unchanged=old&&!files.length&&typeof data.organization_tag==='string'&&
          data.organization_tag===organizationTag(old);
        if (old&&!append&&!unchanged&&old.version!==data.version) fail(409,'资料已更新，请重新打开再编辑');
        if (old&&addDriveLink) driveLinks.checkLinkSpace(recordId,driveLink);
        if (old?.inbox&&!append&&taskId) fail(400,'请在收件箱整理时关联事项');
        if (taskId&&!append) store.get(taskId,user);
        if (taskId&&!append&&db.prepare('SELECT id FROM material_records WHERE user_id=? AND task_id=? AND id<>?').get(user, taskId, recordId)) fail(409, '这项工作已有资料，请从事项详情打开');
        if (!old && db.prepare('SELECT count(*) AS n FROM material_records WHERE user_id=?').get(user).n >= 2500) fail(409, '本账号已达到资料记录上限');
        const existing = old ? filesFor.all(recordId) : [];
        if (newFiles.length && existing.length + newFiles.length > limits.maxRecordFiles) fail(400, '每条资料最多保留 ' + limits.maxRecordFiles + ' 个附件');
        const usage = db.prepare(`SELECT
          coalesce(sum(CASE WHEN f.storage='local' THEN f.size ELSE 0 END),0) AS local_bytes,
          coalesce(sum(CASE WHEN r.user_id=? AND f.storage='local' THEN f.size ELSE 0 END),0) AS user_bytes
          FROM material_files f JOIN material_records r ON r.id=f.record_id`).get(user);
        const pending = db.prepare(`SELECT
          coalesce(sum(size),0) AS all_bytes
          FROM material_upload_jobs WHERE result_id IS NULL AND NOT (user_id=? AND job_id=?)`)
          .get(user, jobId ?? '');
        if (!useCloud && usage.user_bytes + newBytes > localQuota) fail(409, '本账号的本地资料空间已满（256 MiB）');
        if (!useCloud && usage.local_bytes + newBytes > 1024 * MiB) fail(507, '服务器资料空间已满');
        if (useCloud && pending.all_bytes + newBytes > 1024 * MiB) fail(409, '待处理的飞书附件已达上限');
        const images = [...existing, ...newFiles].filter(file => imageTypes.has(file.ext));
        const chooseNew=typeof data.representative==='string'&&/^new:\d+$/.test(data.representative);
        const manualCover=append&&queueState()?.cover_changed;
        const choice=append?(chooseNew&&!manualCover?data.representative:''):data.representative;
        let representative=choice||old?.representative||images[0]?.id||null;
        if (chooseNew&&choice) {
          const selected = reserved[Number(choice.slice(4))];
          if (selected?.state==='duplicate' && !images.some(file=>file.id===selected.target)) representative = old?.representative || images[0]?.id || null;
          else representative = selected?.target ?? selected?.id;
        }
        if (representative && !images.some(file => file.id === representative)) fail(400, '请选择这条资料中的可预览照片');
        return {old,representative,append};
      }

      if (jobKey) jobsInFlight.add(jobKey);
      try {
        if (useCloud && cloud?.uploadsEnabled) {
          validate();
          const destination = await resolveFolder(user);
          if (folder && destination !== folder) throw cloudError({code: 'privateFolder'});
          folder = destination;
        }
        if (folder) {
          transaction(() => {
            validate();
            if (!job) {
              db.prepare('INSERT INTO material_upload_jobs(user_id,job_id,fingerprint,folder,files,size) VALUES(?,?,?,?,?,?)')
                .run(user, jobId, fingerprint, folder, JSON.stringify(reserved), newBytes);
            }
          });
          const updateJob = db.prepare('UPDATE material_upload_jobs SET files=? WHERE user_id=? AND job_id=?');
          const attemptStarted=Date.now();
          for (const [index, file] of workingFiles.entries()) {
            const entry = reserved[index];
            if (['saved','duplicate'].includes(entry.state)) continue;
            if(Date.now()-attemptStarted>90_000){
              const saved=reserved.filter(part=>part.state==='saved').length;
              throw new MaterialCloudError(503,'本批 '+reserved.length+' 份已上传 '+saved+' 份，请继续上传剩余附件');
            }
            const request = {...file, folder};
            let attemptedUpload = false;
            try {
              if (entry.state === 'sending') {
                // A failed request may already have created a Drive file.
                const result = await cloud.reconcile(request);
                if (result?.reference) entry.reference = result.reference;
                else if (result?.absent !== true) throw cloudError({code: 'uncertain'});
              }
              if (!entry.reference) {
                entry.state = 'sending';
                updateJob.run(JSON.stringify(reserved), user, jobId);
                attemptedUpload = true;
                entry.reference = await cloud.upload(request);
                if (typeof entry.reference !== 'string' || !entry.reference) throw cloudError({code: 'uncertain'});
              }
              entry.state = 'saved';
              updateJob.run(JSON.stringify(reserved), user, jobId);
            } catch (error) {
              if (attemptedUpload && error?.rejected && !entry.reference) {
                entry.state = 'ready';
                updateJob.run(JSON.stringify(reserved), user, jobId);
              }
              throw cloudError(error);
            }
          }
        }
        const result = transaction(() => {
          const {old,representative,append}=validate();
          const updated = new Date().toISOString();
          if (append) db.prepare('UPDATE material_records SET representative=?,updated_at=?,version=version+1 WHERE id=?')
            .run(representative,updated,recordId);
          else if (old) {
            db.prepare('UPDATE material_records SET task_id=?,occurred=?,title=?,project=?,outcome=?,representative=?,updated_at=?,version=version+1 WHERE id=?')
              .run(taskId,occurred,title,project,outcome,representative,updated,recordId);
            if (!files.length) rememberOrganization.run(old.representative!==representative?1:0,recordId,user);
          } else db.prepare('INSERT INTO material_records(id,user_id,task_id,occurred,title,project,outcome,representative,updated_at,inbox) VALUES(?,?,?,?,?,?,?,?,?,?)')
            .run(recordId,user,taskId,occurred,title,project,outcome,representative,updated,inbox?1:0);
          if (addDriveLink) driveLinks.addLink(recordId,driveLink);
          const insertFile = db.prepare('INSERT INTO material_files(id,record_id,name,ext,size,storage,remote_ref,sha256,folder_path) VALUES(?,?,?,?,?,?,?,?,?)');
          for (const [index, file] of workingFiles.entries()) {
            if (reserved[index].state==='duplicate') continue;
            if (!folder) {
              const destination = path.join(root, file.id);
              renameSync(file.source, destination);
              moved.push(destination);
            }
            insertFile.run(file.id, recordId, file.name, file.ext, file.size, folder ? 'feishu' : 'local', reserved[index].reference ?? null, file.sha256, file.folder_path ?? '');
          }
          if (folder) db.prepare('UPDATE material_upload_jobs SET result_id=? WHERE user_id=? AND job_id=?').run(recordId, user, jobId);
          else if (jobId && (files.length || driveLink)) {
            db.prepare("INSERT INTO material_upload_jobs(user_id,job_id,fingerprint,folder,files,result_id,size) VALUES(?,?,?,'',?,?,0)")
              .run(user,jobId,fingerprint,JSON.stringify(reserved),recordId);
          }
          return withFiles(own(recordId, user));
        });
        moved.length = 0;
        return respond(result,req.params.id ? 200 : 201,duplicates);
      } finally {
        if (jobKey) jobsInFlight.delete(jobKey);
      }
    } finally {
      uploads--;
      for (const file of moved) safeRemove(file);
      if (temp) safeRemove(temp);
    }
  }
  app.post(['/api/materials/upload', '/api/materials/:id/upload'], async (req,res)=>{
    const {status,...result} = await save(req);
    res.status(status).json(result);
  });
  app.post('/api/materials/:id/delete', (req, res) => {
    const record = own(req.params.id, req.user.id);
    if (record.version !== req.body.version) fail(409, '资料已更新，请重新打开');
    const files = filesFor.all(record.id);
    db.prepare('DELETE FROM material_records WHERE id=? AND user_id=?').run(record.id, req.user.id);
    for (const file of files) {
      if (file.storage === 'local') safeRemove(path.join(root, file.id));
      safeRemove(path.join(previewRoot, file.id + '.jpg'));
    }
    res.json({ok: true});
  });
  app.post('/api/materials/:id/files/:fileId/remove', (req, res) => {
    const record = own(req.params.id, req.user.id);
    if (record.version !== req.body.version) fail(409, '资料已更新，请重新打开');
    const files = filesFor.all(record.id);
    const file = files.find(item => item.id === req.params.fileId);
    if (!file) fail(404, '找不到这个附件');
    transaction(() => {
      db.prepare('DELETE FROM material_files WHERE id=? AND record_id=?').run(file.id, record.id);
      const representative = record.representative === file.id ? files.find(item => item.id !== file.id && imageTypes.has(item.ext))?.id ?? null : record.representative;
      db.prepare('UPDATE material_records SET representative=?,version=version+1,updated_at=? WHERE id=?').run(representative, new Date().toISOString(), record.id);
    });
    if (file.storage === 'local') safeRemove(path.join(root, file.id));
    safeRemove(path.join(previewRoot, file.id + '.jpg'));
    res.json({record: withFiles(own(record.id, req.user.id))});
  });
  async function openCloud(file, signal) {
    if (!cloud || !file.remote_ref) throw cloudError();
    try { return await cloud.open(file.remote_ref, {signal}); }
    catch (error) { throw cloudError(error); }
  }

  let metadataWorkers = 0;
  app.get('/api/materials/files/:id/metadata', async (req,res) => {
    const file = db.prepare('SELECT f.* FROM material_files f JOIN material_records r ON f.record_id=r.id WHERE f.id=? AND r.user_id=?').get(req.params.id,req.user.id);
    if (!file) fail(404,'找不到这个附件');
    const isAudio = audioTypes.has(file.ext);
    if (!isAudio && !['.docx','.pptx'].includes(file.ext)) fail(422,'这个格式支持下载原件');
    if (metadataWorkers>=2) fail(429,'预览正在生成，请稍后重试');
    const dir = mkdtempSync(path.join(scratch,'preview-'));
    metadataWorkers++;
    try {
      const signal = AbortSignal.any([AbortSignal.timeout(40_000),requestClosed(res)]);
      const source = await materialSource(file,dir,signal);
      const args = isAudio ? ['-v','error','-protocol_whitelist','file,pipe','-format_whitelist','mov,mp3,wav,aac,ogg,flac,amr','-show_entries','format=duration','-of','default=noprint_wrappers=1:nokey=1',source]
        : [excerpt,source,file.ext];
      let output;
      try {
        ({stdout:output} = await runFile(isAudio?'/usr/bin/ffprobe':'/usr/bin/python3',args,{encoding:'utf8',maxBuffer:32*1024,signal}));
      } catch { fail(422,'无法读取预览，请下载原件'); }
      if (isAudio) {
        const duration = Number(output.trim());
        return res.json({duration:Number.isFinite(duration)&&duration>0?duration:null});
      }
      res.json({lines:JSON.parse(output)});
    } finally {
      metadataWorkers--;
      safeRemove(dir);
    }
  });
  function recognizedSource(req) {
    const file=db.prepare(`SELECT f.*,r.occurred,r.id AS material_id FROM material_files f JOIN material_records r
      ON r.id=f.record_id WHERE f.id=? AND r.user_id=?`).get(req.params.id,req.user.id);
    if (!file) fail(404,'找不到这个附件');
    if (!recognitionFormats.has(file.ext)) fail(422,'此文件格式暂不支持生成文字稿');
    return file;
  }
  function recognizedContent(file) {
    const content=textSearch.recognition(file);
    if (content.state!=='ready') fail(409,'暂无可用文字稿');
    return content;
  }
  app.get('/api/materials/files/:id/recognition',(req,res)=>{
    const file=recognizedSource(req);
    res.json({...textSearch.recognition(file),name:file.name,occurred:file.occurred,ext:file.ext,recordId:file.material_id});
  });
  let wordWorkers=0;
  const wordDrafts=new Map();
  function cleanWordDrafts() {
    for (const [key,draft] of wordDrafts) if (draft.expires<=Date.now()) wordDrafts.delete(key);
  }
  app.post('/api/materials/files/:id/recognition/document',(req,res)=>{
    const file=recognizedSource(req);
    recognizedContent(file);
    const {title,text}=req.body;
    if (typeof title!=='string'||!title.trim()||title.length>200||typeof text!=='string'||!text.trim()||text.length>125000) fail(400,'请填写主题和正文，正文最多 125000 字');
    cleanWordDrafts();
    const owner=req.user.id;
    for (const [key,draft] of wordDrafts) if (draft.owner===owner&&draft.file===file.id) wordDrafts.delete(key);
    if (wordDrafts.size>=64) fail(429,'正在处理其他文稿，请稍后重试');
    const id=randomUUID();
    const ttl=10*60*1000;
    wordDrafts.set(id,{owner,file:file.id,title:title.trim(),text,expires:Date.now()+ttl});
    setTimeout(()=>wordDrafts.delete(id),ttl).unref();
    res.status(201).json({id});
  });
  app.get('/api/materials/files/:id/recognition/document',async(req,res)=>{
    const file=recognizedSource(req);
    cleanWordDrafts();
    const draft=req.query.draft?wordDrafts.get(req.query.draft):null;
    if (req.query.draft&&(!draft||draft.owner!==req.user.id||draft.file!==file.id)) fail(404,'校对稿已过期，请重新生成');
    const content=draft??recognizedContent(file);
    if (wordWorkers>=2) fail(429,'正在生成其他文字稿，请稍后再试');
    const signal=AbortSignal.any([requestClosed(res),AbortSignal.timeout(15_000)]);
    wordWorkers++;
    try {
      const document=await textSearch.document(content,signal);
      if (!res.destroyed) res.attachment((draft?'校对稿_':'识别稿_')+file.name.replace(/\.[^.]+$/,'')+'.docx').send(document);
    } finally { wordWorkers--; }
  });
  app.post('/api/materials/files/:id/recognition/tasks',(req,res)=>{
    const file=recognizedSource(req);
    recognizedContent(file);
    const {items}=req.body;
    if (!Array.isArray(items)||!items.length||items.length>20) fail(400,'请确认 1 至 20 条待办');
    const seen=new Set();
    const inputs=items.map(item=>{
      if (!item||typeof item.key!=='string'||!/^[a-f0-9]{64}$/.test(item.key)||seen.has(item.key)) fail(400,'待办草稿无效或重复');
      seen.add(item.key);
      return {source:'ocr',external_id:file.id+':'+item.key,title:item.title,notes:item.notes,planned_date:item.date};
    });
    const saved=store.createMany(inputs,req.user.id);
    res.status(saved.every(result=>result.duplicate)?200:201).json({saved});
  });
  app.post('/api/materials/files/:id/recognition/task',(req,res)=>{
    const file=recognizedSource(req);
    recognizedContent(file);
    const result=store.create({...req.body,source:'ocr',external_id:file.id},req.user.id);
    if (result.task.status==='deleted') fail(409,'这份文字稿此前生成的事项已删除，请手动新建事项');
    res.status(result.duplicate?200:201).json(result);
  });

  app.get('/api/materials/files/:id', async (req, res, next) => {
    const file = db.prepare('SELECT f.* FROM material_files f JOIN material_records r ON r.id=f.record_id WHERE f.id=? AND r.user_id=?').get(req.params.id, req.user.id);
    if (!file) fail(404, '找不到这个附件');
    const image = imageTypes.get(file.ext);
    if (req.query.thumbnail === '1' && (image || file.ext === '.pdf')) {
      const bytes = await thumbnail(file);
      if (!res.destroyed) res.type('image/jpeg').send(bytes);
      return;
    }
    const signal = AbortSignal.any([AbortSignal.timeout(60_000), requestClosed(res)]);
    const input = file.storage === 'feishu' ? await openCloud(file, signal) : null;
    const mediaType = image || videoTypes.get(file.ext) || audioTypes.get(file.ext) || (file.ext==='.pdf'?'application/pdf':null);
    if (req.query.preview === '1' && mediaType) res.type(mediaType);
    else res.attachment(file.name).type('application/octet-stream');
    if (input) {
      res.set('Content-Length', String(file.size));
      await verifiedCopy(input, res, file, signal);
    } else {
      res.sendFile(path.join(root, file.id), err => { if (err) next(err); });
    }
  });
  function selectExport(raw, user) {
    const query = Object.fromEntries(['year','month','project','q','pending','type','format'].filter(key => key in raw).map(key => [key,raw[key]]));
    if (query.format&&!['light','full'].includes(query.format)) fail(400,'请选择导出类型');
    const {year, where, params} = selection(query, user);
    const linkedEntries=db.prepare(`SELECT count(*) AS n FROM (
      SELECT 1 FROM material_drive_files x JOIN material_drive_links l ON l.id=x.link_id
      WHERE l.record_id IN (SELECT id FROM material_records WHERE ${where}) LIMIT 20001)`).get(...params).n;
    if (linkedEntries>20000) fail(413,'关联原件清单超过 20,000 项，请按月份或项目分别导出');
    const records = db.prepare('SELECT * FROM material_records WHERE ' + where + ' ORDER BY project,occurred,id')
      .all(...params).map(record => ({...record,files:filesFor.all(record.id),externalLinks:driveLinks.exportLinks(record.id),
        link:publicUrl ? new URL('?material='+encodeURIComponent(record.id),publicUrl).href : null}));
    if (!records.length) fail(404,'所选范围没有资料可导出');
    return {query,year,records};
  }

  function selectExportJob(raw, user) {
    if (raw.recordId === undefined) return selectExport(raw,user);
    if (typeof raw.recordId !== 'string' || !transferResource.test(raw.recordId)) fail(400,'资料编号无效');
    const record = own(raw.recordId,user);
    if (backupQueue.get(record.id,user).remaining) fail(409,'附件仍在备份，保存完成后即可打包');
    const linkedEntries=db.prepare(`SELECT count(*) AS n FROM (
      SELECT 1 FROM material_drive_files x JOIN material_drive_links l ON l.id=x.link_id
      WHERE l.record_id=? LIMIT 20001)`).get(record.id).n;
    if (linkedEntries>20000) fail(413,'关联原件清单超过 20,000 项');
    const query = {recordId:record.id,format:'record',title:cleanName(record.title)||'工作资料'};
    return {query,year:record.occurred.slice(0,4),records:[{
      ...record,files:filesFor.all(record.id),externalLinks:driveLinks.exportLinks(record.id)
    }]};
  }

  async function buildArchive(year, records, dir, signal, progress = () => {}, format = 'full') {
    if (format==='light') {
      const invocation=spawn('/usr/bin/python3',[exporter,dir,'--light'],{signal});
      const finished=new Promise((resolve,reject)=>{
        invocation.once('error',reject);
        invocation.once('close',code=>code===0?resolve():reject(new Error('轻量资料包生成失败')));
        invocation.stdin.on('error',reject);
      });
      invocation.stdout.resume();
      invocation.stderr.resume();
      invocation.stdin.end(JSON.stringify({year,records:records.map(record=>{
        const image=record.representative&&path.join(previewRoot,record.representative+'.jpg');
        return {...record,coverCache:image&&statSync(image,{throwIfNoEntry:false})?image:null,files:record.files.map(publicFile)};
      })}));
      await finished;
      return path.join(dir,'annual.zip');
    }
    const disk = statfsSync(root);
    const attachments = records.flatMap(record => record.files);
    const bytes = attachments.reduce((sum, file) => sum + file.size, 0);
    if (disk.bavail * disk.bsize < 768 * MiB + bytes + 25 * MiB) fail(507, '服务器空间不足，暂时无法打包');
    mkdirSync(path.join(dir, 'files'), {mode: 0o700});
    let processed = 0;
    const failed = [];
    const remoteFiles = new Map();
    for (const file of attachments) {
      if (file.storage === 'local') {
        linkSync(path.join(root, file.id), path.join(dir, 'files', file.id));
        progress(++processed);
      } else {
        remoteFiles.set(file.id, file);
      }
    }
    const output = path.join(dir, 'annual.zip');
    const invocation = spawn('/usr/bin/python3', [exporter, dir, '--fetch', ...(format==='record'?['--record']:[])], {signal});
    const finished = new Promise((resolve, reject) => {
      invocation.once('error', reject);
      invocation.once('close', code => code === 0 ? resolve() : reject(new Error('资料包生成失败')));
      invocation.stdin.on('error', reject);
    });
    invocation.stderr.resume();
    const messages = createInterface({input: invocation.stdout});
    const copyFiles = async () => {
      for await (const id of messages) {
        const file = remoteFiles.get(id);
        if (!file || signal.aborted) throw new Error('年度包读取已中断');
        remoteFiles.delete(id);
        const target = path.join(dir, 'files', file.id);
        try {
          const input = await openCloud(file, signal);
          await verifiedCopy(input, createWriteStream(target, {flags: 'wx', mode: 0o600}), file, signal);
          invocation.stdin.write('ok\n');
        } catch (error) {
          if (signal.aborted) throw error;
          safeRemove(target);
          failed.push(cleanName(file.name) + '（' + cloudError(error).message + '）');
          invocation.stdin.write('failed\n');
        }
        progress(++processed);
      }
    };
    invocation.stdin.write(JSON.stringify({year, records: records.map(({occurred,title,project,outcome,representative,files,externalLinks,link}) => ({
      occurred,title,project,outcome,representative,externalLinks,link,files: files.map(publicFile)
    }))}) + '\n');
    const copying = copyFiles();
    try {
      await Promise.all([copying, finished]);
    } catch (error) {
      invocation.kill();
      await Promise.allSettled([copying, finished]);
      if (signal.aborted) throw new MaterialCloudError(503, '资料包读取已中断，请重试');
      throw error;
    }
    if (failed.length) throw new MaterialCloudError(502,
      '以下附件无法打包：' + failed.slice(0, 12).join('、') + (failed.length > 12 ? ' 等共 ' + failed.length + ' 份' : ''));
    return output;
  }
  let exporting = false;
  app.get('/api/materials/export', async (req, res, next) => {
    if (req.query.account !== req.user.id) fail(409, '账号已切换，请刷新后重新导出');
    if (exporting) fail(429, '有资料正在导出，请稍后重试');
    const {year,records,query} = selectExport(req.query,req.user.id);
    exporting = true;
    let dir;
    try {
      dir = mkdtempSync(path.join(scratch,'export-'));
      const signal = AbortSignal.any([AbortSignal.timeout(165_000), requestClosed(res)]);
      const output = await buildArchive(year,records,dir,signal,undefined,query.format);
      await new Promise((resolve, reject) => res.download(output,year+(query.format==='light'?'年度工作资料轻量包.zip':'年度工作资料包.zip'), err => err ? reject(err) : resolve()));
    } catch (err) {
      if (!res.destroyed) next(err);
    } finally {
      if (dir) safeRemove(dir);
      exporting = false;
    }
  });
  const transfers = installTransfers(app,db,dataDir,limitsFor,filename=>{
    if (typeof filename !== 'string' || filename.length > 1024) fail(400,'文件名称无效');
    const name = cleanName(filename);
    const ext = path.extname(name).toLowerCase();
    if (!allowed.has(ext)) fail(400,'请选择支持的照片、录音或文档格式');
    return {name,ext};
  },save,(id,user)=>withFiles(own(id,user)));
  const queueOrganization=db.prepare('SELECT organization_changed,cover_changed FROM material_transfer_queue WHERE id=?');
  const rememberOrganization=db.prepare(`UPDATE material_transfer_queue SET organization_changed=1,cover_changed=max(cover_changed,?)
    WHERE record_id=? AND user_id=? AND state IN ('queued','running','failed')`);
  const backupQueue=db.prepare(`SELECT
    coalesce(sum(json_array_length(input,'$.ids')-position),0) AS remaining,
    coalesce(sum(CASE WHEN state='failed' THEN json_array_length(input,'$.ids')-position ELSE 0 END),0) AS paused
    FROM material_transfer_queue WHERE record_id=? AND user_id=? AND state IN ('queued','running','failed')`);
  const inboxTag=row=>createHash('sha256').update(JSON.stringify([
    row.id,row.title,row.occurred,row.project,row.outcome,row.task_id,row.inbox
  ])).digest('hex');
  const inboxFileCounts=db.prepare("SELECT count(*) AS count,coalesce(sum(storage='feishu'),0) AS cloud FROM material_files WHERE record_id=?");
  const inboxRows=db.prepare('SELECT * FROM material_records WHERE user_id=? AND inbox=1 ORDER BY updated_at DESC,id LIMIT 30 OFFSET ?');
  const inboxCount=db.prepare('SELECT count(*) AS total FROM material_records WHERE user_id=? AND inbox=1');
  const inboxQueue=db.prepare(`SELECT q.id,q.record_id,q.state,q.position AS processed,json_array_length(q.input,'$.ids') AS total,
    coalesce(r.title,json_extract(q.input,'$.metadata.title')) AS title,q.error
    FROM material_transfer_queue q LEFT JOIN material_records r ON r.id=q.record_id AND r.user_id=q.user_id
    WHERE q.user_id=? AND q.state<>'done'
    AND (r.inbox=1 OR (q.record_id IS NULL AND json_extract(q.input,'$.metadata.inbox')=1))
    ORDER BY q.due,q.id LIMIT 30`);
  const inboxProjects=db.prepare("SELECT DISTINCT project FROM material_records WHERE user_id=? AND inbox=0 AND project<>'' ORDER BY project");
  app.get('/api/materials/inbox',(req,res)=>{
    const user=req.user.id;
    const page=Number(req.query.page??1);
    if (!Number.isInteger(page)||page<1||page>84) fail(400,'页码无效');
    const total=inboxCount.get(user).total;
    if (req.query.summary==='1') return res.json({total});
    const records=inboxRows.all(user,(page-1)*30).map(row=>({
      id:row.id,title:row.title,occurred:row.occurred,tag:inboxTag(row),files:inboxFileCounts.get(row.id),
      links:linkedStats.get(row.id,row.id).sources,backup:backupQueue.get(row.id,user)
    }));
    res.json({total,records,jobs:inboxQueue.all(user),
      projects:inboxProjects.all(user).map(row=>row.project)});
  });
  const organizeInbox=db.prepare('UPDATE material_records SET inbox=0,project=?,occurred=?,task_id=?,version=version+1,updated_at=? WHERE id=? AND user_id=? AND inbox=1');
  app.post('/api/materials/inbox/organize',(req,res)=>{
    const user=req.user.id;
    const {items}=req.body;
    if (!Array.isArray(items)||items.length<1||items.length>30||new Set(items.map(item=>item?.id)).size!==items.length)
      fail(400,'请选择 1 至 30 条收件箱资料');
    const project=field(req.body.project,'项目',80,true);
    const occurred=req.body.occurred?date(req.body.occurred):null;
    if (occurred&&occurred<'1000-01-01') fail(400,'请选择有效工作日期');
    const taskId=req.body.task_id?field(req.body.task_id,'关联事项',50,true):null;
    if (taskId&&items.length!==1) fail(400,'每个事项可关联一条资料，请单独整理');
    if (taskId) {
      store.get(taskId,user);
      if (db.prepare('SELECT 1 FROM material_records WHERE user_id=? AND task_id=?').get(user,taskId))
        fail(409,'该事项已经有关联资料');
    }
    transaction(()=>{
      const now=new Date().toISOString();
      for (const item of items) {
        if (!item||typeof item.id!=='string') fail(400,'资料信息无效');
        const row=own(item.id,user);
        if (!row.inbox||inboxTag(row)!==item.tag) fail(409,'收件箱已有变动，请刷新后重新选择');
        organizeInbox.run(project,occurred??row.occurred,taskId,now,row.id,user);
        rememberOrganization.run(0,row.id,user);
      }
    });
    res.json({organized:items.length});
  });
  const closeExports = installExportJobs(app,db,dataDir,selectExportJob,buildArchive);
  return () => {closeTranscripts();textSearch.close();transfers.close();closeExports();driveLinks.close();};
}
