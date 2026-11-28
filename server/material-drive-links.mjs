import {createHash,randomUUID} from 'node:crypto';
import {fail} from './store.mjs';

const allowedTypes = new Set(['folder','file','doc','docx','sheet','bitable','slides','mindnote']);
const photo = /\.(jpe?g|png|webp|gif|heic|heif)$/i;
const video = /\.(mp4|m4v|mov|webm|avi|mkv)$/i;
const audio = /\.(mp3|m4a|aac|wav|ogg|opus|flac|amr)$/i;
const category = name => photo.test(name)?'photos':video.test(name)?'video':audio.test(name)?'audio':'documents';

function targetOf(value) {
  if (typeof value!=='string'||value.length>2048) return null;
  try {
    const url=new URL(value.trim());
    if (url.protocol!=='https:'||url.username||url.password||url.port||!/(^|\.)feishu\.cn$/.test(url.hostname)) return null;
    const match=url.pathname.match(/^\/(?:drive\/)?(folder|file|doc|docx|sheets|sheet|base|slides|mindnote)\/([a-zA-Z0-9_-]{8,128})\/?$/);
    if (!match) return null;
    const type=match[1]==='base'?'bitable':match[1]==='sheets'?'sheet':match[1];
    return {url:url.origin+url.pathname.replace(/\/$/,''),type,token:match[2]};
  } catch {return null;}
}

function safeItem(item, fallback) {
  if (typeof item.name!=='string'||typeof item.token!=='string'||!allowedTypes.has(item.type)||
      item.type==='folder'||!/^[a-zA-Z0-9_-]{8,128}$/.test(item.token)) return null;
  const target=targetOf(item.url);
  const slug=item.type==='bitable'?'base':item.type==='sheet'?'sheets':item.type;
  const url=target?.token===item.token&&target.type===item.type?target.url:new URL(fallback).origin+'/'+slug+'/'+item.token;
  const name=item.name.trim().slice(0,250);
  if (!name) return null;
  const bytes=Number(item.size);
  return {id:item.type+':'+item.token,name,url,
    path:typeof item.path==='string'?item.path.slice(0,1024):'',
    modified:typeof item.modified_time==='string'||typeof item.modified_time==='number'?String(item.modified_time).slice(0,64):null,
    size:item.size!=null&&Number.isSafeInteger(bytes)&&bytes>=0?bytes:null,category:category(name)};
}

