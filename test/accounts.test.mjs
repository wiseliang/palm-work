import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createHash,scryptSync} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import ExcelJS from 'exceljs';
import {createApp} from '../server/app.mjs';

const hash=s=>createHash('sha256').update(s).digest('hex');
async function start(dir){const service=createApp({dataDir:dir,initialPassword:'Initial-owner-12345',basePath:''});const server=service.app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));return {service,base:'http://127.0.0.1:'+server.address().port,close:async()=>{await new Promise(r=>server.close(r));service.close();}};}
function client(base){let cookie='';return {get cookie(){return cookie;},async request(route,body,options={}){
  const response=await fetch(base+'/api/'+route,{method:options.method??(body?'POST':'GET'),headers:{...(body?{'Content-Type':'application/json'}:{}),Cookie:options.cookie??cookie,...options.headers},body:body?JSON.stringify(body):undefined});
  if(response.headers.get('set-cookie'))cookie=response.headers.get('set-cookie').split(';')[0];
  return {status:response.status,data:response.headers.get('content-type')?.includes('json')?await response.json():Buffer.from(await response.arrayBuffer())};
}};}

test('多账号注册、隔离、恢复与授权撤销',async t=>{
  const dir=mkdtempSync(path.join(tmpdir(),'pw-accounts-')),instance=await start(dir),a=client(instance.base),b=client(instance.base),otherA=client(instance.base);
  let userA,userB,codeA,codeB,taskA,taskB,tokenA,tokenB;
  const register=(c,username)=>c.request('register',{username,displayName:username==='alice'?'小林':'小周',password:'12345678',passwordConfirm:'12345678'});
  try{
    await t.test('注册验证、成功自动登录、只返回公开身份字段',async()=>{
      assert.equal((await a.request('register',{username:'../invalid',password:'short',passwordConfirm:'short'})).status,400);
      assert.equal((await a.request('register',{username:'alice',password:'12345678',passwordConfirm:'different-pass'})).status,400);
      const result=await register(a,'alice');assert.equal(result.status,201);userA=result.data.user;codeA=result.data.recoveryCode;assert.ok(codeA.length>=32);assert.deepEqual(Object.keys(userA).sort(),['displayName','id','username']);
      assert.equal((await a.request('session')).data.user.username,'alice');
      assert.equal((await register(a,'ALICE')).status,409);
      const resultB=await register(b,'bob');assert.equal(resultB.status,201);userB=resultB.data.user;codeB=resultB.data.recoveryCode;
      assert.notEqual(userA.id,userB.id);
      const user=instance.service.store.db.prepare('SELECT * FROM users WHERE id=?').get(userA.id);assert.notEqual(user.password_hash,'12345678');assert.notEqual(user.recovery_hash,codeA);assert.equal(user.recovery_hash,hash(codeA));
    });
    await t.test('同名来源外部ID可跨账号独立新增，客户端伪造owner字段不起作用',async()=>{
      const input={title:'我的私人工作',source:'palm-assistant',external_id:'same-message',planned_date:'2026-11-18',user_id:userB.id};
      const ra=await a.request('v1/tasks',input),rb=await b.request('v1/tasks',{...input,title:'另一位的私人工作'});
      assert.equal(ra.status,201);assert.equal(rb.status,201);taskA=ra.data.task;taskB=rb.data.task;assert.notEqual(taskA.id,taskB.id);
      assert.deepEqual((await a.request('v1/tasks')).data.tasks.map(t=>t.id),[taskA.id]);assert.deepEqual((await b.request('v1/tasks')).data.tasks.map(t=>t.id),[taskB.id]);
      assert.equal((await b.request('v1/tasks/'+taskA.id)).status,404);
      assert.equal((await b.request('v1/tasks/'+taskA.id,{version:1,action:'complete'},{method:'PATCH'})).status,404);
      assert.equal((await b.request('v1/tasks/'+taskA.id,{version:1,action:'restore'},{method:'PATCH'})).status,404);
    });
    await t.test('导出与变更游标仅包含本账号',async()=>{
      const changes=(await b.request('v1/changes?after=0')).data.changes;assert.deepEqual(changes.map(c=>c.task_id),[taskB.id]);assert.ok(!JSON.stringify(changes).includes(taskA.id));
      const result=await b.request('export?from=2026-11-18&to=2026-11-18&status=all');assert.equal(result.status,200);
      const wb=new ExcelJS.Workbook();await wb.xlsx.load(result.data);const sheet=wb.getWorksheet('工作记录');assert.equal(sheet.rowCount,2);assert.equal(sheet.getCell('A2').value,'另一位的私人工作');
    });
    await t.test('联动令牌只作用于本账号，生成/撤销互不影响',async()=>{
      tokenA=(await a.request('integration',{scope:'write'})).data.token;tokenB=(await b.request('integration',{scope:'read'})).data.token;
      const c=client(instance.base);const result=await c.request('v1/tasks',null,{headers:{Authorization:'Bearer '+tokenA}});assert.deepEqual(result.data.tasks.map(t=>t.id),[taskA.id]);
      assert.equal((await c.request('v1/tasks/'+taskB.id,null,{headers:{Authorization:'Bearer '+tokenA}})).status,404);
      await b.request('integration/revoke',{});assert.equal((await c.request('v1/tasks',null,{headers:{Authorization:'Bearer '+tokenA}})).status,200);
      tokenB=(await b.request('integration',{scope:'read'})).data.token;
    });
    await t.test('账号密码登录支持大小写归一化，错误提示不泄露账号存在性',async()=>{
      assert.equal((await otherA.request('login',{username:'ALICE',password:'12345678'})).status,200);
      const bad=await otherA.request('login',{username:'alice',password:'wrong'}),missing=await otherA.request('login',{username:'missing',password:'wrong'});assert.equal(bad.status,401);assert.equal(bad.data.error,missing.data.error);
    });
    await t.test('密码修改撤销本账号其他设备与令牌，保留其他账号',async()=>{
      assert.equal((await a.request('password',{current:'12345678',password:'1234567'})).status,400);
      const result=await a.request('password',{current:'12345678',password:'12345679'});assert.equal(result.status,200);codeA=result.data.recoveryCode;
      assert.equal((await otherA.request('v1/tasks')).status,401);
      const c=client(instance.base);assert.equal((await c.request('v1/tasks',null,{headers:{Authorization:'Bearer '+tokenA}})).status,401);
      assert.equal((await b.request('v1/tasks')).status,200);assert.equal((await c.request('v1/tasks',null,{headers:{Authorization:'Bearer '+tokenB}})).status,200);
      assert.equal((await a.request('v1/tasks')).status,200);
    });
    await t.test('恢复码找回、旧码失效、再次生成新码，其他账号不受影响',async()=>{
      const recovery=client(instance.base);const body={username:'alice',password:'12345680',passwordConfirm:'12345680'};
      assert.equal((await recovery.request('recover',{...body,recoveryCode:codeB})).status,400);
      const result=await recovery.request('recover',{...body,recoveryCode:codeA});assert.equal(result.status,200);assert.notEqual(result.data.recoveryCode,codeA);
      assert.equal((await recovery.request('recover',{...body,recoveryCode:codeA})).status,400);
      assert.equal((await a.request('v1/tasks')).status,401);assert.equal((await recovery.request('v1/tasks')).data.tasks[0].id,taskA.id);assert.equal((await b.request('v1/tasks')).status,200);
      assert.equal((await otherA.request('login',{username:'alice',password:'12345679'})).status,401);
      assert.equal((await otherA.request('login',{username:'alice',password:'12345680'})).status,200);
    });
    await t.test('登录失败和注册请求受限流保护',async()=>{
      const c=client(instance.base);for(let i=0;i<8;i++)assert.equal((await c.request('login',{username:'limited',password:'wrong'})).status,401);
      assert.equal((await c.request('login',{username:'limited',password:'wrong'})).status,429);
      assert.equal((await register(c,'extra_user')).status,429);
    });
  }finally{await instance.close();rmSync(dir,{recursive:true,force:true});}
});

