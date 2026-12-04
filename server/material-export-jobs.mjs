import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { fail } from './store.mjs';

const retention = 24 * 60 * 60 * 1000;

export function installExportJobs(app, db, dataDir, selectRecords, buildArchive) {
  const root = path.resolve(dataDir, 'material-exports');
  mkdirSync(root, {recursive:true, mode:0o700});
  db.exec(`
    CREATE TABLE IF NOT EXISTS material_export_jobs (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      year TEXT NOT NULL, query TEXT NOT NULL, state TEXT NOT NULL,
      error TEXT, processed INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL,
      created_at INTEGER NOT NULL, finished_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS material_export_queue ON material_export_jobs(state,created_at);
    UPDATE material_export_jobs SET state='queued', processed=0 WHERE state='running';
  `);
  const filename = id => path.join(root, id + '.zip');
  const publicJob = ({id,year,state,error,processed,total,created_at,finished_at,query}) => {
    const {format='full',title} = JSON.parse(query);
    return {id,year,state,error,processed,total,format,...(format==='record'?{title}:{}),
      createdAt:created_at,expiresAt:finished_at ? finished_at+retention : null};
  };
  const own = (id, user) => {
    const job = db.prepare('SELECT * FROM material_export_jobs WHERE id=? AND user_id=?').get(id, user);
    if (!job) fail(404, '找不到这个导出任务');
    return job;
  };
  const remove = item => {
    try { rmSync(item, {recursive:true, force:true}); }
    catch (error) { console.error('年度打包清理失败', error.code); }
  };
  for (const name of readdirSync(root)) {
    if (/^build-[a-zA-Z0-9]{6}$/.test(name) ||
        (/^[a-f0-9-]{36}\.zip$/.test(name) && !db.prepare("SELECT 1 FROM material_export_jobs WHERE id=? AND state='ready'").get(name.slice(0,-4)))) {
      remove(path.join(root,name));
    }
  }
  for (const {id} of db.prepare("SELECT id FROM material_export_jobs WHERE state='ready'").all()) {
    if (!statSync(filename(id), {throwIfNoEntry:false})) db.prepare("UPDATE material_export_jobs SET state='failed',error=? WHERE id=?").run('资料包文件已清理，请重新生成',id);
  }
  let active;
  let closed = false;
  function prune() {
    for (const {id} of db.prepare('SELECT id FROM material_export_jobs WHERE finished_at<=?').all(Date.now() - retention)) {
      remove(filename(id));
      if (!statSync(filename(id), {throwIfNoEntry:false})) db.prepare('DELETE FROM material_export_jobs WHERE id=?').run(id);
    }
  }
  async function run() {
    if (closed || active) return;
    const job = db.prepare("SELECT * FROM material_export_jobs WHERE state='queued' ORDER BY created_at,id LIMIT 1").get();
    if (!job) return;
    active = new AbortController();
    let dir;
    try {
      db.prepare("UPDATE material_export_jobs SET state='running' WHERE id=?").run(job.id);
      const {records,query} = selectRecords(JSON.parse(job.query),job.user_id);
      const total = records.reduce((sum, record) => sum + record.files.length, 0);
      db.prepare('UPDATE material_export_jobs SET total=? WHERE id=?').run(total,job.id);
      dir = mkdtempSync(path.join(root,'build-'));
      const signal = AbortSignal.any([active.signal, AbortSignal.timeout(30 * 60 * 1000)]);
      let lastUpdate = 0;
      const archive = await buildArchive(job.year, records, dir, signal, processed => {
        if (!closed && (Date.now() - lastUpdate >= 500 || processed === total)) {
          db.prepare('UPDATE material_export_jobs SET processed=? WHERE id=?').run(processed,job.id);
          lastUpdate = Date.now();
        }
      },query.format);
      if (closed) return;
      renameSync(archive,filename(job.id));
      db.prepare("UPDATE material_export_jobs SET state='ready',processed=total,finished_at=? WHERE id=?").run(Date.now(),job.id);
    } catch (error) {
      if (!closed) db.prepare("UPDATE material_export_jobs SET state='failed',error=?,finished_at=? WHERE id=?").run(
        error.publicMessage || error.status < 500 ? error.message : '资料包生成失败，请稍后重试',Date.now(),job.id);
    } finally {
      if (dir) remove(dir);
      active = null;
      if (!closed) setImmediate(tick).unref();
    }
  }
  function tick() {
    if (closed) return;
    try {
      prune();
      void run().catch(error => console.error('年度导出队列失败', error.code));
    } catch (error) { console.error('年度导出队列失败', error.code); }
  }
  const maintenance = setInterval(tick,30_000).unref();
  setImmediate(tick).unref();
  app.get('/api/materials/export-jobs', (req,res) => {
    const rows = db.prepare(`SELECT * FROM material_export_jobs WHERE user_id=?
      AND (? OR json_extract(query,'$.format') IS NOT 'record') ORDER BY created_at DESC,id LIMIT 12`)
      .all(req.user.id,req.query.includeRecords==='1'?1:0);
    res.json({jobs:rows.map(publicJob)});
  });
  app.post('/api/materials/export-jobs', (req,res) => {
    const {query,year,records} = selectRecords(req.body,req.user.id);
    const encoded = JSON.stringify(query);
    const existing = db.prepare("SELECT * FROM material_export_jobs WHERE user_id=? AND query=? AND state IN ('queued','running') LIMIT 1").get(req.user.id,encoded);
    if (existing) return res.status(202).json({job:publicJob(existing)});
    const count = db.prepare("SELECT count(*) AS n FROM material_export_jobs WHERE user_id=? AND state IN ('queued','running')").get(req.user.id).n;
    if (count >= 3) fail(429,'还有 3 个资料包在排队，请稍后再试');
    const id = randomUUID();
    const total = records.reduce((sum,record)=>sum + record.files.length,0);
    db.prepare("INSERT INTO material_export_jobs(id,user_id,year,query,state,total,created_at) VALUES(?,?,?,?,'queued',?,?)")
      .run(id,req.user.id,year,encoded,total,Date.now());
    res.status(202).json({job:publicJob(own(id,req.user.id))});
    setImmediate(tick).unref();
  });
  app.get('/api/materials/export-jobs/:id/download', (req,res,next) => {
    if (req.query.account !== req.user.id) fail(409,'账号已切换，请重新打开导出');
    const job = own(req.params.id,req.user.id);
    if (job.state !== 'ready') fail(409,'资料包还未生成');
    if (job.finished_at + retention <= Date.now() || !statSync(filename(job.id), {throwIfNoEntry:false})) fail(410,'资料包已过期，请重新生成');
    const {format,title} = JSON.parse(job.query);
    const name = format==='record' ? title+'.zip'
      : job.year+(format==='light'?'年度工作资料轻量包.zip':'年度工作资料包.zip');
    res.download(filename(job.id),name,err=>{if(err)next(err);});
  });
  return () => {
    closed = true;
    clearInterval(maintenance);
    active?.abort();
  };
}
