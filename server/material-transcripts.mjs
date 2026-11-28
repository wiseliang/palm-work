import {execFile} from 'node:child_process';
import {existsSync,mkdirSync,mkdtempSync,readdirSync,rmSync,statfsSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {fail} from './store.mjs';

const run=promisify(execFile);
const recognizer=fileURLToPath(new URL('./material_transcribe.py',import.meta.url));

export function installTranscripts(app,db,root,sourceFor,audioTypes) {
  const models=process.env.PALM_WORK_SPEECH_DIR;
  const python=models&&path.join(models,'venv/bin/python');
  const available=Boolean(models&&[python,...['model.int8.onnx','tokens.txt','silero_vad.onnx'].map(name=>path.join(models,name))].every(existsSync));
  const folder=path.join(root,'material-speech-tmp');
  mkdirSync(folder,{recursive:true,mode:0o700});
  for (const entry of readdirSync(folder,{withFileTypes:true})) {
    if (entry.isDirectory()&&/^speech-[a-zA-Z0-9]{6}$/.test(entry.name)) {
      rmSync(path.join(folder,entry.name),{recursive:true,force:true});
    }
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS material_transcripts (
      file_id TEXT PRIMARY KEY REFERENCES material_files(id) ON DELETE CASCADE,
      state TEXT NOT NULL, requested_at INTEGER NOT NULL, truncated INTEGER NOT NULL DEFAULT 0
    );
    UPDATE material_transcripts SET state='queued' WHERE state='running';
  `);
  const fileFor=db.prepare(`SELECT f.* FROM material_files f JOIN material_records r ON r.id=f.record_id
    WHERE f.id=? AND r.user_id=?`);
  const jobFor=db.prepare('SELECT * FROM material_transcripts WHERE file_id=?');
  const pending=db.prepare(`SELECT f.* FROM material_transcripts job JOIN material_files f ON f.id=job.file_id
    WHERE job.state='queued' ORDER BY job.requested_at LIMIT 1`);
  const state=db.prepare('UPDATE material_transcripts SET state=?,truncated=? WHERE file_id=?');
  const segments=db.prepare(`SELECT start_ms AS start,body AS text FROM material_text_sections
    WHERE file_id=? AND origin='speech' ORDER BY section`);
  const insert=db.prepare(`INSERT INTO material_text_sections(file_id,section,body,origin,start_ms)
    VALUES(?,?,?,'speech',?)`);
  const clear=db.prepare("DELETE FROM material_text_sections WHERE file_id=? AND origin='speech'");
  const counts=db.prepare(`SELECT count(*) AS total, coalesce(sum(r.user_id=?),0) AS own
    FROM material_transcripts j JOIN material_files f ON f.id=j.file_id JOIN material_records r ON r.id=f.record_id
    WHERE j.state IN ('queued','running')`);
  const controller=new AbortController();
  let working=false;
  async function next() {
    if (!available||working||controller.signal.aborted) return;
    const file=pending.get();
    if (!file) return;
    const disk=statfsSync(folder);
    if (disk.bavail*disk.bsize<512*1024**2) return;
    working=true;
    let dir;
    try {
      state.run('running',0,file.id);
      dir=mkdtempSync(path.join(folder,'speech-'));
      const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(15*60_000)]);
      const source=await sourceFor(file,dir,signal);
      const wave=path.join(dir,'mono.wav');
      await run('/usr/bin/ffmpeg',['-nostdin','-v','error','-protocol_whitelist','file,pipe',
        '-format_whitelist','mov,mp3,wav,aac,ogg,flac,amr','-threads','1','-i',source,
        '-map','0:a:0','-t','1801','-ac','1','-ar','16000','-c:a','pcm_s16le',wave],{signal,maxBuffer:32*1024});
      const {stdout}=await run('/usr/bin/nice',['-n','12',python,'-B',recognizer,wave,models],{
        signal,encoding:'utf8',maxBuffer:512*1024,env:{PATH:'/usr/bin:/bin',OPENBLAS_NUM_THREADS:'1',OMP_NUM_THREADS:'1'}});
      if (controller.signal.aborted||!jobFor.get(file.id)) return;
      const result=JSON.parse(stdout);
      db.exec('BEGIN IMMEDIATE');
      try {
        clear.run(file.id);
        for (const [index,[start,text]] of result.segments.entries()) insert.run(file.id,index,text,start);
        state.run('done',result.truncated?1:0,file.id);
        db.exec('COMMIT');
      } catch(error) {
        db.exec('ROLLBACK');
        throw error;
      }
    } catch(error) {
      if (!controller.signal.aborted) {
        state.run('failed',0,file.id);
        console.error('录音转写失败',error.code);
      }
    } finally {
      if (dir) rmSync(dir,{recursive:true,force:true});
      working=false;
    }
  }
  const tick=()=>next().catch(error=>console.error('录音队列失败',error.code));
  const timer=setInterval(tick,2500).unref();
  const route='/api/materials/files/:id/transcript';
  const own=(req)=>{
    const file=fileFor.get(req.params.id,req.user.id);
    if (!file||!audioTypes.has(file.ext)) fail(404,'找不到这份录音');
    return file;
  };
  const describe=file=>{
    const job=jobFor.get(file.id);
    return {available,state:job?.state??'idle',segments:job?.state==='done'?segments.all(file.id):[],
      truncated:Boolean(job?.truncated)};
  };
  app.get(route,(req,res)=>res.json(describe(own(req))));
  app.post(route,(req,res)=>{
    const file=own(req);
    if (!available) fail(503,'本机录音转写服务暂不可用');
    const job=jobFor.get(file.id);
    if (job&&job.state!=='failed') return res.json(describe(file));
    const queue=counts.get(req.user.id);
    if (queue.own>=3||queue.total>=20) fail(429,'待转写的录音较多，请稍后提交');
    db.prepare(`INSERT INTO material_transcripts(file_id,state,requested_at) VALUES(?,'queued',?)
      ON CONFLICT(file_id) DO UPDATE SET state='queued',requested_at=excluded.requested_at`).run(file.id,Date.now());
    setImmediate(tick).unref();
    res.status(202).json(describe(file));
  });
  return ()=>{clearInterval(timer);controller.abort();};
}