test('并发账号操作保留冲突响应及凭据撤销规则',async()=>{
  const dir=mkdtempSync(path.join(tmpdir(),'pw-account-races-'));
  const instance=await start(dir);
  const device=()=>client(instance.base);
  const username='concurrent_user';
  const initial='Concurrent-pass-1';
  const passwordBody=password=>({username,password,passwordConfirm:password});
  const statuses=responses=>responses.map(response=>response.status).sort((a,b)=>a-b);
  try {
    const registrations=await Promise.all([device(),device()].map(c=>c.request('register',passwordBody(initial))));
    assert.deepEqual(statuses(registrations),[201,409]);
    const originalRecovery=registrations.find(response=>response.status===201).data.recoveryCode;

    const recoveredPassword='Concurrent-pass-2';
    const recovering=[device(),device()];
    const oldLogin=device();
    const [first,second,login]=await Promise.all([
      ...recovering.map(c=>c.request('recover',{...passwordBody(recoveredPassword),recoveryCode:originalRecovery})),
      oldLogin.request('login',{username,password:initial})
    ]);
    assert.deepEqual(statuses([first,second]),[200,400]);
    assert.ok([200,401].includes(login.status));
    assert.equal((await oldLogin.request('session')).data.authenticated,false);
    const recoveryWinner=recovering[first.status===200?0:1];

    const changing=device();
    assert.equal((await changing.request('login',{username,password:recoveredPassword})).status,200);
    const newPasswords=['Concurrent-pass-3','Concurrent-pass-4'];
    const changes=await Promise.all([recoveryWinner,changing].map((c,index)=>c.request('password',{
      current:recoveredPassword,password:newPasswords[index]
    })));
    assert.deepEqual(statuses(changes),[200,401]);
    const accepted=changes.findIndex(response=>response.status===200);
    assert.equal((await device().request('login',{username,password:newPasswords[accepted]})).status,200);
    assert.equal((await device().request('login',{username,password:newPasswords[1-accepted]})).status,401);
  }finally{
    await instance.close();
    rmSync(dir,{recursive:true,force:true});
  }
});

