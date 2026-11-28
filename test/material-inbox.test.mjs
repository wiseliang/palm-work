import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createApp } from '../server/app.mjs';
import { today } from '../server/store.mjs';

test('资料收件箱保留原件，批量整理原子提交，未整理条目仅原账号可见', async () => {
  const dir=mkdtempSync(join(tmpdir(),'palm-inbox-test-'));
  const service=createApp({dataDir:dir,basePath:'',initialPassword:'initial-inbox-fixture'});
  const server=service.app.listen(0,'127.0.0.1');
  await new Promise(resolve=>server.once('listening',resolve));
  const root='http://127.0.0.1:'+server.address().port+'/api/';
  async function client(username) {
    const password='inbox-fixture-2026';
    const response=await fetch(root+'register',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({username,password,passwordConfirm:password})});
    assert.equal(response.status,201);
    const cookie=response.headers.get('set-cookie').split(';')[0];
    return async (route,method='GET',data,authorization)=>{
      const form=data instanceof FormData;
      return fetch(root+route,{method,headers:{cookie,...(data&&!form?{'Content-Type':'application/json'}:{}),...(authorization?{Authorization:authorization}:{})},
        body:form?data:data&&JSON.stringify(data)});
    };
  }
  const day=today();
  try {
    const owner=await client('inbox_owner');
    const other=await client('inbox_other');
    const {code}=await (await owner('work-partners/invite','POST',{})).json();
    await other('work-partners/join','POST',{code});
    const {links:[pair]}=await (await owner('work-partners')).json();
    await owner('work-partners/'+pair.id+'/approve','POST',{});
    const upload=async (title,link,text)=>{
      const form=new FormData();
      form.set('metadata',JSON.stringify({title,occurred:day,inbox:true,outcome:'示例原件',...(link?{drive_url:link}:{})}));
      if (text) form.set('files',new Blob([text],{type:'text/plain'}),'巡检记录.txt');
      const result=await owner('materials/upload','POST',form);
      assert.equal(result.status,201);
      return (await result.json()).record;
    };
    const file=await upload('巡检附件',null,'设备巡检原始文本');
    const link=await upload('飞书资料','https://demo.feishu.cn/drive/folder/NotebookFixture2026');
    const box=await (await owner('materials/inbox')).json();
    assert.equal(box.total,2);
    assert.equal(box.records.find(record=>record.id===file.id).files.count,1);
    assert.equal(box.records.find(record=>record.id===link.id).links,1);
    assert.equal((await (await other('materials/inbox')).json()).total,0);
    assert.equal((await (await owner('materials')).json()).total,0);
    assert.equal((await owner('v1/review/'+file.id)).status,404);
    assert.equal((await other('materials/record/'+file.id)).status,404);
    const peer='work-partners/'+pair.id;
    assert.equal((await (await other(peer+'/dashboard?from='+day+'&to='+day)).json()).totals.materials,0);
    assert.equal((await (await other('work-partners/notice')).json()).event,null);
    const items=box.records.map(({id,tag})=>({id,tag}));
    const path='materials/inbox/organize';
    assert.equal((await other(path,'POST',{items,project:'设备维护'})).status,404);
    const stale=[items[0],{...items[1],tag:'outdated'}];
    assert.equal((await owner(path,'POST',{items:stale,project:'设备维护'})).status,409);
    assert.equal((await (await owner('materials/inbox')).json()).total,2);
    const organized=await owner(path,'POST',{items,project:'设备维护',occurred:day});
    assert.deepEqual(await organized.json(),{organized:2});
    assert.equal((await (await owner('materials/inbox')).json()).total,0);
    const {records}=await (await owner('materials?project='+encodeURIComponent('设备维护'))).json();
    assert.equal(records.length,2);
    assert.equal(records.find(record=>record.id===file.id).files[0].id,file.files[0].id);
    assert.equal(await (await owner('materials/files/'+file.files[0].id)).text(),'设备巡检原始文本');
    assert.equal((await (await other(peer+'/dashboard?from='+day+'&to='+day)).json()).totals.materials,2);
    assert.equal((await (await other('work-partners/notice')).json()).event.partner,pair.id);
  } finally {
    await new Promise(resolve=>server.close(resolve));
    service.close();
    rmSync(dir,{recursive:true,force:true});
  }
});
