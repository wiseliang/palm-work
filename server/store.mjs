import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const today = () => new Intl.DateTimeFormat('en-CA', {timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
export function date(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0,10) !== value) fail(400,'请选择有效日期');
  return value;
}
export function fail(status, message) { throw Object.assign(new Error(message), {status}); }
const text = (v, max, required=false) => {
  if (typeof v !== 'string' || v.trim().length > max || (required && !v.trim())) fail(400,`文字不能为空或超过${max}字`);
  return v.trim();
};
export function openStore(dir) {
  mkdirSync(dir,{recursive:true,mode:0o700}); chmodSync(dir,0o700);
  const db = new DatabaseSync(path.join(dir,'work.db'));
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions(hash TEXT PRIMARY KEY,expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS integrations(hash TEXT PRIMARY KEY,scope TEXT NOT NULL,created TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY,title TEXT NOT NULL,notes TEXT NOT NULL,planned_date TEXT NOT NULL,
      kind TEXT NOT NULL,needs_report INTEGER NOT NULL,report_to TEXT NOT NULL,priority TEXT NOT NULL,status TEXT NOT NULL,
      created_at TEXT NOT NULL,updated_at TEXT NOT NULL,completed_at TEXT,archived_at TEXT,source TEXT NOT NULL,external_id TEXT,
      version INTEGER NOT NULL DEFAULT 1,UNIQUE(source,external_id));
    CREATE TABLE IF NOT EXISTS changes(seq INTEGER PRIMARY KEY AUTOINCREMENT,task_id TEXT NOT NULL,at TEXT NOT NULL,action TEXT NOT NULL,snapshot TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS tasks_date ON tasks(status,planned_date);`);
  // Migrate the private single-account database atomically. Existing IDs, versions,
  // sessions, tokens and history stay attached to the original owner.
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY,username TEXT NOT NULL,username_key TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL,password_hash TEXT NOT NULL,must_change INTEGER NOT NULL DEFAULT 0,recovery_hash TEXT,created_at TEXT NOT NULL);`);
    const legacyPassword=db.prepare("SELECT value FROM settings WHERE key='password'").get()?.value;
    if(legacyPassword&&!db.prepare("SELECT id FROM users WHERE id='legacy-owner'").get())
      db.prepare('INSERT INTO users VALUES(?,?,?,?,?,?,?,?)').run('legacy-owner','owner','owner','原工作簿账号',legacyPassword,db.prepare("SELECT value FROM settings WHERE key='must_change'").get()?.value==='1'?1:0,null,new Date().toISOString());
    for(const table of ['sessions','integrations','changes']){
      if(!db.prepare(`PRAGMA table_info(${table})`).all().some(c=>c.name==='user_id'))db.exec(`ALTER TABLE ${table} ADD COLUMN user_id TEXT NOT NULL DEFAULT 'legacy-owner';`);
    }
    if(!db.prepare('PRAGMA table_info(tasks)').all().some(c=>c.name==='user_id')){
      db.exec(`DROP INDEX IF EXISTS tasks_date;
        ALTER TABLE tasks RENAME TO tasks_single_account;
        CREATE TABLE tasks(id TEXT PRIMARY KEY,title TEXT NOT NULL,notes TEXT NOT NULL,planned_date TEXT NOT NULL,
          kind TEXT NOT NULL,needs_report INTEGER NOT NULL,report_to TEXT NOT NULL,priority TEXT NOT NULL,status TEXT NOT NULL,
          created_at TEXT NOT NULL,updated_at TEXT NOT NULL,completed_at TEXT,archived_at TEXT,source TEXT NOT NULL,external_id TEXT,
          version INTEGER NOT NULL DEFAULT 1,user_id TEXT NOT NULL,UNIQUE(user_id,source,external_id));
        INSERT INTO tasks SELECT *, 'legacy-owner' FROM tasks_single_account;
        DROP TABLE tasks_single_account;`);
    }
    db.exec(`CREATE INDEX IF NOT EXISTS tasks_user_date ON tasks(user_id,status,planned_date);
      CREATE INDEX IF NOT EXISTS changes_user_seq ON changes(user_id,seq);
      CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
      CREATE INDEX IF NOT EXISTS integrations_user ON integrations(user_id);`);
    db.prepare("DELETE FROM settings WHERE key IN ('password','must_change')").run();
    db.exec('PRAGMA user_version=2; COMMIT');
  }catch(e){db.exec('ROLLBACK');db.close();throw e;}
  chmodSync(path.join(dir,'work.db'),0o600);
  const setting = (key,value) => value===undefined ? db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value : db.prepare('INSERT OR REPLACE INTO settings VALUES(?,?)').run(key,value);
  const requireUser = id => {if(typeof id!=='string'||!id)fail(401,'请先登录');return id;};
  const present = t => {if(!t)return null;const {user_id,...fields}=t;return {...fields,needs_report:!!t.needs_report};};
  const find = (id,userId) => present(db.prepare('SELECT * FROM tasks WHERE id=? AND user_id=?').get(id,requireUser(userId)));
  const get = (id,userId) => {
    const task=find(id,userId);
    if(!task||task.status==='deleted')fail(404,'事项不存在');
    return task;
  };
  const change = (id,action,userId) => db.prepare('INSERT INTO changes(task_id,at,action,snapshot,user_id) VALUES(?,?,?,?,?)').run(id,new Date().toISOString(),action,JSON.stringify(find(id,userId)),userId);
  const transaction = fn => { db.exec('BEGIN IMMEDIATE'); try {const out=fn();db.exec('COMMIT');return out;}catch(e){db.exec('ROLLBACK');throw e;} };
  function create(input,userId) {
    requireUser(userId);
    const title=text(input.title,200,true),notes=text(input.notes??'',10000),planned_date=date(input.planned_date??today());
    const kind=input.kind??'todo', priority=input.priority??'normal';
    if(!['todo','report'].includes(kind)||!['normal','high'].includes(priority)) fail(400,'事项类型或优先级无效');
    if(input.needs_report!==undefined && typeof input.needs_report!=='boolean') fail(400,'需要汇报必须是布尔值');
    const report_to=text(input.report_to??'',200),source=text(input.source??'app',100,true),external_id=input.external_id==null?null:text(input.external_id,200,true);
    if(external_id){const existing=db.prepare('SELECT * FROM tasks WHERE user_id=? AND source=? AND external_id=?').get(userId,source,external_id);if(existing)return {task:present(existing),duplicate:true};}
    const id=randomUUID(),now=new Date().toISOString();
    db.prepare(`INSERT INTO tasks VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?)`).run(id,title,notes,planned_date,kind,input.needs_report?1:0,report_to,priority,'active',now,now,null,null,source,external_id,userId);
    change(id,'created',userId);
    return {task:get(id,userId),duplicate:false};
  }
  function createMany(inputs,userId) {
    return transaction(()=>inputs.map(input=>{
      const result=create(input,userId);
      if (result.task.status==='deleted') fail(409,'已有对应事项被删除，请取消选择该条后重试');
      return result;
    }));
  }
  function update(id,input,userId){return transaction(()=>{
    const old=get(id,userId); if(!Number.isInteger(input.version)||input.version!==old.version)fail(409,'事项已在其他地方更新，请刷新后重试');
    const action=input.action??'edit';let patch={}; const now=new Date().toISOString();
    if(action==='edit'){
      if(old.status!=='active')fail(409,'请先恢复归档事项再编辑');
      for(const key of ['title','notes','report_to'])if(input[key]!==undefined)patch[key]=text(input[key],key==='notes'?10000:200,key==='title');
      if(input.planned_date!==undefined)patch.planned_date=date(input.planned_date);
      if(input.priority!==undefined){if(!['normal','high'].includes(input.priority))fail(400,'优先级无效');patch.priority=input.priority;}
      if(input.needs_report!==undefined){if(typeof input.needs_report!=='boolean')fail(400,'需要汇报必须是布尔值');patch.needs_report=input.needs_report?1:0;}
    }else if(action==='complete'){
      if(old.status!=='active')fail(409,'此事项已经归档');
      patch=old.kind==='todo'&&old.needs_report?{kind:'report',completed_at:now}:{status:'archived',completed_at:old.completed_at??now,archived_at:now};
    }else if(action==='restore'){
      if(old.status!=='archived')fail(409,'此事项未归档');
      patch={status:'active',archived_at:null};
      // A completed report stays a report when restored; a plain todo is unfinished again.
      if(old.kind==='todo')patch.completed_at=null;
    }else if(action==='delete'){
      if(old.status!=='active'||old.kind!=='todo')fail(409,'只能删除尚未完成的待办');
      patch={status:'deleted'};
      const materials=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='material_records'").get();
      if(materials)db.prepare('UPDATE material_records SET task_id=NULL,version=version+1,updated_at=? WHERE user_id=? AND task_id=?').run(now,userId,id);
    }else fail(400,'操作无效');
    patch.updated_at=now;patch.version=old.version+1;
    const keys=Object.keys(patch);db.prepare(`UPDATE tasks SET ${keys.map(k=>k+'=?').join(',')} WHERE id=?`).run(...keys.map(k=>patch[k]),id);
    change(id,action,userId);return find(id,userId);
  });}
  function list(query={},userId) {
    const state=query.status??'active';if(!['active','archived','all'].includes(state))fail(400,'状态无效');
    let sql='SELECT * FROM tasks WHERE user_id=?',args=[requireUser(userId)];
    if(state==='all')sql+=" AND status<>'deleted'";
    else{sql+=' AND status=?';args.push(state);}
    if(query.date){sql+=' AND planned_date<=?';args.push(date(query.date));}
    const basis=query.basis??'planned';if(!['planned','archived'].includes(basis))fail(400,'日期口径无效');
    const column=basis==='planned'?'planned_date':"substr(datetime(archived_at,'+8 hours'),1,10)";
    if(query.from){sql+=` AND ${column}>=?`;args.push(date(query.from));}
    if(query.to){sql+=` AND ${column}<=?`;args.push(date(query.to));}
    if(query.from&&query.to&&query.from>query.to)fail(400,'开始日期不能晚于结束日期');
    if(query.kind){if(!['todo','report'].includes(query.kind))fail(400,'模块无效');sql+=' AND kind=?';args.push(query.kind);}
    if(query.q){if(typeof query.q!=='string'||query.q.length>200)fail(400,'搜索内容过长');sql+=' AND (instr(lower(title),lower(?))>0 OR instr(lower(notes),lower(?))>0 OR instr(lower(report_to),lower(?))>0)';args.push(query.q,query.q,query.q);}
    if(basis==='archived')sql+=' ORDER BY archived_at DESC,created_at DESC';
    else sql+=" ORDER BY planned_date ASC,CASE priority WHEN 'high' THEN 0 ELSE 1 END,created_at DESC";
    return db.prepare(sql).all(...args).map(present);
  }
  return {db,setting,create:(input,userId)=>transaction(()=>create(input,userId)),createMany,get,update,list,close:()=>db.close()};
}
