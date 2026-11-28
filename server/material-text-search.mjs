import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const extractor = fileURLToPath(new URL('./material_search_text.py',import.meta.url));
export const recognitionFormats = new Set(['.pdf','.docx','.pptx','.txt','.csv','.jpg','.jpeg','.png','.webp','.gif']);
const formats = '('+[...recognitionFormats].map(ext=>"'"+ext+"'").join(',')+')';
const indexVersion = 3;
const ocrPython = process.env.PALM_WORK_OCR_MODELS && process.env.PALM_WORK_OCR_PYTHON || '/usr/bin/python3';

export const textMatch = `EXISTS (
  SELECT 1 FROM material_files document JOIN material_text_sections part ON part.file_id=document.id
  WHERE document.record_id=material_records.id AND instr(lower(part.body),lower(?))>0)`;

export function installTextSearch(db,scratch,sourceFor) {
  mkdirSync(scratch,{recursive:true,mode:0o700});
  for (const entry of readdirSync(scratch,{withFileTypes:true})) {
    if (entry.isDirectory()&&/^text-search-[a-zA-Z0-9]{6}$/.test(entry.name)) {
      rmSync(path.join(scratch,entry.name),{recursive:true,force:true});
    }
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS material_text_state (
      file_id TEXT PRIMARY KEY REFERENCES material_files(id) ON DELETE CASCADE,
      retry_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS material_text_sections (
      file_id TEXT NOT NULL REFERENCES material_files(id) ON DELETE CASCADE,
      section INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(file_id,section)
    );
  `);
  if (!db.prepare('PRAGMA table_info(material_text_state)').all().some(column=>column.name==='version')) {
    db.exec('ALTER TABLE material_text_state ADD COLUMN version INTEGER NOT NULL DEFAULT 1');
  }
  if (!db.prepare('PRAGMA table_info(material_text_sections)').all().some(column=>column.name==='origin')) {
    db.exec("ALTER TABLE material_text_sections ADD COLUMN origin TEXT NOT NULL DEFAULT 'text'");
  }
  if (!db.prepare('PRAGMA table_info(material_text_sections)').all().some(column=>column.name==='start_ms')) {
    db.exec('ALTER TABLE material_text_sections ADD COLUMN start_ms INTEGER');
  }
  if (!db.prepare('PRAGMA table_info(material_text_sections)').all().some(column=>column.name==='display_body')) {
    db.exec('ALTER TABLE material_text_sections ADD COLUMN display_body TEXT');
  }
  const pending=db.prepare(`SELECT f.* FROM material_files f
    LEFT JOIN material_text_state state ON state.file_id=f.id
    WHERE f.ext IN ${formats} AND (state.file_id IS NULL OR state.retry_at<=? OR state.version<${indexVersion})
    ORDER BY f.rowid DESC LIMIT 1`);
  const match=db.prepare(`SELECT id,name,ext,section,origin,start_ms AS start,
      substr(body,max(1,at-35),length(?) + 75) AS excerpt FROM (
      SELECT f.id,f.name,f.ext,part.section,part.origin,part.start_ms,part.body,instr(lower(part.body),lower(?)) AS at
      FROM material_files f JOIN material_text_sections part ON part.file_id=f.id WHERE f.record_id=?
    ) WHERE at>0 ORDER BY name,section LIMIT 3`);
  const state=db.prepare(`INSERT INTO material_text_state(file_id,retry_at,version)
    SELECT id,?,${indexVersion} FROM material_files WHERE id=?
    ON CONFLICT(file_id) DO UPDATE SET retry_at=excluded.retry_at,version=excluded.version`);
  const removeOld=db.prepare('DELETE FROM material_text_sections WHERE file_id=?');
  const insert=db.prepare('INSERT INTO material_text_sections(file_id,section,body,origin,display_body) VALUES(?,?,?,?,?)');
  const sectionsFor=db.prepare('SELECT section,display_body AS text,origin FROM material_text_sections WHERE file_id=? AND display_body IS NOT NULL ORDER BY section');
  const fileState=db.prepare('SELECT retry_at,version FROM material_text_state WHERE file_id=?');
  const exists=db.prepare('SELECT 1 FROM material_files WHERE id=?');
  const shutdown=new AbortController();
  let working=false;
  async function indexNext() {
    if (working||shutdown.signal.aborted) return;
    const file=pending.get(Date.now());
    if (!file) return;
    const disk=statfsSync(scratch);
    if (disk.bavail*disk.bsize<256*1024**2+file.size) return;
    working=true;
    let dir;
    try {
      dir=mkdtempSync(path.join(scratch,'text-search-'));
      const signal=AbortSignal.any([shutdown.signal,AbortSignal.timeout(file.ext==='.pdf'?100_000:45_000)]);
      const source=await sourceFor(file,dir,signal);
      const {stdout}=await run(ocrPython,['-B',extractor,source,file.ext,dir],
        {signal,encoding:'utf8',maxBuffer:2*1024**2});
      if (shutdown.signal.aborted||!exists.get(file.id)) return;
      const sections=JSON.parse(stdout);
      db.exec('BEGIN IMMEDIATE');
      try {
        removeOld.run(file.id);
        for (const [section,body,origin,display] of sections) insert.run(file.id,section,body,origin,display);
        state.run(null,file.id);
        db.exec('COMMIT');
      } catch(error) {
        db.exec('ROLLBACK');
        throw error;
      }
    } catch(error) {
      if (!shutdown.signal.aborted) {
        const retryAt=file.storage==='feishu'&&!Number.isInteger(error.code)?Date.now()+60*60*1000:null;
        state.run(retryAt,file.id);
      }
    } finally {
      if (dir) rmSync(dir,{recursive:true,force:true});
      working=false;
    }
  }
  const timer=setInterval(()=>indexNext().catch(error=>console.error('附件正文索引失败',error.code)),2500).unref();
  function recognition(file) {
    const parts=sectionsFor.all(file.id);
    const state=fileState.get(file.id);
    if (state?.retry_at && state.retry_at>Date.now()) return {state:'waiting'};
    if (!state || state.retry_at || state.version<indexVersion) return {state:'processing'};
    if (!parts.length) return {state:'empty'};
    const first=parts[0].text.split(/\r?\n/).find(line=>/[\p{L}\p{N}]/u.test(line));
    const title=(first || file.name.replace(/\.[^.]+$/,'')).replace(/^\s*[#•]+\s*/,'').slice(0,64);
    const heading=file.ext==='.pdf'?'第 %d 页':file.ext==='.pptx'?'第 %d 张幻灯片':null;
    const text=parts.map(part=>heading ? heading.replace('%d',part.section)+'\n'+part.text : part.text).join('\n\n');
    return {state:'ready',title,text};
  }
  async function document(content,signal) {
    const dir=mkdtempSync(path.join(scratch,'text-search-'));
    try {
      const source=path.join(dir,'manuscript.json');
      writeFileSync(source,JSON.stringify(content),{mode:0o600});
      const {stdout}=await run('/usr/bin/python3',['-B',extractor,'--docx',source],{signal,maxBuffer:2*1024**2,encoding:'buffer'});
      return stdout;
    } finally { rmSync(dir,{recursive:true,force:true}); }
  }
  return {
    recognition, document,
    matches:(recordId,keyword)=>match.all(keyword,keyword,recordId),
    close:()=>{clearInterval(timer);shutdown.abort();}
  };
}
