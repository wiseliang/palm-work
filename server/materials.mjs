import { randomUUID } from 'node:crypto';
import { createWriteStream, mkdirSync, mkdtempSync, renameSync, rmSync, linkSync, statfsSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Busboy from 'busboy';
import { date, fail, today } from './store.mjs';

const exporter = fileURLToPath(new URL('./annual_export.py', import.meta.url));
const MiB = 1024 ** 2;
const imageTypes = new Map([['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.png', 'image/png'], ['.webp', 'image/webp'], ['.gif', 'image/gif']]);
const allowed = new Set([...imageTypes.keys(), '.heic', '.heif', '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.txt', '.csv']);
const cleanName = name => name.replace(/[\u0000-\u001f\x7f<>:"/\\|?*]/g, '_').trim().slice(-140);
const safeRemove = file => {
  try { rmSync(file, {recursive: true, force: true}); }
  catch (err) { console.error('资料文件清理失败', err.code); }
};

async function receive(req, temp) {
  let parser;
  try {
    parser = Busboy({ headers: req.headers, defParamCharset: 'utf8', limits: {
      files: 10, fields: 1, parts: 12, fieldSize: 16 * 1024, fileSize: 25 * MiB + 1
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
    source.on('data', chunk => { size += chunk.length; file.size += chunk.length; });
    source.once('limit', () => { error ??= '单个文件最多 25 MB'; });
    const output = createWriteStream(path.join(temp, file.id), { flags: 'wx', mode: 0o600 });
    writes.push(pipeline(source, output).catch(err => {
      error ??= err.code === 'ENOSPC' ? '服务器存储空间不足' : '文件上传中断';
      if (!parser.destroyed) parser.destroy(err);
    }));
  });
  parser.on('filesLimit', () => { error ??= '每次最多上传 10 个文件'; });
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

export function installMaterials(app, db, store, dataDir) {
  const root = path.resolve(dataDir, 'material-files');
  const scratch = path.resolve(dataDir, 'material-tmp');
  mkdirSync(root, {recursive: true, mode: 0o700});
  mkdirSync(scratch, {recursive: true, mode: 0o700});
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
  `);
  const filesFor = db.prepare('SELECT id,name,ext,size FROM material_files WHERE record_id=? ORDER BY rowid');
  const withFiles = ({user_id, ...record}) => ({
    ...record, files: filesFor.all(record.id).map(file => ({...file, preview: imageTypes.has(file.ext)}))
  });
  const own = (id, user) => {
    const record = db.prepare('SELECT * FROM material_records WHERE id=? AND user_id=?').get(id, user);
    if (!record) fail(404, '找不到这条资料');
    return record;
  };
  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try { const value = fn(); db.exec('COMMIT'); return value; }
    catch (err) { db.exec('ROLLBACK'); throw err; }
  }
  function selection(query, user) {
    const year = query.year ?? today().slice(0, 4);
    if (typeof year !== 'string' || !/^[1-9]\d{3}$/.test(year)) fail(400, '请选择有效年份');
    const project = field(query.project ?? '', '项目', 80);
    const keyword = field(query.q ?? '', '关键词', 100);
    const params = [user, year + '-01-01', year + '-12-31'];
    let where = 'user_id=? AND occurred BETWEEN ? AND ?';
    if (project) { where += ' AND project=?'; params.push(project); }
    if (query.pending === '1') where += " AND project=''";
    if (keyword) {
      where += ' AND (instr(lower(title || char(10) || project || char(10) || outcome),lower(?))>0 OR EXISTS (SELECT 1 FROM material_files f WHERE f.record_id=material_records.id AND instr(lower(f.name),lower(?))>0))';
      params.push(keyword, keyword);
    }
    return {year, where, params};
  }
  app.get('/api/materials', (req, res) => {
    const {year, where, params} = selection(req.query, req.user.id);
    const page = Number(req.query.page ?? 1);
    if (!Number.isInteger(page) || page < 1 || page > 50) fail(400, '页码无效');
    const total = db.prepare('SELECT count(*) AS n FROM material_records WHERE ' + where).get(...params).n;
    const records = db.prepare('SELECT * FROM material_records WHERE ' + where + ' ORDER BY occurred DESC, updated_at DESC, id LIMIT 50 OFFSET ?').all(...params, (page - 1) * 50).map(withFiles);
    const projects = db.prepare("SELECT DISTINCT project FROM material_records WHERE user_id=? AND occurred BETWEEN ? AND ? AND project<>'' ORDER BY project").all(req.user.id, year + '-01-01', year + '-12-31').map(row => row.project);
    const years = db.prepare('SELECT DISTINCT substr(occurred,1,4) AS year FROM material_records WHERE user_id=? ORDER BY year DESC').all(req.user.id).map(row => row.year);
    res.json({records, total, projects, years});
  });
  app.get('/api/materials/task/:taskId', (req, res) => {
    const task = store.get(req.params.taskId, req.user.id);
    const record = db.prepare('SELECT * FROM material_records WHERE user_id=? AND task_id=?').get(req.user.id, task.id);
    res.json({record: record ? withFiles(record) : null});
  });
  let uploads = 0;
  async function save(req, res) {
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
      const {data, files, size} = await receive(req, temp);
      const title = field(data.title, '标题', 160, true);
      const project = field(data.project ?? '', '项目', 80);
      const outcome = field(data.outcome ?? '', '成果说明', 4000);
      const occurred = date(data.occurred);
      if (occurred < '1000-01-01') fail(400, '请选择有效工作日期');
      const taskId = data.task_id ? field(data.task_id, '关联事项', 50, true) : null;
      if (taskId) store.get(taskId, user);
      const result = transaction(() => {
        const old = req.params.id ? own(req.params.id, user) : null;
        if (old && old.version !== data.version) fail(409, '资料已更新，请重新打开再编辑');
        const id = old?.id ?? randomUUID();
        if (taskId && db.prepare('SELECT id FROM material_records WHERE user_id=? AND task_id=? AND id<>?').get(user, taskId, id)) fail(409, '这项工作已有资料，请从事项详情打开');
        if (!old && db.prepare('SELECT count(*) AS n FROM material_records WHERE user_id=?').get(user).n >= 2500) fail(409, '本账号已达到资料记录上限');
        const existing = old ? filesFor.all(id) : [];
        if (existing.length + files.length > 30) fail(400, '每条资料最多保留 30 个附件');
        const usage = db.prepare('SELECT coalesce(sum(f.size),0) AS all_bytes, coalesce(sum(CASE WHEN r.user_id=? THEN f.size ELSE 0 END),0) AS user_bytes FROM material_files f JOIN material_records r ON r.id=f.record_id').get(user);
        if (usage.user_bytes + size > 256 * MiB) fail(409, '本账号的资料空间已满（256 MB）');
        if (usage.all_bytes + size > 1024 * MiB) fail(507, '服务器资料空间已满');
        const images = [...existing, ...files].filter(file => imageTypes.has(file.ext));
        let representative = data.representative || old?.representative || images[0]?.id || null;
        if (typeof data.representative === 'string' && /^new:\d+$/.test(data.representative)) representative = files[Number(data.representative.slice(4))]?.id;
        if (representative && !images.some(file => file.id === representative)) fail(400, '请选择这条资料中的可预览照片');
        const updated = new Date().toISOString();
        if (old) db.prepare('UPDATE material_records SET task_id=?,occurred=?,title=?,project=?,outcome=?,representative=?,updated_at=?,version=version+1 WHERE id=?').run(taskId, occurred, title, project, outcome, representative, updated, id);
        else db.prepare('INSERT INTO material_records(id,user_id,task_id,occurred,title,project,outcome,representative,updated_at) VALUES(?,?,?,?,?,?,?,?,?)').run(id, user, taskId, occurred, title, project, outcome, representative, updated);
        for (const file of files) {
          const destination = path.join(root, file.id);
          renameSync(path.join(temp, file.id), destination);
          moved.push(destination);
          db.prepare('INSERT INTO material_files(id,record_id,name,ext,size) VALUES(?,?,?,?,?)').run(file.id, id, file.name, file.ext, file.size);
        }
        return withFiles(own(id, user));
      });
      moved.length = 0;
      res.status(req.params.id ? 200 : 201).json({record: result});
    } finally {
      uploads--;
      for (const file of moved) safeRemove(file);
      if (temp) safeRemove(temp);
    }
  }
  app.post(['/api/materials/upload', '/api/materials/:id/upload'], save);
  app.post('/api/materials/:id/delete', (req, res) => {
    const record = own(req.params.id, req.user.id);
    if (record.version !== req.body.version) fail(409, '资料已更新，请重新打开');
    const files = filesFor.all(record.id);
    db.prepare('DELETE FROM material_records WHERE id=? AND user_id=?').run(record.id, req.user.id);
    for (const file of files) safeRemove(path.join(root, file.id));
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
    safeRemove(path.join(root, file.id));
    res.json({record: withFiles(own(record.id, req.user.id))});
  });
  app.get('/api/materials/files/:id', (req, res, next) => {
    const file = db.prepare('SELECT f.* FROM material_files f JOIN material_records r ON r.id=f.record_id WHERE f.id=? AND r.user_id=?').get(req.params.id, req.user.id);
    if (!file) fail(404, '找不到这个附件');
    const image = imageTypes.get(file.ext);
    if (req.query.preview === '1' && image) res.type(image);
    else res.attachment(file.name).type('application/octet-stream');
    res.sendFile(path.join(root, file.id), err => { if (err) next(err); });
  });
  let exporting = false;
  app.get('/api/materials/export', async (req, res, next) => {
    // Reject stale links after a different account takes over the browser session.
    if (req.query.account !== req.user.id) fail(409, '账号已切换，请刷新后重新导出');
    if (exporting) fail(429, '有资料正在导出，请稍后重试');
    const {year, where, params} = selection(req.query, req.user.id);
    const records = db.prepare("SELECT * FROM material_records WHERE " + where + " ORDER BY project,occurred,id").all(...params).map(withFiles);
    if (!records.length) fail(404, '所选范围没有资料可导出');
    const disk = statfsSync(root);
    if (disk.bavail * disk.bsize < 768 * MiB) fail(507, '服务器空间不足，暂时无法打包');
    exporting = true;
    let dir;
    try {
      dir = mkdtempSync(path.join(scratch, 'export-'));
      mkdirSync(path.join(dir, 'files'), {mode: 0o700});
      for (const record of records) {
        for (const file of record.files) linkSync(path.join(root, file.id), path.join(dir, 'files', file.id));
      }
      const output = path.join(dir, 'annual.zip');
      const invocation = execFile('/usr/bin/python3', [exporter, dir], {timeout: 180000, maxBuffer: 65536});
      const finished = new Promise((resolve, reject) => {
        invocation.once('error', reject);
        invocation.once('close', code => code === 0 ? resolve() : reject(new Error('年度包生成失败')));
        invocation.stdin.on('error', reject);
      });
      invocation.stderr.resume();
      invocation.stdout.resume();
      invocation.stdin.end(JSON.stringify({year, records}));
      await finished;
      await new Promise((resolve, reject) => res.download(output, year + '年度工作资料包.zip', err => err ? reject(err) : resolve()));
    } catch (err) {
      if (!res.destroyed) next(err);
    } finally {
      if (dir) safeRemove(dir);
      exporting = false;
    }
  });
}
