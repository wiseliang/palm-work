import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import path from 'node:path';
import { Readable } from 'node:stream';
import { chromium } from 'playwright-core';
import { createApp } from '../server/app.mjs';

async function showUploadCenter(page) {
  const toggle = page.locator('#material-upload-toggle');
  await toggle.waitFor();
  if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();
}

const dir = mkdtempSync(path.join(tmpdir(),'palm-transfer-'));
const files = new Map();
const folders = new Map();
const bases = new Map();
const readers = new Map();
let url;
let releaseCloud;
const cloudGate = new Promise(resolve=>{releaseCloud=resolve;});
let releaseVideo;
const videoGate=new Promise(resolve=>{releaseVideo=resolve;});
const cloud = {
  uploadsEnabled:true,uploadLimit:19_000_000,
  findAccountFolder:name=>folders.get(name),
  createAccountFolder(name) { const id=randomUUID(); folders.set(name,id); return id; },
  checkAccountFolder(name,folder) { assert.equal(folders.get(name),folder); },
  async upload(file) {
    await cloudGate;
    if (file.name==='现场短片.mp4') await videoGate;
    assert.ok([...folders.values()].includes(file.folder));
    const ref = randomUUID();
    files.set(ref,readFileSync(file.source));
    return ref;
  },
  open:ref=>Readable.from(files.get(ref)),
  findBase:folder=>bases.get(folder),
  createBase(folder) { const id=randomUUID(); bases.set(folder,id); return id; },
  checkBase(folder,ref,{reader=null}={}) {
    assert.equal(bases.get(folder),ref);
    assert.ok(!readers.has(ref)||readers.get(ref)===reader);
    return {reader:readers.has(ref)};
  },
  syncBase:(_ref,records)=>({records:records.length,updated:0,removed:0,dashboard:{state:'ready',components:3}}),
  authorizeReader:{
    beginReaderAuthorization:()=>({url:'https://accounts.feishu.cn/device',userCode:'0000-TEST',deviceCode:'server-only',expiresIn:240,interval:5}),
    pollReaderAuthorization:deviceCode=>{
      assert.equal(deviceCode,'server-only');
      return {state:'authorized',openId:'ou_fixture'};
    },
    grantBase:(_folder,ref,openId)=>readers.set(ref,openId),
    revokeBase:(_folder,ref)=>readers.delete(ref),
    baseLink:()=>url+'/test-base-target'
  }
};
const server = createServer((req,res)=>instance.app(req,res)).listen(0,'127.0.0.1');
await new Promise(resolve=>server.once('listening',resolve));
url = 'http://127.0.0.1:'+server.address().port;
const instance = createApp({dataDir:dir,basePath:'',publicUrl:url,initialPassword:'test-initial-123',materialCloud:cloud});
const browser = await chromium.launch({executablePath:'/usr/bin/google-chrome',args:['--no-sandbox','--disable-dev-shm-usage']});
try {
  const first=await browser.newContext({viewport:{width:393,height:852},isMobile:true,hasTouch:true});
  const second=await browser.newContext();
  async function register(context,username) {
    const result = await context.request.post(url+'/api/register',{data:{username,password:'private-demo-123',passwordConfirm:'private-demo-123'}});
    assert.equal(result.status(),201);
    return (await result.json()).user.id;
  }
  const owner = await register(first,'resume_first');
  const other = await register(second,'resume_second');
  const year = new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai',year:'numeric'}).format(new Date());
  const large = Buffer.alloc(5*1024**2,55);
  const source = path.join(dir,'会议记录.txt');
  writeFileSync(source,large);
  const copied = path.join(dir,'会议记录副本.txt');
  writeFileSync(copied,large);
  const video = path.join(dir,'现场短片.mp4');
  execFileSync('/usr/bin/ffmpeg',['-v','error','-f','lavfi','-i','color=black:s=64x48:d=0.3','-c:v','libx264','-threads','1','-pix_fmt','yuv420p',video]);
  const chosen=[source,copied,video];
  const page = await first.newPage();
  const errors = [];
  page.on('pageerror',error=>errors.push(error.message));
  await page.goto(url);
  await page.locator('#nav-materials').click();
  await page.locator('#material-add').click();
  await page.getByText(/飞书私有目录/).waitFor();
  await page.locator('#material-title').fill('现场大附件');
  await page.locator('#material-files').setInputFiles(chosen);
  const patch = /\/api\/materials\/transfers\/[a-f0-9-]{36}$/;
  let uploadPath;
  await first.route(patch,route=>{
    if (route.request().method()!=='PATCH' || route.request().headers()['upload-offset']==='0') return route.continue();
    uploadPath = new URL(route.request().url()).pathname;
    return route.abort();
  });
  await page.locator('#material-selected').getByText('视频 · 1').waitFor();
  await page.locator('#material-selected').getByText('文档 · 2').waitFor();
  await page.locator('#material-save').click();
  await page.locator('#material-transfer-meter').waitFor();
  await page.getByRole('button',{name:'继续上传',exact:true}).waitFor();
  assert.ok(uploadPath,await page.locator('#material-form .form-error').textContent());
  const pending = await first.request.get(url+uploadPath);
  assert.equal((await pending.json()).transfer.offset,2*1024**2);
  assert.equal((await second.request.get(url+uploadPath)).status(),404);
  const batchRequest={data:{ids:[uploadPath.split('/').at(-1)]}};
  const progress=client=>client.request.post(url+'/api/materials/transfers/status',batchRequest).then(response=>response.json());
  assert.equal((await progress(first)).files[0].offset,2*1024**2);
  assert.deepEqual((await progress(second)).files,[]);
  await first.unroute(patch);
  await page.reload();
  await page.locator('#nav-materials').click();
  await showUploadCenter(page);
  await page.getByRole('button',{name:/继续上次上传/}).click();
  await page.locator('#material-files').setInputFiles(chosen);
  const continuation = page.waitForRequest(req=>req.method()==='PATCH'&&patch.test(req.url()));
  await page.locator('#material-save').click();
  assert.equal((await continuation).headers()['upload-offset'],String(2*1024**2));
  await page.locator('#material-dialog').waitFor({state:'hidden'});
  await showUploadCenter(page);
  await page.locator('#material-background-status').getByText('后台保存到飞书',{exact:false}).waitFor();
  await page.reload();
  await page.locator('#nav-materials').click();
  await showUploadCenter(page);
  await page.locator('#material-background-status').getByText('后台保存到飞书',{exact:false}).waitFor();
  releaseCloud();
  await page.locator('#material-background-open').getByText('查看资料',{exact:true}).waitFor();
  await page.locator('#material-background-open').click();
  await page.locator('#material-detail-body').getByText('1 份正在保存',{exact:false}).waitFor();
  await page.getByRole('button',{name:'编辑资料',exact:true}).click();
  assert.ok(await page.locator('#material-files').isDisabled());
  await page.locator('#material-project').fill('备份时整理的项目');
  await page.locator('#material-outcome').fill('备份期间补充成果');
  const beforeEdit=files.size;
  await page.getByRole('button',{name:'保存资料',exact:true}).click();
  await page.locator('#material-dialog').waitFor({state:'hidden'});
  assert.equal(files.size,beforeEdit);
  await page.locator('#material-background-organization').getByText('已归项目 · 备份时整理的项目',{exact:true}).waitFor();
  releaseVideo();
  await showUploadCenter(page);
  await page.locator('#material-background-status').getByText('已跳过 1 份重复文件',{exact:false}).waitFor();
  await page.locator('#material-background-open').click();
  await page.locator('#material-detail-body').getByText('视频 · 1',{exact:true}).waitFor();
  await page.locator('#material-detail-body').getByText('文档 · 1',{exact:true}).waitFor();
  await page.getByRole('button',{name:'播放',exact:true}).click();
  await page.locator('#material-preview-body video').waitFor();
  const {records} = await (await first.request.get(url+'/api/materials')).json();
  assert.equal(records.length,1);
  assert.equal(records[0].files.length,2);
  assert.equal(records[0].project,'备份时整理的项目');
  assert.equal(records[0].outcome,'备份期间补充成果');
  assert.deepEqual(records[0].backup,{feishu:2,local:0,pending:0,paused:0});
  assert.equal(files.size,2);
  assert.deepEqual([...files.values()][0],large);
  assert.equal(records[0].files[1].category,'video');
  const media = await first.request.get(url+'/api/materials/files/'+records[0].files[1].id+'?preview=1');
  assert.match(media.headers()['content-type'],/^video\/mp4/);
  assert.deepEqual(readdirSync(path.join(dir,'material-transfers')),[]);
  const repeated = await first.request.post(url+uploadPath+'/commit',{data:{record_id:null,metadata:{}}});
  assert.equal(repeated.status(),200);
  assert.equal((await repeated.json()).record.id,records[0].id);
  assert.equal(files.size,2);

  const sync = id => id.request.post(url+'/api/materials/sync-base',{data:{year}});
  assert.equal((await sync(first)).status(),200);
  assert.equal((await sync(second)).status(),200);
  assert.equal(bases.size,2);
  assert.equal(folders.size,2);
  assert.equal((await first.request.get(url+'/api/materials/base/status?year='+year).then(r=>r.json())).sync.report.records,1);
  const begin = await first.request.post(url+'/api/materials/base/authorize',{data:{}});
  assert.equal(begin.status(),200);
  const challenge = await begin.json();
  assert.equal(challenge.userCode,'0000-TEST');
  assert.equal(challenge.deviceCode,undefined);
  const check = client=>client.request.post(url+'/api/materials/base/authorize/check',{data:{}});
  assert.equal((await check(second).then(response=>response.json())).state,'expired');
  const pendingGrant = await check(first).then(response=>response.json());
  assert.equal(pendingGrant.state,'pending');
  await new Promise(resolve=>setTimeout(resolve,pendingGrant.retryAfter+100));
  assert.equal((await check(first).then(response=>response.json())).state,'bound');
  assert.equal(readers.size,1);
  assert.equal((await second.request.get(url+'/api/materials/base/open',{maxRedirects:0})).status(),404);
  assert.equal((await first.request.get(url+'/api/materials/base/open',{maxRedirects:0})).status(),303);
  const revoked = await first.request.post(url+'/api/materials/base/revoke',{data:{}});
  assert.equal(revoked.status(),200);
  assert.equal(readers.size,0);
  assert.equal((await first.request.get(url+'/api/materials/base/open',{maxRedirects:0})).status(),404);

  const firstRecord=records[0];
  const otherTransfer=url+'/api/materials/transfers/'+randomUUID();
  const sameOriginal={name:'同内容不同名称.txt',size:large.length,signature:createHash('sha256').update(large).digest('hex')};
  const crossAccount=await second.request.post(otherTransfer,{data:sameOriginal});
  assert.equal(crossAccount.status(),201);
  const {transfer:isolated}=await crossAccount.json();
  assert.equal(isolated.offset,0);
  assert.equal(isolated.reused,false);
  assert.equal((await second.request.delete(otherTransfer,{data:{}})).status(),200);
  const usageBefore=(await (await first.request.get(url+'/api/materials/upload-limits')).json()).accountUsedBytes;
  const webParts=[];
  const requestListener = req => {if (req.method()==='PATCH'&&patch.test(req.url())) webParts.push(req.url());};
  page.on('request',requestListener);
  await page.reload();
  await page.locator('#nav-materials').click();
  await page.locator('#material-add').click();
  await page.locator('#material-title').fill('复用已有原件的新资料');
  await page.locator('#material-files').setInputFiles({name:sameOriginal.name,mimeType:'text/plain',buffer:large});
  await page.getByRole('button',{name:'开始上传 · 1 份'}).click();
  await showUploadCenter(page);
  await page.locator('#material-background-status').getByText(/1 份复用已有原件，免传/).waitFor();
  page.off('request',requestListener);
  assert.deepEqual(webParts,[]);
  assert.equal((await (await first.request.get(url+'/api/materials/upload-limits')).json()).accountUsedBytes,usageBefore);
  assert.equal(files.size,2);
  const {records:matches}=await (await first.request.get(url+'/api/materials?q=复用已有原件')).json();
  assert.equal(matches[0].files[0].name,sameOriginal.name);
  const removed=await first.request.post(url+'/api/materials/'+firstRecord.id+'/delete',{data:{version:firstRecord.version}});
  assert.equal(removed.status(),200);
  const downloaded=await first.request.get(url+'/api/materials/files/'+matches[0].files[0].id);
  assert.equal(downloaded.status(),200);
  assert.deepEqual(await downloaded.body(),large);

  const nativeChunkId = randomUUID();
  const nativeRoute = url+'/api/materials/transfers/'+nativeChunkId;
  const nativeBytes = Buffer.from('native-post');
  assert.equal((await first.request.post(nativeRoute,{data:{
    name:'Android续传.txt',size:nativeBytes.length,signature:createHash('sha256').update(nativeBytes).digest('hex')
  }})).status(),201);
  assert.equal((await second.request.post(nativeRoute,{data:nativeBytes,headers:{
    'Content-Type':'application/offset+octet-stream','Upload-Offset':'0'
  }})).status(),404);
  const nativePart=await first.request.post(nativeRoute,{data:nativeBytes,headers:{
    'Content-Type':'application/offset+octet-stream','Upload-Offset':'0'
  }});
  assert.equal(nativePart.status(),200);
  assert.equal((await nativePart.json()).transfer.offset,nativeBytes.length);
  assert.equal((await first.request.delete(nativeRoute,{data:{}})).status(),200);
  const fakeId = randomUUID();
  const malicious = await first.request.post(url+'/api/materials/transfers/'+fakeId,{data:{
    name:'错误文件.txt',size:2,signature:createHash('sha256').update('xx').digest('hex')
  }});
  assert.equal(malicious.status(),201);
  await first.request.patch(url+'/api/materials/transfers/'+fakeId,{data:Buffer.from('yy'),headers:{
    'Content-Type':'application/offset+octet-stream','Upload-Offset':'0'
  }});
  const wrongBytes = await first.request.post(url+'/api/materials/transfers/'+fakeId+'/commit',{data:{metadata:{}}});
  assert.equal(wrongBytes.status(),422);
  assert.equal(files.size,2);
  await page.locator('#material-inbox-open').click();
  await page.locator('#inbox-add').click();
  await page.getByText(/飞书私有目录/).waitFor();
  const photos = Array.from({length:77},(_,index)=>({
    name:'现场照片-'+(index+1)+'.png',
    mimeType:'image/png',
    buffer:Buffer.concat([Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jPbkAAAAASUVORK5CYII=','base64'),Buffer.from([index])])
  }));
  await page.locator('#material-files').setInputFiles(photos);
  await page.locator('#material-picked-summary').getByText(/已选 77 张照片/).waitFor();
  await page.locator('#material-title').fill('77 张现场照片');
  await page.getByText('关联飞书原件',{exact:true}).click();
  await page.getByLabel('飞书原件链接',{exact:true}).fill('https://workshop.feishu.cn/drive/folder/fldcSitePhotos');
  await page.locator('#material-picked-summary').getByText('已选 77 张照片 · 点「开始上传」提交。',{exact:true}).waitFor();
  await page.getByRole('button',{name:'开始上传 · 77 份'}).click();
  await page.locator('#inbox-list').getByText(/已存入飞书.*77 份附件/).waitFor({timeout:60000});
  assert.equal((await (await first.request.get(url+'/api/materials?'+new URLSearchParams({q:'77 张现场照片'}))).json()).total,0);
  await page.locator('#inbox-list input[type=checkbox]').check();
  await page.locator('#inbox-project').fill('现场巡检');
  await page.locator('#inbox-save').click();
  await page.locator('#inbox-status').getByText(/暂时没有/).waitFor();
  await page.locator('#material-inbox-dialog [data-close]').click();
  await showUploadCenter(page);
  await page.locator('#material-background-status').getByText(/保存完成 · 77\/77 份/).waitFor();
  const proof = (await (await first.request.get(url+'/api/materials?'+new URLSearchParams({q:'77 张现场照片'}))).json()).records[0];
  assert.equal(proof.files.length,77);
  const {links:queuedLinks}=await (await first.request.get(url+'/api/materials/record/'+proof.id+'/drive-links')).json();
  assert.deepEqual(queuedLinks.map(link=>link.url),['https://workshop.feishu.cn/drive/folder/fldcSitePhotos']);
  assert.equal(files.size,79);
  const nativeContext=await browser.newContext({
    viewport:{width:393,height:852},isMobile:true,hasTouch:true,userAgent:'Chromium PalmWork/1.13.5'
  });
  await register(nativeContext,'native_uploader');
  const nativePage=await nativeContext.newPage();
  nativePage.on('pageerror',error=>errors.push(error.message));
  await nativePage.goto(url);
  await nativePage.locator('#nav-materials').click();
  await nativePage.evaluate(()=>{
    const channel=new MessageChannel();
    let busy=false;
    let info={};
    let retained;
    let folderSelection;
    let folderPicks=0;
    window.nativeResumeStarts=[];
    window.rejectNextNativeStart=false;
    const api=async(route,method,body,headers={})=>{
      const result=await fetch('api/'+route,{method,body,headers});
      if (!result.ok) throw Error('Simulated native upload '+result.status);
      return result.json();
    };
    const json=(route,data)=>api(route,'POST',JSON.stringify(data),{'Content-Type':'application/json'});
    channel.port1.onmessage=async event=>{
      if (event.data==='ready') return;
      const {command,serial,draft,id,owner,usePicked,keep}=JSON.parse(event.data);
      const reply=data=>channel.port1.postMessage(JSON.stringify({serial,...data}));
      if (command==='status') {
        return reply({busy,info,canResume:retained?.queueId===id&&retained?.owner===owner});
      }
      if (command==='pick-folder') {
        const name=['手机巡检目录','另一处目录','选错的目录'][folderPicks++];
        window.retainedFolderPicks=keep;
        folderSelection={id,name,files:[{
          name:'记录.txt',folder:name+'/当日记录',size:16,lastModified:1
        }],skipped:folderPicks===1?['手机巡检目录/程序.exe · 格式不支持']:[],skippedCount:folderPicks===1?1:0};
        reply({opened:true});
        setTimeout(()=>dispatchEvent(new Event('palm-work-folder-ready')),50);
        return;
      }
      if (command==='folder-result') return reply({selection:folderSelection?.id===id?folderSelection:null});
      if (command!=='start') return reply({});
      if (window.rejectNextNativeStart) {
        const reason=typeof window.rejectNextNativeStart==='string'?window.rejectNextNativeStart:'foreground';
        window.rejectNextNativeStart=false;
        return reply({accepted:false,reason});
      }
      window.nativeResumeStarts.push(usePicked);
      if (usePicked) retained=draft;
      busy=true;
      info={id:draft.queueId,state:'running',percent:0,message:'Android 正在传输'};
      reply({accepted:true});
      await new Promise(resolve=>setTimeout(resolve,1800));
      const data=new TextEncoder().encode('background-files');
      const hash=await crypto.subtle.digest('SHA-256',data);
      const signature=[...new Uint8Array(hash)].map(value=>value.toString(16).padStart(2,'0')).join('');
      if (window.nativeResumeStarts.length===1) {
        const file=draft.files[0];
        const route='materials/transfers/'+file.id;
        await json(route,{name:file.name,size:file.size,signature});
        await api(route,'POST',data.slice(0,5),{'Content-Type':'application/offset+octet-stream','Upload-Offset':'0'});
        busy=false;
        info={id:draft.queueId,state:'failed',message:'模拟网络中断，已传进度保留。'};
        return;
      }
      for (const file of draft.files) {
        const route='materials/transfers/'+file.id;
        if (usePicked) await json(route,{name:file.name,size:file.size,signature,folder:file.folder});
        const {transfer}=await api(route,'GET');
        if (transfer.reused) window.nativeReuse=true;
        else await api(route,'POST',data.slice(transfer.offset),{
          'Content-Type':'application/offset+octet-stream','Upload-Offset':String(transfer.offset)
        });
      }
      if (draft.folderPickIds) {
        window.startedFolderPicks=draft.folderPickIds;
        window.startedLooseFiles=draft.looseFileCount;
      }
      await json('materials/transfer-queue/'+draft.queueId,{
        ids:draft.files.map(file=>file.id),first:0,record_id:null,metadata:draft.metadata
      });
      busy=false;
      info={id:draft.queueId,state:'queued'};
    };
    dispatchEvent(new MessageEvent('message',{data:'palm-work-native-upload-v1',origin:'',ports:[channel.port2]}));
  });
  await nativePage.locator('#material-add').click();
  await nativePage.getByText(/飞书私有目录/).waitFor();
  await nativePage.locator('#material-title').fill('Android 后台提交');
  await nativePage.locator('#material-files').setInputFiles({
    name:'后台文件.txt',mimeType:'text/plain',buffer:Buffer.from('background-files')
  });
  await nativePage.getByRole('button',{name:'开始上传 · 1 份'}).click();
  await nativePage.getByRole('button',{name:'返回上传中心'}).click();
  await nativePage.locator('#material-dialog').waitFor({state:'hidden'});
  await nativePage.getByRole('heading',{name:/上传中心/}).waitFor();
  await nativePage.locator('#material-device-status').getByText(/模拟网络中断，已传进度保留/).waitFor();
  await nativePage.getByText('查看文件进度',{exact:true}).click();
  await nativePage.locator('#material-device-files').getByText('已传 31%',{exact:true}).waitFor();
  await nativePage.getByRole('button',{name:/继续上次上传/}).click();
  await nativePage.locator('#material-selected').getByText('已传 31%',{exact:true}).waitFor();
  await nativePage.getByRole('button',{name:'继续上传',exact:true}).click();
  await nativePage.locator('#material-background-status').getByText(/保存完成 · 1\/1 份/).waitFor();
  assert.deepEqual(await nativePage.evaluate(()=>window.nativeResumeStarts),[true,false]);
  await nativePage.evaluate(()=>{window.rejectNextNativeStart=true;});
  const foregroundChunks=[];
  nativePage.on('request',req=>{if (req.method()==='PATCH'&&patch.test(req.url())) foregroundChunks.push(req.url());});
  await nativePage.locator('#material-add').click();
  await nativePage.locator('#material-title').fill('Android 第二批后台提交');
  await nativePage.locator('#material-files').setInputFiles({
    name:'第二批后台文件.txt',mimeType:'text/plain',buffer:Buffer.from('background-files')
  });
  await nativePage.getByRole('button',{name:'开始上传 · 1 份'}).click();
  await nativePage.getByText(/请保持工作簿在前台，再点/).waitFor();
  assert.deepEqual(foregroundChunks,[]);
  await nativePage.getByRole('button',{name:'继续上传',exact:true}).click();
  await nativePage.getByRole('button',{name:'返回上传中心'}).click();
  await nativePage.locator('#material-dialog').waitFor({state:'hidden'});
  await nativePage.locator('#material-background-stage').getByText('本批已存入飞书',{exact:true}).waitFor();
  assert.deepEqual(foregroundChunks,[]);
  assert.deepEqual(await nativePage.evaluate(()=>window.nativeResumeStarts),[true,false,true]);
  await nativePage.locator('#material-background-status').getByText(/1 份复用已有原件，免传/).waitFor();
  assert.equal(await nativePage.evaluate(()=>window.nativeReuse),true);
  await nativePage.locator('#material-add').click();
  await nativePage.locator('#material-files').setInputFiles({
    name:'单选照片.png',mimeType:'image/png',buffer:Buffer.from('background-files')
  });
  await nativePage.getByRole('button',{name:'选择本地文件夹'}).click();
  await nativePage.getByText('有 1 份文件无法上传',{exact:true}).click();
  await nativePage.getByText(/程序.exe · 格式不支持/).waitFor();
  await nativePage.locator('#material-selected').getByText('手机巡检目录/当日记录',{exact:true}).waitFor();
  await nativePage.locator('#material-selected').getByText('单选照片.png',{exact:true}).waitFor();
  assert.equal(await nativePage.locator('#material-title').inputValue(),'手机巡检目录');
  await nativePage.getByRole('button',{name:'再选一个文件夹'}).click();
  await nativePage.locator('#material-selected').getByText('另一处目录/当日记录',{exact:true}).waitFor();
  await nativePage.getByRole('button',{name:'再选一个文件夹'}).click();
  await nativePage.getByRole('button',{name:'移除文件夹 选错的目录'}).click();
  await nativePage.locator('#material-files').setInputFiles({
    name:'更换后的照片.png',mimeType:'image/png',buffer:Buffer.from('background-files')
  });
  await nativePage.locator('#material-selected').getByText('另一处目录/当日记录',{exact:true}).waitFor();
  await nativePage.evaluate(()=>{window.rejectNextNativeStart='service-permission';});
  await nativePage.getByRole('button',{name:'开始上传 · 3 份'}).click();
  await nativePage.getByText(/Android 拒绝启动上传服务/).waitFor();
  await nativePage.getByRole('button',{name:'继续上传',exact:true}).click();
  await nativePage.locator('#material-dialog').waitFor({state:'hidden'});
  await nativePage.locator('#material-background-status').getByText(/保存完成 · 3\/3 份/).waitFor();
  const folderProof=(await (await nativeContext.request.get(url+'/api/materials?'+new URLSearchParams({q:'手机巡检目录/当日记录'}))).json()).records[0];
  assert.deepEqual(folderProof.files.map(file=>file.folder),['手机巡检目录/当日记录','另一处目录/当日记录',undefined]);
  assert.equal(folderProof.files[2].name,'更换后的照片.png');
  const picks=await nativePage.evaluate(()=>({sent:window.startedFolderPicks,kept:window.retainedFolderPicks,loose:window.startedLooseFiles}));
  assert.equal(picks.kept.length,2);
  assert.deepEqual(picks.sent,picks.kept);
  assert.equal(picks.loose,1);
  assert.deepEqual(await nativePage.evaluate(()=>window.nativeResumeStarts),[true,false,true,true]);
  await nativeContext.close();
  assert.notEqual(owner,other);
  assert.deepEqual(errors,[]);
  console.log('手机尺寸续传、关闭页面后后台保存、附件分类、视频、重复跳过、只读授权和账号隔离通过');
} finally {
  releaseCloud();
  releaseVideo();
  await browser.close();
  await new Promise(resolve=>server.close(resolve));
  instance.close();
  rmSync(dir,{recursive:true,force:true});
}
