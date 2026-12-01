import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import ExcelJS from 'exceljs';
import {createApp} from '../server/app.mjs';
import {openStore} from '../server/store.mjs';

test('完整业务、认证、联动权限与真实Excel导出',async t=>{
  const dir=mkdtempSync(path.join(tmpdir(),'palm-work-test-'));
  const service=createApp({dataDir:dir,initialPassword:'Initial-test-12345',basePath:''});
  const server=service.app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
  const base='http://127.0.0.1:'+server.address().port;
  let cookie='';
  const request=async(route,{method='GET',body,auth=cookie,headers={}}={})=>{
    const r=await fetch(base+'/api/'+route,{method,headers:{...(body?{'Content-Type':'application/json'}:{}),...(auth?{Cookie:auth}:{}),...headers},body:body?JSON.stringify(body):undefined});
    const c=r.headers.get('set-cookie');if(c&&!headers.Authorization)cookie=c.split(';')[0];
    return {status:r.status,data:r.headers.get('content-type')?.includes('json')?await r.json():Buffer.from(await r.arrayBuffer()),headers:r.headers};
  };
  let id,tokenRead,tokenWrite;
  try{
    await t.test('未授权无法读取数据、导出或使用管理接口',async()=>{
      for(const route of ['v1/tasks','export?from=2026-01-01&to=2026-12-31','integration'])assert.equal((await request(route)).status,401);
      assert.equal((await request('login',{method:'POST',body:{password:'wrong'}})).status,401);
      assert.equal((await request('login',{method:'POST',body:{password:'Initial-test-12345'}})).status,200);
      assert.equal((await request('v1/tasks')).status,403);
      assert.equal((await request('password',{method:'POST',body:{current:'Initial-test-12345',password:'Private-new-12345'}})).status,200);
      assert.equal((await request('v1/tasks')).status,200);
    });
    await t.test('创建、逾期保留、未来事项不抢占今日、非法日期拒绝',async()=>{
      const r=await request('v1/tasks',{method:'POST',body:{title:'整理工作计划',planned_date:'2026-11-01',needs_report:true,report_to:'负责人',notes:'原始进展'}});assert.equal(r.status,201);id=r.data.task.id;
      await request('v1/tasks',{method:'POST',body:{title:'未来工作',planned_date:'2027-01-01'}});
      assert.equal((await request('v1/tasks?date=2026-11-17')).data.tasks.length,1);
      assert.equal((await request('v1/tasks',{method:'POST',body:{title:'不合法日期',planned_date:'2026-02-30'}})).status,400);
      assert.equal((await request('v1/tasks',{method:'POST',body:{title:'   '}})).status,400);
    });
    await t.test('版本冲突不覆盖，完成后转待汇报，再完成才归档',async()=>{
      const edit=await request('v1/tasks/'+id,{method:'PATCH',body:{version:1,notes:'新的进展'}});assert.equal(edit.data.task.version,2);
      assert.equal((await request('v1/tasks/'+id,{method:'PATCH',body:{version:1,notes:'旧的进展'}})).status,409);
      const r=await request('v1/tasks/'+id,{method:'PATCH',body:{version:2,action:'complete'}});assert.equal(r.data.task.kind,'report');assert.equal(r.data.task.status,'active');assert.ok(r.data.task.completed_at);
      const a=await request('v1/tasks/'+id,{method:'PATCH',body:{version:3,action:'complete'}});assert.equal(a.data.task.status,'archived');assert.ok(a.data.task.archived_at);
      assert.equal((await request('v1/tasks/'+id,{method:'PATCH',body:{version:4,action:'complete'}})).status,409);
    });
    await t.test('归档查询按北京时间，恢复汇报仍在待汇报模块',async()=>{
      const all=await request('v1/tasks?status=archived&basis=archived&from=2000-01-01&to=2099-01-01');assert.equal(all.data.tasks.length,1);
      const r=await request('v1/tasks/'+id,{method:'PATCH',body:{version:4,action:'restore'}});assert.equal(r.data.task.kind,'report');assert.equal(r.data.task.status,'active');assert.equal(r.data.task.archived_at,null);
    });
    await t.test('普通待办完成即归档，恢复后清除完成时间',async()=>{
      const r=await request('v1/tasks',{method:'POST',body:{title:'普通待办',planned_date:'2026-11-17'}}), task=r.data.task;
      const a=await request('v1/tasks/'+task.id,{method:'PATCH',body:{version:1,action:'complete'}});assert.equal(a.data.task.status,'archived');
      const b=await request('v1/tasks/'+task.id,{method:'PATCH',body:{version:2,action:'restore'}});assert.equal(b.data.task.completed_at,null);
    });
    await t.test('只读令牌拒绝修改、拒绝访问管理接口、支持幂等新增',async()=>{
      tokenRead=(await request('integration',{method:'POST',body:{scope:'read'}})).data.token;
      const headers={Authorization:'Bearer '+tokenRead};
      assert.equal((await request('v1/tasks',{headers,auth:''})).status,200);
      assert.equal((await request('v1/tasks',{method:'POST',body:{title:'不应创建'},headers,auth:''})).status,403);
      assert.equal((await request('integration',{headers,auth:''})).status,401);
      tokenWrite=(await request('integration',{method:'POST',body:{scope:'write'}})).data.token;
      assert.equal((await request('v1/tasks',{headers,auth:''})).status,401);
      const writeHeaders={Authorization:'Bearer '+tokenWrite},body={title:'来自掌心助理',source:'palm-assistant',external_id:'message-123',planned_date:'2026-11-17'};
      const first=await request('v1/tasks',{method:'POST',body,headers:writeHeaders,auth:''}),second=await request('v1/tasks',{method:'POST',body,headers:writeHeaders,auth:''});
      assert.equal(first.status,201);assert.equal(second.status,200);assert.equal(first.data.task.id,second.data.task.id);assert.equal(second.data.duplicate,true);
    });
    await t.test('变更游标可以增量同步，快照与最新事项对应',async()=>{
      const r=await request('v1/changes?after=0',{headers:{Authorization:'Bearer '+tokenWrite},auth:''});assert.ok(r.data.changes.length>=9);assert.ok(r.data.next>0);
      assert.equal((await request('v1/changes?after='+r.data.next)).data.changes.length,0);
    });
    await t.test('真实xlsx可读取、范围正确、字符串不被解析为Excel公式',async()=>{
      await request('v1/tasks',{method:'POST',body:{title:'=HYPERLINK("https://example.test")',planned_date:'2026-11-17',notes:'<img src=x onerror=alert(1)>'}});
      const r=await request('export?from=2026-11-17&to=2026-11-17&basis=planned&status=all');assert.equal(r.status,200);assert.match(r.headers.get('content-type'),/spreadsheetml/);
      const wb=new ExcelJS.Workbook();await wb.xlsx.load(r.data);const rows=wb.getWorksheet('工作记录');assert.equal(rows.rowCount,4);assert.equal(rows.getCell('A2').type,ExcelJS.ValueType.String);
      assert.ok(rows.getColumn('A').values.some(v=>typeof v==='string'&&v.startsWith('=HYPERLINK')));
      assert.equal((await request('export?from=2026-11-18&to=2026-11-17')).status,400);
    });
    await t.test('搜索不区分英文大小写，静态资源支持ETag缓存而API保持no-store',async()=>{
      await request('v1/tasks',{method:'POST',body:{title:'整理PDF归档材料',planned_date:'2026-11-18'}});
      const found=await request('v1/tasks?q=pdf');
      assert.ok(found.data.tasks.some(x=>x.title==='整理PDF归档材料'));
      const health=await fetch(base+'/api/health');
      assert.equal(health.headers.get('cache-control'),'no-store');
      const asset=await fetch(base+'/workbook.css');
      assert.equal(asset.status,200);
      assert.equal(asset.headers.get('cache-control'),'no-cache');
      const etag=asset.headers.get('etag');assert.ok(etag);
      const revalidated=await fetch(base+'/workbook.css',{headers:{'If-None-Match':etag,'Cache-Control':'max-age=0'}});
      assert.equal(revalidated.status,304);
    });
    await t.test('拒绝跨站修改，撤销令牌与退出登录生效',async()=>{
      assert.equal((await request('v1/tasks',{method:'POST',body:{title:'跨站'},headers:{Origin:'https://evil.example'}})).status,403);
      await request('integration/revoke',{method:'POST',body:{}});
      assert.equal((await request('v1/tasks',{auth:'',headers:{Authorization:'Bearer '+tokenWrite}})).status,401);
      const oldCookie=cookie;await request('logout',{method:'POST',body:{}});assert.equal((await request('v1/tasks',{auth:oldCookie})).status,401);
    });
  } finally {await new Promise(r=>server.close(r));service.close();}
  await t.test('数据库重新打开仍保留记录',()=>{const store=openStore(dir);try{assert.equal(store.get(id,'legacy-owner').title,'整理工作计划');assert.equal(store.get(id,'legacy-owner').notes,'新的进展');}finally{store.close();rmSync(dir,{recursive:true,force:true});}});
});
