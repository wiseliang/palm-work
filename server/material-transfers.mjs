import { createHash } from 'node:crypto';
import { createReadStream, mkdirSync, readdirSync, rmSync, statfsSync, statSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import path from 'node:path';
import { fail } from './store.mjs';

const MiB = 1024 ** 2;
const chunkBytes = 2 * MiB;
const retention = 24 * 60 * 60 * 1000;
export const transferResource = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
function uploadFolder(value) {
  if (value == null || value === '') return '';
  if (typeof value !== 'string' || value.length>400 || /[\u0000-\u001f\u007f\\]/.test(value) ||
    value.split('/').some(part=>!part || part==='.' || part==='..')) fail(400,'附件目录无效');
  return value;
}
export const transferPatch = req => ['PATCH','POST'].includes(req.method) &&
  /^\/(?:api\/)?materials\/transfers\/[a-f0-9-]{36}$/i.test(req.path) &&
  req.is('application/offset+octet-stream');

export function installTransfers(app, db, dataDir, limitsFor, normalizeFile, save, getRecord) {
  const root = path.resolve(dataDir,'material-transfers');
  mkdirSync(root,{recursive:true,mode:0o700});
  db.exec(`
    CREATE TABLE IF NOT EXISTS material_transfers (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL, ext TEXT NOT NULL, size INTEGER NOT NULL, signature TEXT NOT NULL,
      updated_at INTEGER NOT NULL, result_id TEXT
    );
    CREATE TABLE IF NOT EXISTS material_transfer_queue (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      input TEXT NOT NULL, record_id TEXT, version INTEGER, position INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL DEFAULT 'queued', skipped INTEGER NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0, error TEXT, due INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS material_files_feishu_content ON material_files(sha256,size)
      WHERE storage='feishu' AND remote_ref IS NOT NULL;
    CREATE INDEX IF NOT EXISTS material_transfer_queue_record ON material_transfer_queue(user_id,record_id,state);
    UPDATE material_transfer_queue SET state='queued' WHERE state='running';
  `);
  const queueColumns=new Set(db.prepare('PRAGMA table_info(material_transfer_queue)').all().map(column=>column.name));
  for (const column of ['organization_changed','cover_changed']) {
    if (!queueColumns.has(column)) db.exec('ALTER TABLE material_transfer_queue ADD COLUMN '+column+' INTEGER NOT NULL DEFAULT 0');
  }
  if (!db.prepare('PRAGMA table_info(material_transfers)').all().some(column=>column.name==='reuse_ref')) {
    db.exec('ALTER TABLE material_transfers ADD COLUMN reuse_ref TEXT');
  }
  if (!db.prepare('PRAGMA table_info(material_transfers)').all().some(column=>column.name==='folder_path')) {
    db.exec("ALTER TABLE material_transfers ADD COLUMN folder_path TEXT NOT NULL DEFAULT ''");
  }
  const reusable = db.prepare(`SELECT f.remote_ref FROM material_files f JOIN material_records r ON r.id=f.record_id
    WHERE f.sha256=? AND f.size=? AND f.storage='feishu' AND f.remote_ref IS NOT NULL AND r.user_id=?
    ORDER BY f.rowid DESC LIMIT 1`);
  const filename = id => path.join(root,id);
  const lookup = db.prepare('SELECT * FROM material_transfers WHERE id=?');
  const inFlight = new Set();
  const queueFor = db.prepare('SELECT * FROM material_transfer_queue WHERE id=? AND user_id=?');
  const queueContains = db.prepare(`SELECT 1 FROM material_transfer_queue q, json_each(q.input,'$.ids') AS part
    WHERE q.state IN ('queued','running') AND part.value=? LIMIT 1`);
  const remove = id => {
    try { rmSync(filename(id),{force:true}); }
    catch (error) { console.error('上传暂存清理失败',error.code); }
  };
  const backgroundJob = db.prepare('SELECT files FROM material_upload_jobs WHERE job_id=? AND user_id=? AND result_id IS NULL');
  const abandon = db.prepare('DELETE FROM material_upload_jobs WHERE job_id=? AND user_id=? AND result_id IS NULL');
  const safeToForget = (id,user) => {
    const job = backgroundJob.get(id,user);
    return !job || JSON.parse(job.files).every(file=>file.state==='ready');
  };
  let closed = false;
  function cleanup() {
    for (const {id,user_id,result_id,updated_at} of db.prepare('SELECT id,user_id,result_id,updated_at FROM material_transfers').all()) {
      if (inFlight.has(id) || queueContains.get(id)) continue;
      if (result_id) remove(id);
      if (updated_at <= Date.now()-retention) {
        remove(id);
        if (!statSync(filename(id),{throwIfNoEntry:false})) {
          if (safeToForget(id,user_id)) abandon.run(id,user_id);
          db.prepare('DELETE FROM material_transfers WHERE id=?').run(id);
        }
      }
    }
  }
  const maintenance = setInterval(cleanup,15 * 60 * 1000).unref();
  cleanup();
  for (const name of readdirSync(root)) if (transferResource.test(name) && !lookup.get(name)) remove(name);
  const own = req => {
    const id = req.params.transfer;
    const transfer = transferResource.test(id) && lookup.get(id);
    if (!transfer || transfer.user_id !== req.user.id) fail(404,'找不到这项上传任务');
    if (transfer.updated_at <= Date.now()-retention && !inFlight.has(id)) fail(410,'上传任务已过期，请重新选择文件');
    return transfer;
  };
  const offsetFor = transfer => transfer.result_id || transfer.reuse_ref ? transfer.size : statSync(filename(transfer.id),{throwIfNoEntry:false})?.size ?? 0;
  const details = transfer => {
    const offset = offsetFor(transfer);
    return {id:transfer.id,offset,size:transfer.size,received:offset===transfer.size,reused:Boolean(transfer.reuse_ref),
      recordId:transfer.result_id,expiresAt:transfer.updated_at+retention,chunkBytes};
  };
  const endpoint = '/api/materials/transfers/:transfer';
  app.post('/api/materials/transfers/status',(req,res)=>{
    const list=req.body.ids;
    if (!Array.isArray(list)||list.length>200||list.some(id=>typeof id!=='string'||!transferResource.test(id))) fail(400,'无效的续传清单');
    const now=Date.now();
    const files=[];
    for (const id of new Set(list)) {
      const transfer=lookup.get(id);
      if (!transfer||transfer.user_id!==req.user.id) continue;
      if (transfer.updated_at<=now-retention&&!inFlight.has(id)&&!queueContains.get(id)) {
        files.push({id,expired:true});
      } else files.push(details(transfer));
    }
    res.json({files});
  });
  app.post(endpoint, (req,res,next) => {
    if (transferPatch(req)) return next();
    const id = req.params.transfer;
    const {size,signature} = req.body;
    const {name,ext} = normalizeFile(req.body.name);
    const folder = uploadFolder(req.body.folder);
    if (!transferResource.test(id) || typeof signature !== 'string' || !/^[a-f0-9]{64}$/.test(signature)) fail(400,'上传任务信息无效');
    const limits = limitsFor(req.user.id);
    if (limits.storage !== 'feishu') fail(409,'当前账号尚未开启飞书续传');
    if (!Number.isSafeInteger(size) || size <= 0 || size > limits.maxFileBytes) fail(413,'超出此账号的单文件上传上限');
    const found = lookup.get(id);
    if (found) {
      const transfer = own(req);
      if (transfer.signature !== signature || transfer.name !== name || transfer.size !== size || transfer.folder_path !== folder) fail(409,'重新选择的文件与原上传任务不同');
      return res.json({transfer:details(transfer)});
    }
    const reuse = reusable.get(signature,size,req.user.id)?.remote_ref ?? null;
    const reserved = db.prepare(`SELECT coalesce(sum(CASE WHEN reuse_ref IS NULL THEN size ELSE 0 END),0) AS total,
      count(*) AS count FROM material_transfers WHERE result_id IS NULL`).get();
    if (reserved.count >= 300) fail(507,'待处理的附件过多，请稍后重试');
    if (!reuse) {
      const disk = statfsSync(root);
      if (reserved.total+size > 1024 * MiB ||
          disk.bavail * disk.bsize < 768 * MiB + reserved.total + size) fail(507,'续传暂存空间不足，请稍后重试');
    }
    db.prepare('INSERT INTO material_transfers(id,user_id,name,ext,size,signature,updated_at,reuse_ref,folder_path) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(id,req.user.id,name,ext,size,signature,Date.now(),reuse,folder);
    res.status(201).json({transfer:details(lookup.get(id))});
  });
  app.get(endpoint,(req,res)=>res.json({transfer:details(own(req))}));
  app.delete(endpoint,(req,res)=>{
    const transfer = own(req);
    if (inFlight.has(transfer.id) || queueContains.get(transfer.id)) fail(409,'文件正在处理，请稍后再取消');
    if (!transfer.result_id && !safeToForget(transfer.id,req.user.id)) {
      fail(409,'飞书正在确认原件状态，请继续上传以核对结果');
    }
    remove(transfer.id);
    if (statSync(filename(transfer.id),{throwIfNoEntry:false})) fail(507,'暂存文件尚未清理，请稍后重试');
    abandon.run(transfer.id,req.user.id);
    db.prepare('DELETE FROM material_transfers WHERE id=?').run(transfer.id);
    res.json({ok:true});
  });
  async function receivePart(req,res) {
    const transfer = own(req);
    const offset = Number(req.get('Upload-Offset'));
    const bytes = Number(req.get('Content-Length'));
    if (!transferPatch(req) || !Number.isSafeInteger(bytes) || bytes <= 0 || bytes > chunkBytes) fail(413,'分段大小无效');
    if (inFlight.has(transfer.id) || inFlight.size >= 4) fail(429,'传输正在进行，请稍后重试');
    if (transfer.result_id || offset !== offsetFor(transfer)) fail(409,'上传位置已更新，请查询进度再续传');
    if (offset + bytes > transfer.size) fail(413,'分段超出文件大小');
    inFlight.add(transfer.id);
    try {
      const chunks = [];
      let length = 0;
      for await (const chunk of req) {
        length += chunk.length;
        if (length > bytes) fail(413,'分段大小无效');
        chunks.push(chunk);
      }
      if (length !== bytes) fail(400,'分段传输不完整');
      await appendFile(filename(transfer.id),Buffer.concat(chunks,length),{mode:0o600});
      db.prepare('UPDATE material_transfers SET updated_at=? WHERE id=?').run(Date.now(),transfer.id);
      res.json({transfer:details(lookup.get(transfer.id))});
    } finally {
      inFlight.delete(transfer.id);
    }
  }
  app.patch(endpoint,receivePart);
  app.post(endpoint,receivePart);
  async function commitTransfer(transfer,user,recordId,data,queueOptions) {
    if (transfer.result_id) {
      const receipt = db.prepare('SELECT files FROM material_upload_jobs WHERE user_id=? AND job_id=?').get(user,transfer.id);
      const duplicates = receipt ? JSON.parse(receipt.files).filter(file=>file.state==='duplicate').map(file=>file.name) : [];
      return {status:200,record:getRecord(transfer.result_id,user),duplicates};
    }
    if (offsetFor(transfer) !== transfer.size) fail(409,'文件尚未全部传输');
    if (inFlight.has(transfer.id) || inFlight.size >= 4) fail(429,'附件正在处理，请稍后重试');
    inFlight.add(transfer.id);
    try {
      const source = filename(transfer.id);
      if (!transfer.reuse_ref) {
        const hash = createHash('sha256');
        for await (const chunk of createReadStream(source)) hash.update(chunk);
        if (hash.digest('hex') !== transfer.signature) fail(422,'文件校验失败，请重新选择原件并开始新任务');
      }
      const result = await save({user:{id:user},params:{id:recordId??undefined}},{
        ...queueOptions,id:transfer.id,data,files:[{id:transfer.id,source,size:transfer.size,name:transfer.name,ext:transfer.ext,
          sha256:transfer.signature,reuseRef:transfer.reuse_ref,folder_path:transfer.folder_path}]
      });
      if (!closed) {
        db.prepare('UPDATE material_transfers SET result_id=?,updated_at=? WHERE id=?').run(result.record.id,Date.now(),transfer.id);
        remove(transfer.id);
      }
      return result;
    } finally {
      inFlight.delete(transfer.id);
    }
  }

  app.post(endpoint+'/commit', async (req,res) => {
    const transfer = own(req);
    if (queueContains.get(transfer.id)) fail(409,'附件已进入后台队列');
    const {record_id,metadata} = req.body;
    if (record_id != null && (typeof record_id!=='string'||!transferResource.test(record_id))) fail(400,'资料编号无效');
    if (!metadata||typeof metadata!=='object'||Array.isArray(metadata)) fail(400,'请填写资料信息');
    const {status,...result}=await commitTransfer(transfer,req.user.id,record_id,metadata);
    res.status(status).json(result);
  });

  const queue = '/api/materials/transfer-queue';
  const recordOrganization=db.prepare('SELECT title,project FROM material_records WHERE id=? AND user_id=?');
  const publicJob = job => {
    const {ids,metadata} = JSON.parse(job.input);
    const organization=job.record_id?recordOrganization.get(job.record_id,job.user_id):null;
    const current = job.position<ids.length ? lookup.get(ids[job.position])?.name ?? null : null;
    const reused = ids.slice(0,job.position).filter(id=>lookup.get(id)?.reuse_ref).length;
    return {id:job.id,state:job.state,recordId:job.record_id,processed:job.position,total:ids.length,skipped:job.skipped,reused,error:job.error,current,
      title:organization?.title??metadata.title,project:organization?.project??metadata.project??''};
  };
  let running;
  async function runQueue() {
    if (closed || running) return;
    const job = db.prepare("SELECT * FROM material_transfer_queue WHERE state='queued' AND due<=? ORDER BY due,id LIMIT 1").get(Date.now());
    if (!job) return;
    running = job.id;
    db.prepare("UPDATE material_transfer_queue SET state='running' WHERE id=?").run(job.id);
    const {ids,metadata,first} = JSON.parse(job.input);
    try {
      const id = ids[job.position];
      const transfer = id && lookup.get(id);
      if (!transfer || transfer.user_id!==job.user_id) fail(410,'暂存附件已过期');
      const cover = metadata.representative ?? '';
      const representative = cover.startsWith('new:')?(cover==='new:'+(job.position+first)?'new:0':''):cover;
      const result = await commitTransfer(transfer,job.user_id,job.record_id,
        {...metadata,representative,version:job.version??undefined},{queueId:job.id,appendOnly:job.position>0});
      if (closed) return;
      db.prepare('UPDATE material_transfer_queue SET position=position+1,skipped=skipped+?,record_id=?,version=?,state=?,error=NULL,attempts=0,due=? WHERE id=?')
        .run(result.duplicates.length,result.record.id,result.record.version,job.position+1===ids.length?'done':'queued',Date.now(),job.id);
    } catch (error) {
      if (closed) return;
      const retry = (error.status===429||error.status===503) && job.attempts<2;
      const message = error.status && (error.status<500||error.publicMessage) ? error.message : '后台保存暂时失败';
      db.prepare('UPDATE material_transfer_queue SET state=?,error=?,attempts=attempts+1,due=? WHERE id=?')
        .run(retry?'queued':'failed',message,Date.now()+(retry?12_000:0),job.id);
    } finally {
      running = null;
      if (!closed) setImmediate(tick).unref();
    }
  }
  function tick() {
    void runQueue().catch(error=>console.error('后台上传队列失败',error.code));
  }
  const pulse = setInterval(tick,4000).unref();
  const queuePrune = setInterval(()=>{
    db.prepare("DELETE FROM material_transfer_queue WHERE state IN ('done','failed') AND due<=?").run(Date.now()-retention);
  },15*60*1000).unref();
  setImmediate(tick).unref();

  app.get(queue+'/:id',(req,res)=>{
    const job = queueFor.get(req.params.id,req.user.id);
    if (!job) fail(404,'找不到这项后台上传');
    res.json({job:publicJob(job)});
  });
  app.post(queue+'/:id',(req,res)=>{
    const id=req.params.id;
    const user=req.user.id;
    if (!transferResource.test(id)) fail(400,'上传任务编号无效');
    const previous=queueFor.get(id,user);
    if (previous) {
      if (previous.state==='failed') {
        db.prepare("UPDATE material_transfer_queue SET state='queued',due=?,attempts=0,error=NULL WHERE id=?").run(Date.now(),id);
        setImmediate(tick).unref();
      }
      return res.status(202).json({job:publicJob(queueFor.get(id,user))});
    }
    const {ids,record_id,version,first,metadata}=req.body;
    if (!Array.isArray(ids)||!ids.length||ids.length>200||new Set(ids).size!==ids.length||
        !Number.isSafeInteger(first)||first<0||first>200||!metadata||typeof metadata!=='object'||Array.isArray(metadata)||
        (record_id!=null&&(!transferResource.test(record_id)||!Number.isSafeInteger(version)))) fail(400,'后台上传资料信息无效');
    if (record_id) getRecord(record_id,user);
    if (db.prepare("SELECT 1 FROM material_transfer_queue WHERE user_id=? AND state IN ('queued','running')").get(user)) fail(409,'已有一项附件在后台保存');
    for (const part of ids) {
      const transfer = typeof part==='string'&&transferResource.test(part)&&lookup.get(part);
      if (!transfer||transfer.user_id!==user||transfer.result_id||offsetFor(transfer)!==transfer.size||inFlight.has(part)) fail(409,'有附件尚未全部传输');
    }
    const now=Date.now();
    db.prepare('INSERT INTO material_transfer_queue(id,user_id,input,record_id,version,due) VALUES(?,?,?,?,?,?)')
      .run(id,user,JSON.stringify({ids,first,metadata}),record_id??null,version??null,now);
    setImmediate(tick).unref();
    res.status(202).json({job:publicJob(queueFor.get(id,user))});
  });

  return {chunkBytes,close:()=>{closed=true;clearInterval(maintenance);clearInterval(pulse);clearInterval(queuePrune);}};
}
