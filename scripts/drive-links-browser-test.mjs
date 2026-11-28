import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {chromium} from 'playwright-core';
import {createApp} from '../server/app.mjs';

const directory=mkdtempSync(path.join(tmpdir(),'palm-drive-link-'));
let failRead=false;
let reads=0;
const files=Array.from({length:77},(_,index)=>{
  const token='boxcPhoto'+String(index).padStart(4,'0');
  return {token,type:'file',name:'现场照片'+index+'.jpg',modified_time:'100',
    url:'https://workshop.feishu.cn/file/'+token};
});
const cloud={readPersonalDrive:{
  begin:async()=>({url:'https://accounts.feishu.cn/device',userCode:'TEST-CODE',deviceCode:'private-flow',expiresIn:120,interval:5}),
  poll:async code=>{
    assert.equal(code,'private-flow');
    return {state:'authorized',openId:'ou_first',token:'session-token',expiresIn:600,canList:true,canReadMetadata:true};
  },
  inspect:async(target,session)=>{
    assert.equal(session.token,'session-token');
    assert.ok(['folder','file'].includes(target.type));
    if (failRead) throw Object.assign(new Error('permission'),{code:'forbidden'});
    reads++;
    return {files:target.type==='folder'?structuredClone(files):[{token:target.token,type:'file',name:'单独资料.pdf',url:target.url}]};
  }
}};
const service=createApp({dataDir:directory,initialPassword:'sample-password-1234',basePath:'',materialCloud:cloud});
const server=service.app.listen(0,'127.0.0.1');
await new Promise(resolve=>server.once('listening',resolve));
const home='http://127.0.0.1:'+server.address().port;
const browser=await chromium.launch({executablePath:'/usr/bin/google-chrome',args:['--no-sandbox','--disable-dev-shm-usage']});
try {
  const owner=await browser.newContext({isMobile:true,hasTouch:true,viewport:{width:393,height:852},acceptDownloads:true});
  const other=await browser.newContext();
  async function register(ctx,user) {
    const response=await ctx.request.post(home+'/api/register',{data:{username:user,password:'fixture-password',passwordConfirm:'fixture-password'}});
    assert.equal(response.status(),201);
    return (await response.json()).user;
  }
  const account=await register(owner,'drive_owner');
  const outsider=await register(other,'drive_other');
  const data={title:'现场照片整理',project:'运行维护',occurred:'2026-11-27'};
  const upload=await owner.request.post(home+'/api/materials/upload',{multipart:{
    metadata:JSON.stringify(data),files:{name:'说明.txt',mimeType:'text/plain',buffer:Buffer.from('fixture')}
  }});
  const record=(await upload.json()).record;
  const root=home+'/api/materials/record/'+record.id+'/drive-links';
  const page=await owner.newPage();
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  await page.goto(home);
  await page.locator('#nav-materials').click();
  await page.getByRole('button',{name:/现场照片整理/}).click();
  await page.getByLabel('飞书文件或文件夹链接').fill('https://workshop.feishu.cn/drive/folder/fldcFixture2026?from=share');
  await page.getByRole('button',{name:'关联到这条资料'}).click();
  await page.getByText('已登记链接，待核对文件清单').waitFor();
  let manifest=(await (await owner.request.get(root)).json()).links;
  const source=manifest[0];
  assert.equal(source.url,'https://workshop.feishu.cn/drive/folder/fldcFixture2026');
  const duplicate=await owner.request.post(root,{data:{url:source.url}});
  assert.equal((await duplicate.json()).link.id,source.id);
  assert.equal((await owner.request.post(root,{data:{url:'https://evilfeishu.cn/file/boxcFakeInvalid'}})).status(),400);
  const check=()=>owner.request.post(root+'/'+source.id+'/check',{data:{}});
  assert.equal((await check()).status(),403);
  assert.equal((await other.request.get(root)).status(),404);
  await page.getByRole('button',{name:'授权读取飞书清单'}).click();
  await page.getByRole('link',{name:'前往飞书授权'}).waitFor();
  await page.getByText(/仅本次会话可读取飞书清单/).waitFor({timeout:14000});
  await page.getByRole('button',{name:'核对文件清单'}).click();
  await page.getByText(/77 份 · 新增 77/).waitFor();
  await page.getByText('查看文件清单').click();
  await page.getByRole('button',{name:'加载更多'}).click();
  await page.getByText('现场照片76.jpg',{exact:true}).waitFor();
  manifest=(await (await owner.request.get(root)).json()).links;
  assert.equal(manifest[0].files.length,30);
  assert.equal(manifest[0].counts.total,77);
  failRead=true;
  assert.equal((await check()).status(),403);
  assert.equal((await (await owner.request.get(root)).json()).links[0].counts.total,77);
  failRead=false;
  files.shift();
  files[0].name='重新命名.jpg';
  const check2=await check();
  assert.equal(check2.status(),200);
  const {link}=await check2.json();
  assert.equal(link.counts.removed,1);
  assert.equal(link.counts.changed,1);
  assert.equal(link.counts.total,76);
  assert.equal(link.history.length,2);
  assert.deepEqual(link.history[0].changes.removed,['现场照片0.jpg']);
  assert.deepEqual(link.history[0].changes.changed,['现场照片1.jpg → 重新命名.jpg']);
  const single=await owner.request.post(root,{data:{url:'https://workshop.feishu.cn/file/boxcFixtureFile'}});
  const singleId=(await single.json()).link.id;
  assert.equal((await owner.request.post(root+'/'+singleId+'/check',{data:{}})).status(),200);
  assert.equal(reads,3);
  const overview=await owner.request.get(home+'/api/materials/overview?year=2026&type=photos');
  assert.equal((await overview.json()).linkedFiles,77);
  const result=await owner.request.get(home+'/api/materials?year=2026&q='+encodeURIComponent('重新命名'));
  assert.equal((await result.json()).total,1);
  const auth=home+'/api/materials/drive-links/authorization';
  await page.getByRole('button',{name:'结束本次读取授权'}).click();
  await page.getByRole('button',{name:'授权读取飞书清单'}).waitFor();
  assert.equal((await check()).status(),403);
  assert.equal((await (await owner.request.get(root)).json()).links.length,2);
  assert.equal((await (await other.request.get(auth)).json()).authorized,false);
  await page.locator('#material-detail-dialog [data-close]').click();
  await page.locator('#nav-review').click();
  await page.locator('#material-review-actions summary').click();
  await page.locator('#material-export').click();
  assert.ok(await page.locator('#annual-light').isChecked());
  await page.locator('#annual-generate').click();
  const download=page.getByRole('link',{name:'保存年度 ZIP'});
  await download.waitFor();
  const url=new URL(await download.getAttribute('href'),home+'/');
  url.searchParams.set('account',outsider.id);
  assert.equal((await other.request.get(url.toString())).status(),404);
  url.searchParams.set('account',account.id);
  const filePromise=page.waitForEvent('download');
  await download.click();
  const resultFile=await filePromise;
  assert.match(resultFile.suggestedFilename(),/轻量包/);
  const archive=path.join(directory,'fixture.zip');
  await resultFile.saveAs(archive);
  execFileSync('/usr/bin/python3',['-c',`
from zipfile import ZipFile
from io import BytesIO
from openpyxl import load_workbook
import sys
with ZipFile(sys.argv[1]) as z:
  assert len(z.namelist()) == 3
  book = load_workbook(BytesIO(z.read(next(n for n in z.namelist() if n.endswith('.xlsx')))))
  sheet = book['附件清单']
  assert sheet.max_row == 81
  assert any(row[2].value == '重新命名.jpg' and row[5].hyperlink.target.startswith('https://workshop.feishu.cn/') for row in list(sheet)[1:])
  assert any(row[6].value == '上次核对已移除' for row in list(sheet)[1:])
`,archive],{stdio:'inherit'});
  await page.locator('#annual-dialog [data-close]').first().click();
  await page.locator('#nav-materials').click();
  await page.locator('#material-add').click();
  await page.locator('#material-title').fill('现场长录音');
  await page.locator('#material-files').setInputFiles({name:'现场长录音.mp3',mimeType:'audio/mpeg',buffer:Buffer.alloc(27_000_000)});
  await page.locator('#material-save').click();
  await page.getByText(/超过单份上传上限/).waitFor();
  await page.getByRole('button',{name:'清空已选文件'}).click();
  await page.getByLabel('飞书原件链接',{exact:true}).fill('https://evilfeishu.cn/file/boxcFakeInvalid');
  await page.locator('#material-save').click();
  await page.getByText(/请粘贴飞书云盘文件/).waitFor();
  await page.getByLabel('飞书原件链接',{exact:true}).fill('https://workshop.feishu.cn/file/boxcLongAudio?from=share');
  await page.locator('#material-save').click();
  await page.getByText('已登记链接，待核对文件清单').waitFor();
  const {records:linked}=await (await owner.request.get(home+'/api/materials?q=现场长录音')).json();
  assert.equal(linked.length,1);
  assert.equal(linked[0].files.length,0);
  const newRoot=home+'/api/materials/record/'+linked[0].id+'/drive-links';
  assert.equal((await other.request.get(newRoot)).status(),404);
  assert.equal((await (await owner.request.get(newRoot)).json()).links[0].url,'https://workshop.feishu.cn/file/boxcLongAudio');

  const saveLinked=async (key,url)=>owner.request.post(home+'/api/materials/upload',{
    headers:{'Idempotency-Key':key},multipart:{metadata:JSON.stringify({...data,title:'提交重试测试',drive_url:url})}
  });
  const key=randomUUID();
  assert.equal((await saveLinked(key,'https://evilfeishu.cn/file/boxcFakeInvalid')).status(),400);
  const created=await saveLinked(key,'https://workshop.feishu.cn/drive/folder/fldcDirectLink');
  assert.equal(created.status(),201);
  const replayed=await saveLinked(key,'https://workshop.feishu.cn/drive/folder/fldcDirectLink?from=share');
  assert.equal(replayed.status(),201);
  assert.equal((await replayed.json()).record.id,(await created.json()).record.id);
  assert.equal((await saveLinked(key,'https://workshop.feishu.cn/file/boxcOtherFile')).status(),409);

  assert.deepEqual(errors,[]);
  console.log('飞书 77 项清单分页、失败保留上次结果、差异、单文件、隔离、断开和轻量导出通过');
} finally {
  await browser.close();
  await new Promise(resolve=>server.close(resolve));
  service.close();
  rmSync(directory,{recursive:true,force:true});
}