test('v1真实结构迁移保留原密码、会话、令牌、事项及历史，重复启动不重复迁移',async()=>{
  const dir=mkdtempSync(path.join(tmpdir(),'pw-migrate-')),db=new DatabaseSync(path.join(dir,'work.db'));
  const saved='salt:'+scryptSync('Existing-owner-12345','salt',64).toString('hex'),snapshot={id:'old-task',title:'原来的工作',needs_report:false};
  db.exec(`CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
    CREATE TABLE sessions(hash TEXT PRIMARY KEY,expires INTEGER NOT NULL);
    CREATE TABLE integrations(hash TEXT PRIMARY KEY,scope TEXT NOT NULL,created TEXT NOT NULL);
    CREATE TABLE changes(seq INTEGER PRIMARY KEY AUTOINCREMENT,task_id TEXT NOT NULL,at TEXT NOT NULL,action TEXT NOT NULL,snapshot TEXT NOT NULL);
    CREATE TABLE tasks(id TEXT PRIMARY KEY,title TEXT NOT NULL,notes TEXT NOT NULL,planned_date TEXT NOT NULL,kind TEXT NOT NULL,needs_report INTEGER NOT NULL,report_to TEXT NOT NULL,priority TEXT NOT NULL,status TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,completed_at TEXT,archived_at TEXT,source TEXT NOT NULL,external_id TEXT,version INTEGER NOT NULL DEFAULT 1,UNIQUE(source,external_id));`);
  db.prepare('INSERT INTO settings VALUES(?,?)').run('password',saved);db.prepare('INSERT INTO settings VALUES(?,?)').run('must_change','0');
  db.prepare('INSERT INTO sessions VALUES(?,?)').run(hash('old-session'),Date.now()+600000);db.prepare('INSERT INTO integrations VALUES(?,?,?)').run(hash('old-token'),'read',new Date().toISOString());
  db.prepare('INSERT INTO tasks VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run('old-task','原来的工作','保留备注','2026-11-01','todo',0,'','normal','active','2026-11-01T01:00:00Z','2026-11-01T01:00:00Z',null,null,'app','original-id',7);
  db.prepare('INSERT INTO changes(task_id,at,action,snapshot) VALUES(?,?,?,?)').run('old-task','2026-11-01T01:00:00Z','created',JSON.stringify(snapshot));db.close();
  try{for(let i=0;i<2;i++){
    const instance=await start(dir),c=client(instance.base);try{
      const tasks=await c.request('v1/tasks',null,{cookie:'palm_work_session=old-session'});assert.equal(tasks.status,200);assert.equal(tasks.data.tasks[0].version,7);assert.equal(tasks.data.tasks[0].notes,'保留备注');
      assert.equal((await c.request('v1/tasks',null,{headers:{Authorization:'Bearer old-token'}})).status,200);
      assert.equal((await c.request('login',{username:'owner',password:'Existing-owner-12345'})).status,200);
      assert.equal((await c.request('v1/changes')).data.changes[0].snapshot.title,'原来的工作');assert.equal(instance.service.store.db.prepare('SELECT COUNT(*) AS n FROM users').get().n,1);
    }finally{await instance.close();}
  }}finally{rmSync(dir,{recursive:true,force:true});}
});
