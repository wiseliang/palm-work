import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createApp } from '../server/app.mjs';

test('文字稿转换保留出处，亲密号由双方确认且解绑立即收回', async () => {
  const dir=mkdtempSync(join(tmpdir(),'palm-collaboration-'));
  const service=createApp({dataDir:dir,basePath:'',publicUrl:'https://workbook.example.test/',initialPassword:'initial-collaboration-2026'});
  const server=service.app.listen(0,'127.0.0.1');
  await new Promise(resolve=>server.once('listening',resolve));
  const root='http://127.0.0.1:'+server.address().port+'/api/';
  async function register(username) {
    const response=await fetch(root+'register',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({username,password:'collaboration-fixture-2026',passwordConfirm:'collaboration-fixture-2026'})});
    assert.equal(response.status,201);
    const cookie=response.headers.get('set-cookie').split(';')[0];
    const {user}=await response.json();
    return {
      user,
      request(route,options={}) {
        const {body,method='GET',headers={}}=options;
        return fetch(root+route,{method,headers:{cookie,...headers,...(body&&!(body instanceof FormData)?{'Content-Type':'application/json'}:{})},
          body:body instanceof FormData ? body : body&&JSON.stringify(body)});
      }
    };
  }
  const request=(client,route,body={},method='POST')=>client.request(route,{method,body});
  try {
    const owner=await register('fixture_owner'), guest=await register('fixture_guest'), outsider=await register('fixture_other');
    const day='2026-11-27';
    const text='班组会议纪要\n设备检查完成，周五复核现场。';
    const form=new FormData();
    form.set('metadata',JSON.stringify({title:'会议记录样本',project:'设备维护',occurred:day,outcome:'记录整改情况'}));
    form.set('files',new Blob([text],{type:'text/plain'}),'会议文字稿.txt');
    const saved=await request(owner,'materials/upload',form);
    assert.equal(saved.status,201);
    const {record}=await saved.json();
    const route='materials/files/'+record.files[0].id+'/recognition';
    assert.equal((await guest.request(route)).status,404);
    let manuscript;
    for(let retries=0;retries<35;retries++){
      const response=await owner.request(route);
      assert.equal(response.status,200);
      manuscript=await response.json();
      if(manuscript.state==='ready')break;
      await new Promise(resolve=>setTimeout(resolve,400));
    }
    assert.equal(manuscript.title,'班组会议纪要');
    assert.equal(manuscript.text,text);
    const word=await owner.request(route+'/document');
    assert.equal(word.status,200);
    assert.match(word.headers.get('content-type'),/wordprocessingml/);
    assert.equal(Buffer.from(await word.arrayBuffer()).subarray(0,2).toString(),'PK');
    const taskInput={title:manuscript.title,notes:manuscript.text,planned_date:day};
    const converted=await request(owner,route+'/task',taskInput);
    assert.equal(converted.status,201);
    const {task}=await converted.json();
    assert.equal(task.source,'ocr');
    assert.equal(task.external_id,record.files[0].id);
    assert.equal((await request(owner,route+'/task',taskInput)).status,200);
    assert.equal((await owner.request('v1/tasks/'+task.id)).status,200);
    assert.equal((await guest.request('v1/tasks/'+task.id)).status,404);

    const edited='校对后的正文。　检查结果已更新。';
    const draftWord=await request(owner,route+'/document',{title:'校对主题',text:edited});
    assert.equal(draftWord.status,201);
    const {id:wordId}=await draftWord.json();
    const wordRoute=route+'/document?draft='+wordId;
    assert.equal((await guest.request(wordRoute)).status,404);
    const wordContent=await owner.request(wordRoute);
    assert.equal(wordContent.status,200);
    assert.match(decodeURIComponent(wordContent.headers.get('content-disposition')),/校对稿/);
    const taskBatch=[
      {key:'a'.repeat(64),title:'复核台账',date:day,notes:'现场记录'},
      {key:'b'.repeat(64),title:'补发纪要',date:day,notes:'通知班组'}
    ];
    assert.equal((await request(owner,route+'/tasks',{items:[taskBatch[0],{...taskBatch[1],date:'invalid'}]})).status,400);
    assert.equal((await (await owner.request('v1/tasks')).json()).tasks.length,1);
    const batch=await request(owner,route+'/tasks',{items:taskBatch});
    assert.equal(batch.status,201);
    assert.deepEqual((await batch.json()).saved.map(row=>row.task.title),['复核台账','补发纪要']);
    assert.equal((await request(owner,route+'/tasks',{items:taskBatch})).status,200);
    assert.equal((await request(guest,route+'/tasks',{items:taskBatch})).status,404);

    const {token}=await (await request(owner,'integration',{scope:'write'})).json();
    const invite=await request(owner,'work-partners/invite');
    assert.equal(invite.status,201);
    const {code}=await invite.json();
    const links=async client=>(await (await client.request('work-partners')).json()).links;
    const [{id}]=await links(owner);
    const shared='work-partners/'+id+'/work?from='+day+'&to='+day;
    assert.equal((await owner.request(shared,{headers:{Authorization:'Bearer '+token}})).status,401);
    assert.equal((await owner.request(shared)).status,404);
    assert.equal((await request(owner,'work-partners/join',{code})).status,409);
    assert.equal((await request(guest,'work-partners/join',{code})).status,200);
    assert.equal((await request(outsider,'work-partners/join',{code})).status,404);
    assert.equal((await guest.request(shared)).status,404);
    assert.equal((await request(guest,'work-partners/'+id+'/approve')).status,409);
    assert.equal((await request(outsider,'work-partners/'+id+'/approve')).status,404);
    assert.equal((await request(owner,'work-partners/'+id+'/approve')).status,200);
    assert.equal((await outsider.request(shared)).status,404);
    const ownerWork=(await (await guest.request(shared)).json()).rows;
    assert.ok(ownerWork.some(row=>row.title===manuscript.title&&row.notes===text));
    assert.equal(ownerWork.length,3);
    const home=async(client)=>(await (await client.request('work-partners/home')).json());
    assert.equal((await home(outsider)).preview,null);
    assert.equal((await home(owner)).partners[0].unread,0);
    assert.ok((await home(guest)).preview.tasks.some(row=>row.title===manuscript.title));
    const otherTask=await request(guest,'v1/tasks',{title:'对方的计划',planned_date:day});
    assert.equal(otherTask.status,201);
    const {task:guestTask}=await otherTask.json();
    assert.equal((await (await owner.request(shared)).json()).rows[0].title,'对方的计划');
    const firstNotice=await home(owner);
    assert.equal(firstNotice.partners[0].unread,1);
    assert.equal(firstNotice.preview.updates[0].action,'created');
    assert.equal(firstNotice.preview.updates[0].title,'对方的计划');
    const notice=async client=>(await (await client.request('work-partners/notice')).json());
    const updateId=firstNotice.preview.updates[0].id;
    assert.deepEqual((await notice(owner)).event,{id:updateId,partner:id});
    const updateRoute='work-partners/'+id+'/updates/'+updateId;
    assert.equal((await outsider.request(updateRoute)).status,404);
    assert.equal((await (await owner.request(updateRoute)).json()).item.title,'对方的计划');
    const muteRoute='work-partners/'+id+'/notice-settings';
    assert.equal((await request(owner,muteRoute,{muted:true})).status,200);
    assert.equal((await notice(owner)).event,null);
    assert.equal((await home(owner)).partners[0].unread,1);
    assert.equal((await request(owner,muteRoute,{muted:false})).status,200);
    assert.equal((await notice(owner)).event.id,updateId);
    assert.equal((await home(guest)).partners[0].unread,0);
    const completed=await request(guest,'v1/tasks/'+guestTask.id,{action:'complete',version:guestTask.version},'PATCH');
    assert.equal(completed.status,200);
    assert.equal((await home(owner)).partners[0].unread,2);
    const read='work-partners/'+id+'/read';
    assert.equal((await request(outsider,read,{through:firstNotice.preview.through})).status,404);
    assert.equal((await request(owner,read,{through:firstNotice.preview.through+100})).status,400);
    assert.equal((await request(owner,read,{through:firstNotice.preview.through})).status,200);
    const oneLeft=await home(owner);
    assert.equal(oneLeft.partners[0].unread,1);
    assert.equal(oneLeft.preview.updates[0].action,'archived');
    assert.equal((await request(owner,read,{through:oneLeft.preview.through})).status,200);
    assert.equal((await home(owner)).partners[0].unread,0);
    const nextMaterial=new FormData();
    nextMaterial.set('metadata',JSON.stringify({title:'资料更新样本',occurred:day}));
    assert.equal((await request(guest,'materials/upload',nextMaterial)).status,201);
    const update=await home(owner);
    assert.equal(update.partners[0].unread,1);
    assert.equal(update.preview.updates[0].source,'material');
    assert.equal(update.preview.materials[0].title,'资料更新样本');
    assert.deepEqual((await (await guest.request(shared+'&type=materials')).json()).rows,[{
      title:'会议记录样本',project:'设备维护',date:day,outcome:'记录整改情况'
    }]);
    const archivedAt=(await completed.json()).task.archived_at;
    const archivedDay=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai',dateStyle:'short'}).format(new Date(archivedAt));
    const from=[day,archivedDay].sort()[0],to=[day,archivedDay].sort().at(-1);
    const board='work-partners/'+id+'/dashboard?'+new URLSearchParams({from,to});
    assert.equal((await outsider.request(board)).status,404);
    const summary=await (await owner.request(board)).json();
    assert.deepEqual(summary.totals,{todo:0,report:0,archived:1,materials:1});
    assert.equal(summary.rows.find(row=>row.item_type==='archived').date,archivedDay);
    assert.deepEqual(summary.projects,[{project:'',count:1}]);
    assert.equal(summary.trend.reduce((total,row)=>total+row.archived,0),1);
    assert.equal((await (await owner.request(board+'&type=materials&project=&q=资料更新')).json()).rows.length,1);
    assert.equal((await (await owner.request(board+'&type=materials&project=其他项目')).json()).rows.length,0);
    assert.equal((await owner.request(board+'&type=todo&project=错误条件')).status,400);
    const reportQuery=new URLSearchParams({from,to,kind:'week'});
    const partnerReport='work-partners/'+id+'/report?'+reportQuery;
    assert.equal((await outsider.request(partnerReport)).status,404);
    const summaryReport=await (await owner.request(partnerReport)).json();
    assert.match(summaryReport.text,/工作周报/);
    assert.match(summaryReport.text,/对方的计划/);
    assert.match(summaryReport.text,/资料更新样本/);
    const source='work-partners/'+id+'/source/task/'+guestTask.id;
    assert.equal((await owner.request(source)).status,200);
    assert.equal((await outsider.request(source)).status,404);
    assert.ok(summaryReport.text.includes(encodeURIComponent(id+':task:'+guestTask.id)));
    const privateReport=await (await owner.request('work-report?'+reportQuery)).json();
    assert.match(privateReport.text,/复核台账/);
    assert.ok(privateReport.text.includes('?material='+record.id));
    assert.doesNotMatch(privateReport.text,/对方的计划/);
    assert.equal((await guest.request(route+'/document')).status,404);
    assert.equal((await request(guest,'work-partners/'+id,{},'DELETE')).status,200);
    assert.equal((await guest.request(shared)).status,404);
    assert.equal((await owner.request(shared)).status,404);
    assert.equal((await home(owner)).preview,null);
    assert.equal((await owner.request(board)).status,404);
    assert.equal((await owner.request(source)).status,404);
    assert.equal((await owner.request(updateRoute)).status,404);
  } finally {
    await new Promise(resolve=>server.close(resolve));
    service.close();
    rmSync(dir,{recursive:true,force:true});
  }
});