export function installDriveLinks(app,db,provider,ownRecord) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS material_drive_identities (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      open_id TEXT NOT NULL UNIQUE
    );
    CREATE TABLE IF NOT EXISTS material_drive_links (
      id TEXT PRIMARY KEY, record_id TEXT NOT NULL REFERENCES material_records(id) ON DELETE CASCADE,
      kind TEXT NOT NULL, token TEXT NOT NULL, url TEXT NOT NULL, label TEXT NOT NULL,
      checked_at TEXT, counts TEXT, UNIQUE(record_id,kind,token)
    );
    CREATE TABLE IF NOT EXISTS material_drive_files (
      link_id TEXT NOT NULL REFERENCES material_drive_links(id) ON DELETE CASCADE,
      file_key TEXT NOT NULL, name TEXT NOT NULL, url TEXT NOT NULL, path TEXT NOT NULL,
      modified TEXT, size INTEGER, category TEXT NOT NULL, available INTEGER NOT NULL,
      PRIMARY KEY(link_id,file_key)
    );
    CREATE TABLE IF NOT EXISTS material_drive_checks (
      id INTEGER PRIMARY KEY, link_id TEXT NOT NULL REFERENCES material_drive_links(id) ON DELETE CASCADE,
      checked_at TEXT NOT NULL, counts TEXT NOT NULL, changes TEXT
    );
  `);
  if (!db.prepare('PRAGMA table_info(material_drive_checks)').all().some(column=>column.name==='changes')) {
    db.exec('ALTER TABLE material_drive_checks ADD COLUMN changes TEXT');
  }
  const grants=new Map();
  const pending=new Map();
  const waiting=new Set();
  const active=new Set();
  const root='/api/materials/drive-links';
  const lookup=db.prepare('SELECT * FROM material_drive_links WHERE id=? AND record_id=?');
  const linksFor=db.prepare('SELECT * FROM material_drive_links WHERE record_id=? ORDER BY rowid');
  const filesFor=db.prepare('SELECT * FROM material_drive_files WHERE link_id=? ORDER BY available DESC,path,name,file_key LIMIT ? OFFSET ?');
  const driveIdentity=db.prepare('SELECT open_id FROM material_drive_identities WHERE user_id=?');
  const baseIdentity=db.prepare('SELECT open_id FROM material_base_readers WHERE user_id=?');
  const keyFor=req=>createHash('sha256').update(req.user.id+'\u0000'+
    (req.headers.cookie?.match(/(?:^|;\s*)palm_work_session=([^;]+)/)?.[1]??'')).digest('hex');
  function find(map,key) {
    const entry=map.get(key);
    if (entry && entry.expiresAt>Date.now()) return entry;
    map.delete(key);
    return null;
  }
  const cleanup=setInterval(()=>{
    for (const map of [grants,pending]) for (const key of map.keys()) find(map,key);
  },60_000).unref();
  function driveFailure(error) {
    if (error.code==='forbidden') fail(403,'飞书没有授予读取此资料的权限');
    if (error.code==='expired') fail(403,'飞书只读授权已过期');
    if (error.code==='missing') fail(404,'飞书原件或文件夹已找不到');
    if (error.code==='limited') fail(429,'飞书请求较多，请稍后重新核对');
    if (error.code==='manifest-limit') fail(400,'目录太大，请按子文件夹分别关联');
    if (error.status) throw error;
    fail(502,'飞书暂时无法完成清单查询，请重试');
  }
  const serialize = ({file_key,name,url,path,size,available,category})=>({id:file_key,name,url,path,size,available:Boolean(available),category});
  function publicLink(link, detail=false) {
    const view={id:link.id,type:link.kind,label:link.label,url:link.url,checkedAt:link.checked_at,counts:link.counts&&JSON.parse(link.counts)};
    if (detail) {
      const first=filesFor.all(link.id,31,0);
      view.files=first.slice(0,30).map(serialize);
      view.hasMore=first.length>30;
      view.history=db.prepare('SELECT checked_at,counts,changes FROM material_drive_checks WHERE link_id=? ORDER BY id DESC LIMIT 5').all(link.id)
        .map(row=>({at:row.checked_at,...JSON.parse(row.counts),changes:row.changes&&JSON.parse(row.changes)}));
    }
    return view;
  }

  app.get(root+'/authorization',(req,res)=>{
    const grant=find(grants,keyFor(req));
    res.json({enabled:Boolean(provider),authorized:Boolean(grant),expiresAt:grant?.expiresAt??null});
  });
  app.post(root+'/authorization',async(req,res)=>{
    if (!provider) fail(409,'飞书目录只读授权尚不可用');
    const key=keyFor(req);
    if (waiting.has(key)) fail(429,'正在准备飞书授权');
    const existing=find(pending,key);
    if (existing) return res.json({url:existing.url,userCode:existing.userCode,expiresAt:existing.expiresAt});
    if (pending.size>=100) fail(429,'授权请求较多，请稍后重试');
    waiting.add(key);
    try {
      const value=await provider.begin();
      const expiresAt=Date.now()+Math.min(900,Math.max(30,Number(value.expiresIn)||240))*1000;
      const delay=Math.max(5,Number(value.interval)||5)*1000;
      pending.set(key,{...value,delay,expiresAt,next:Date.now()+delay});
      res.json({url:value.url,userCode:value.userCode,expiresAt});
    } catch (error) {driveFailure(error);}
    finally {waiting.delete(key);}
  });
  app.post(root+'/authorization/check',async(req,res)=>{
    if (!provider) fail(409,'飞书目录只读授权尚不可用');
    const user=req.user.id;
    const key=keyFor(req);
    const job=find(pending,key);
    if (!job) return res.json({state:find(grants,key)?'authorized':'expired'});
    const wait=()=>res.json({state:'pending',retryAfter:Math.max(1000,job.next-Date.now())});
    if (waiting.has(key)||job.next>Date.now()) return wait();
    waiting.add(key);
    job.next=Date.now()+job.delay;
    try {
      const result=await provider.poll(job.deviceCode);
      if (result.state==='slow_down') {
        job.delay+=5000;
        job.next=Date.now()+job.delay;
      }
      if (['authorization_pending','slow_down'].includes(result.state)) return wait();
      pending.delete(key);
      if (result.state!=='authorized') return res.json({state:result.state});
      const bound=driveIdentity.get(user)?.open_id ?? baseIdentity.get(user)?.open_id;
      if (bound&&bound!==result.openId) fail(409,'请使用这个工作簿已绑定的飞书账号');
      const used=db.prepare('SELECT user_id FROM material_drive_identities WHERE open_id=? UNION SELECT user_id FROM material_base_readers WHERE open_id=?')
        .all(result.openId,result.openId).some(row=>row.user_id!==user);
      if (used) fail(409,'此飞书身份已绑定到另一个工作簿');
      db.prepare('INSERT OR IGNORE INTO material_drive_identities(user_id,open_id) VALUES(?,?)').run(user,result.openId);
      const expiresAt=Date.now()+Math.min(3600,Number(result.expiresIn)||1800)*1000;
      grants.set(key,{...result,user,expiresAt});
      res.json({state:'authorized',expiresAt});
    } catch (error) {driveFailure(error);}
    finally {waiting.delete(key);}
  });
  app.post(root+'/authorization/disconnect',(req,res)=>{
    const key=keyFor(req);
    pending.delete(key);
    grants.delete(key);
    res.json({ok:true});
  });

  function writeSnapshot(link,target,result) {
    if (!Array.isArray(result.files)) fail(502,'飞书没有返回完整清单');
    const old=new Map(filesFor.all(link.id,-1,0).map(row=>[row.file_key,row]));
    const next=new Map();
    for (const item of result.files) {
      const file=safeItem(item,target.url);
      if (file && !next.has(file.id)) next.set(file.id,file);
    }
    const counts={total:next.size,added:0,removed:0,changed:0,photos:0,video:0,audio:0,documents:0};
    const changes={added:[],removed:[],changed:[]};
    const remember=(kind,text)=>{
      counts[kind]++;
      if (changes[kind].length<12) changes[kind].push(text);
    };
    const upsert=db.prepare(`INSERT INTO material_drive_files VALUES(?,?,?,?,?,?,?,?,1)
      ON CONFLICT(link_id,file_key) DO UPDATE SET name=excluded.name,url=excluded.url,path=excluded.path,
      modified=excluded.modified,size=excluded.size,category=excluded.category,available=1`);
    const mark=db.prepare('UPDATE material_drive_files SET available=0 WHERE link_id=? AND file_key=?');
    const checkedAt=new Date().toISOString();
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const file of next.values()) {
        counts[file.category]++;
        const before=old.get(file.id);
        const afterPath=file.path+file.name;
        if (!before?.available) remember('added',afterPath);
        else if (before.name!==file.name||before.path!==file.path||before.modified!==file.modified||before.size!==file.size) {
          const beforePath=before.path+before.name;
          remember('changed',beforePath===afterPath?afterPath:beforePath+' → '+afterPath);
        }
        upsert.run(link.id,file.id,file.name,file.url,file.path,file.modified,file.size,file.category);
      }
      for (const before of old.values()) if (before.available&&!next.has(before.file_key)) {
        remember('removed',before.path+before.name);
        mark.run(link.id,before.file_key);
      }
      const encoded=JSON.stringify(counts);
      db.prepare('UPDATE material_drive_links SET checked_at=?,counts=? WHERE id=?').run(checkedAt,encoded,link.id);
      db.prepare('INSERT INTO material_drive_checks(link_id,checked_at,counts,changes) VALUES(?,?,?,?)').run(link.id,checkedAt,encoded,JSON.stringify(changes));
      db.prepare('DELETE FROM material_drive_checks WHERE link_id=? AND id NOT IN (SELECT id FROM material_drive_checks WHERE link_id=? ORDER BY id DESC LIMIT 20)').run(link.id,link.id);
      db.exec('COMMIT');
    } catch (error) {db.exec('ROLLBACK');throw error;}
    return publicLink(lookup.get(link.id,link.record_id),true);
  }

  const recordRoot='/api/materials/record/:recordId/drive-links';
  app.get(recordRoot,(req,res)=>{
    ownRecord(req.params.recordId,req.user.id);
    res.json({links:linksFor.all(req.params.recordId).map(row=>publicLink(row,true))});
  });
  app.get(recordRoot+'/:id',(req,res)=>{
    const record=ownRecord(req.params.recordId,req.user.id);
    const link=lookup.get(req.params.id,record.id);
    if (!link) fail(404,'找不到关联资料');
    const offset=Number(req.query.offset??0);
    if (!Number.isSafeInteger(offset)||offset<0||offset>10_000) fail(400,'清单位置无效');
    if (req.query.checkedAt!==link.checked_at) fail(409,'清单已更新，请重新打开');
    const page=filesFor.all(link.id,51,offset);
    res.json({files:page.slice(0,50).map(serialize),next:page.length>50?offset+50:null});
  });
  function prepareLink(url,label) {
    const target=targetOf(url);
    if (!target) fail(400,'请粘贴飞书云盘文件、文件夹或在线文档的原始链接');
    return {...target,label:typeof label==='string'&&label.trim().slice(0,100)||
      (target.type==='folder'?'飞书资料文件夹':'飞书文件')};
  }
  const existingLink = db.prepare('SELECT * FROM material_drive_links WHERE record_id=? AND kind=? AND token=?');
  const linkCount = db.prepare('SELECT count(*) AS n FROM material_drive_links WHERE record_id=?');
  const insertLink = db.prepare('INSERT INTO material_drive_links(id,record_id,kind,token,url,label) VALUES(?,?,?,?,?,?)');
  function checkLinkSpace(recordId,target) {
    const found=existingLink.get(recordId,target.type,target.token);
    if (!found && linkCount.get(recordId).n>=20) fail(400,'每条资料最多关联 20 个飞书来源');
    return found;
  }
  function addLink(recordId,target) {
    const found=checkLinkSpace(recordId,target);
    if (found) return {link:found,created:false};
    const id=randomUUID();
    insertLink.run(id,recordId,target.type,target.token,target.url,target.label);
    return {link:lookup.get(id,recordId),created:true};
  }
  app.post(recordRoot,(req,res)=>{
    const record=ownRecord(req.params.recordId,req.user.id);
    const {link,created}=addLink(record.id,prepareLink(req.body.url,req.body.label));
    res.status(created?201:200).json({link:publicLink(link,true)});
  });
  app.post(recordRoot+'/:id/check',async(req,res)=>{
    const user=req.user.id;
    const record=ownRecord(req.params.recordId,user);
    const key=keyFor(req);
    const grant=find(grants,key);
    if (!provider||!grant) fail(403,'请先完成飞书目录只读授权');
    const link=lookup.get(req.params.id,record.id);
    if (!link) fail(404,'找不到关联资料');
    if (active.has(link.id)||active.size>=3) fail(429,'目录正在核对，请稍候');
    active.add(link.id);
    try {
      const target={type:link.kind,token:link.token,url:link.url};
      const result=await provider.inspect(target,grant);
      if (find(grants,key)!==grant) fail(403,'授权已结束，请重新连接飞书');
      if (!lookup.get(link.id,record.id)) fail(404,'关联已移除');
      res.json({link:writeSnapshot(link,target,result)});
    } catch(error) {
      if (error.code==='expired') {
        grants.delete(key);
        fail(403,'飞书只读授权已过期，请重新授权');
      }
      driveFailure(error);
    } finally {active.delete(link.id);}
  });
  app.post(recordRoot+'/:id/remove',(req,res)=>{
    const record=ownRecord(req.params.recordId,req.user.id);
    db.prepare('DELETE FROM material_drive_links WHERE id=? AND record_id=?').run(req.params.id,record.id);
    res.json({ok:true});
  });

  function exportLinks(record) {
    const files=new Map();
    for (const source of linksFor.all(record)) {
      if (!source.checked_at) {
        files.set('source:'+source.id,{name:source.label,url:source.url,status:'待核对',size:null});
        continue;
      }
      if (source.kind==='folder') files.set('source:'+source.id,{name:source.label,url:source.url,status:'目录入口',size:null});
      for (const file of filesFor.all(source.id,-1,0)) {
        const prior=files.get(file.file_key);
        if (prior?.active) continue;
        files.set(file.file_key,{name:file.path+file.name,url:file.url,size:file.size,status:file.available?'上次核对可见':'上次核对已移除',active:Boolean(file.available)});
      }
    }
    return [...files.values()];
  }
  return {prepareLink,addLink,checkLinkSpace,exportLinks,close:()=>{clearInterval(cleanup);grants.clear();pending.clear();}};
}
