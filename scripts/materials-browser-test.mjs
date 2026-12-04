import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { createApp } from '../server/app.mjs';
import { mkdtempSync, rmSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';

const temp = mkdtempSync(path.join(tmpdir(), 'palm-material-'));
const output = path.resolve(process.env.PALM_WORK_MATERIAL_OUTPUT ?? 'build/materials-test');
mkdirSync(output, {recursive: true});
const service = createApp({dataDir: temp, basePath: '', initialPassword: 'initial-test-1234'});
const server = service.app.listen(0, '127.0.0.1');
await new Promise(resolve => server.once('listening', resolve));
const url = 'http://127.0.0.1:' + server.address().port;
const browser = await chromium.launch({executablePath:'/usr/bin/google-chrome', args:['--no-sandbox','--disable-dev-shm-usage']});
try {
  const owner = await browser.newContext({viewport: {width: 393, height: 852}, isMobile: true, hasTouch: true, acceptDownloads: true});
  const intruder = await browser.newContext();
  const register = async (context, username) => {
    const user = await context.request.post(url + '/api/register', {data: {username,password:'example-1234',passwordConfirm:'example-1234'}});
    assert.equal(user.status(), 201);
    return (await user.json()).user.id;
  };
  const ownerId = await register(owner, 'archive_demo');
  const intruderId = await register(intruder, 'other_demo');
  const year = new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai',year:'numeric'}).format(new Date());
  const today = year + '-01-06';
  const taskResponse = await owner.request.post(url + '/api/v1/tasks',{data:{title:'安全培训与应急演练（示例）',planned_date:today}});
  const task = (await taskResponse.json()).task;
  assert.equal(taskResponse.status(), 201);
  await owner.request.patch(url + '/api/v1/tasks/' + task.id,{data:{action:'complete',version:task.version}});
  const picture = path.join(temp, 'fixture.png');
  execFileSync('/usr/bin/python3',['-c',`
from PIL import Image, ImageDraw
import sys
image = Image.new('RGB', (720, 480), '#dceafa')
draw = ImageDraw.Draw(image)
draw.rectangle((72,58,648,318), fill='#f6fbff', outline='#6593bd', width=8)
draw.line([(150,210),(250,120),(348,230),(425,170),(548,245)], fill='#7099b0', width=12)
for x in (168, 349, 530):
    draw.ellipse((x-23,299,x+23,345), fill='#255fad')
    draw.rounded_rectangle((x-42,350,x+42,440), radius=15, fill='#4b7393')
image.save(sys.argv[1])
`,picture]);
  const page = await owner.newPage();
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  await page.goto(url);
  await page.locator('#archive-button').click();
  await page.getByRole('button', {name: task.title, exact: true}).click();
  await page.locator('#detail-dialog').screenshot({path:path.join(output,'task-detail.png')});
  await page.locator('#detail-materials').click();
  await page.locator('#material-dialog').waitFor();
  assert.equal(await page.locator('#material-title').inputValue(), task.title);
  assert.equal(await page.locator('#material-task').inputValue(), task.id);
  await page.locator('#material-date').fill(today);
  await page.locator('#material-project').fill('安全与培训');
  await page.locator('#material-outcome').fill('完成培训和应急演练，留存现场素材与签到记录。');
  const csv = Buffer.from('姓名,签到\n示例人员,已签到\n');
  await page.locator('#material-files').setInputFiles([
    {name:'现场示意图.png',mimeType:'image/png',buffer:readFileSync(picture)},
    {name:'签到记录.csv',mimeType:'text/csv',buffer:csv}
  ]);
  await page.locator('#material-cover').selectOption('new:0');
  await page.locator('#material-dialog').screenshot({path:path.join(output,'add-material.png')});
  let retryKey;
  const uploadRule = '**/api/materials/upload';
  await owner.route(uploadRule, route => {
    retryKey = route.request().headers()['idempotency-key'];
    return route.fulfill({status: 503,json: {error:'附件上传连接中断'}});
  });
  await page.locator('#material-save').click();
  await page.getByRole('button', {name:'继续上传'}).waitFor();
  assert.equal(await page.locator('#material-selected').getByText('待重试').count(), 2);
  assert.equal(await page.locator('#material-title').inputValue(), task.title);
  assert.ok(retryKey);
  await owner.unroute(uploadRule);
  const retry = page.waitForRequest(request => request.url().endsWith('/api/materials/upload'));
  await page.locator('#material-save').click();
  assert.equal((await retry).headers()['idempotency-key'],retryKey);
  await page.locator('#material-dialog').waitFor({state:'hidden'});
  await page.locator('#nav-materials').click();
  await page.locator('.material-record').waitFor();
  assert.ok(await page.locator('#material-filter-fields').isHidden());
  await page.locator('#nav-review').click();
  await page.locator('#material-overview').getByText('月度资料').waitFor();
  await page.locator('#material-overview').getByRole('button',{name:'预览 现场示意图.png'}).waitFor();
  await page.locator('#material-overview').getByRole('button',{name:'1 月，1 条资料'}).click();
  assert.equal(await page.locator('#material-month').inputValue(),'01');
  await page.locator('#material-review-title').getByText(/1 月.*全部项目/).waitFor();
  await page.getByRole('button',{name:'生成回顾提纲'}).click();
  await page.getByRole('button',{name:'复制提纲'}).waitFor();
  await page.waitForFunction(title=>document.querySelector('#material-review-text').value.includes(title),task.title);
  assert.match(await page.locator('#material-review-text').inputValue(),/共 1 条资料/);
  await page.locator('#material-review-text').fill('修改后的提纲');
  const testScope=new URLSearchParams({year:await page.locator('#material-year').inputValue(),month:'01'});
  const reviewEndpoint=url+'/api/v1/review?'+testScope;
  const tokenURL=url+'/api/integration';
  const issue=async(ctx,scope)=>(await ctx.request.post(tokenURL,{data:{scope}})).json();
  const tokenHeader=token=>({Authorization:'Bearer '+token});
  const {token:taskToken}=await issue(owner,'read');
  const {token:reviewToken}=await issue(owner,'review');
  const {token:outsiderToken}=await issue(intruder,'review');
  const useToken=(route,token)=>owner.request.get(route,{headers:tokenHeader(token)});
  const reviewResponse=await useToken(reviewEndpoint,reviewToken);
  assert.equal(reviewResponse.status(),200);
  assert.equal((await reviewResponse.json()).rows[0].title,task.title);
  assert.equal((await useToken(reviewEndpoint,taskToken)).status(),403);
  assert.deepEqual((await (await useToken(reviewEndpoint,outsiderToken)).json()).rows,[]);
  assert.equal((await useToken(url+'/api/v1/tasks',reviewToken)).status(),403);
  assert.equal((await useToken(url+'/api/v1/tasks',taskToken)).status(),200);
  assert.equal((await owner.request.post(reviewEndpoint,{headers:tokenHeader(reviewToken),data:{}})).status(),403);
  assert.equal((await owner.request.post(tokenURL+'/revoke',{data:{scope:'review'}})).status(),200);
  assert.equal((await useToken(reviewEndpoint,reviewToken)).status(),401);
  assert.equal((await useToken(url+'/api/v1/tasks',taskToken)).status(),200);
  await page.locator('#material-review-dialog [data-close]').click();
  await page.locator('#material-overview-tab').click();
  await page.getByRole('button',{name:'项目，1，查看项目分布'}).click();
  assert.equal(await page.evaluate(()=>document.activeElement.id),'material-project-overview');
  const projectButton=page.locator('#material-overview .overview-project').first();
  await projectButton.click();
  await page.getByRole('button',{name:'生成回顾提纲'}).waitFor();
  const emptyReview=await intruder.request.get(url+'/api/materials/review?year='+await page.locator('#material-year').inputValue()).then(r=>r.json());
  assert.deepEqual(emptyReview.rows,[]);
  await page.locator('#material-filter-toggle').click();
  await page.locator('#material-month').selectOption('');
  await page.locator('#material-project-filter').selectOption('');
  await page.locator('#material-list-tab').click();
  await page.locator('.material-record').waitFor();
  await page.locator('.material-cover').waitFor();
  assert.equal(await page.locator('#material-count').textContent(), '共 1 条资料');
  const record = (await (await owner.request.get(url + '/api/materials')).json()).records[0];
  assert.equal(record.task_id,task.id);
  assert.equal(record.representative,record.files[0].id);
  assert.equal(record.files[1].name,'签到记录.csv');
  await page.locator('.material-record').click();
  await page.getByRole('dialog', {name:'资料详情'}).waitFor();
  assert.ok((await page.locator('#material-detail-body').textContent()).includes('本地'));
  await page.getByRole('button',{name:'打包下载 ZIP',exact:true}).click();
  const downloadDialog=page.getByRole('dialog',{name:'导出任务'});
  await downloadDialog.waitFor();
  const recordZip=page.waitForEvent('download');
  await downloadDialog.getByRole('link',{name:'保存资料 ZIP',exact:true}).click();
  const singleDownload=await recordZip;
  assert.equal(singleDownload.suggestedFilename(),record.title+'.zip');
  assert.equal(await singleDownload.failure(),null);
  await downloadDialog.locator('.form-actions [data-close]').click();
  await page.locator('.material-record').click();
  await page.getByRole('button', {name:'预览', exact:true}).click();
  await page.getByRole('dialog', {name:'附件预览'}).waitFor();
  await page.locator('#material-preview-body img').evaluate(img => img.decode());
  await page.locator('#material-preview-dialog [data-close]').click();
  await page.locator('#material-edit').click();
  assert.equal(await page.locator('#material-title').inputValue(), record.title);
  await page.locator('#material-dialog [data-close]').click();
  const foreignList = await (await intruder.request.get(url + '/api/materials')).json();
  assert.equal(foreignList.total,0);
  assert.equal((await intruder.request.get(url + '/api/materials/files/' + record.files[0].id)).status(),404);
  assert.equal((await intruder.request.get(url + '/api/materials/task/' + task.id)).status(),404);
  assert.equal((await intruder.request.get(url + '/api/materials/export?year=' + year + '&account=' + ownerId)).status(),409);
  const rejected = await owner.request.post(url + '/API/materials/upload', {
    headers: {origin:'https://other.example'},
    multipart: {metadata:'{}'}
  });
  assert.equal(rejected.status(),403);
  const malformed = await owner.request.post(url + '/api/materials/upload', {multipart:{metadata:'{' }});
  assert.equal(malformed.status(),400);
  const downloaded = await owner.request.get(url + '/api/materials/files/' + record.files[1].id);
  assert.deepEqual(await downloaded.body(),csv);
  await page.locator('#nav-materials').click();
  await page.locator('#material-add').click();
  await page.locator('#material-title').fill('设备检查照片（示例）');
  await page.locator('#material-date').fill(year + '-02-15');
  await page.locator('#material-outcome').fill('待补充对应项目。');
  const wav = Buffer.alloc(44+800);
  wav.write('RIFF',0); wav.writeUInt32LE(wav.length-8,4);
  wav.write('WAVEfmt ',8); wav.writeUInt32LE(16,16); wav.writeUInt16LE(1,20); wav.writeUInt16LE(1,22);
  wav.writeUInt32LE(8000,24); wav.writeUInt32LE(8000,28); wav.writeUInt16LE(1,32); wav.writeUInt16LE(8,34);
  wav.write('data',36); wav.writeUInt32LE(800,40); wav.fill(128,44);
  await page.locator('#material-files').setInputFiles([
    {name:'巡检示意图.png',mimeType:'image/png',buffer:readFileSync(picture)},
    {name:'现场录音.wav',mimeType:'audio/wav',buffer:wav}
  ]);
  await page.locator('#material-save').click();
  await page.locator('#material-dialog').waitFor({state:'hidden'});
  await page.locator('#material-list button').nth(1).waitFor();
  await page.getByRole('button',{name:/设备检查照片/}).click();
  await page.getByRole('button',{name:'播放',exact:true}).click();
  await page.waitForFunction(()=>document.querySelector('#material-preview-body audio')?.readyState>=2);
  await page.locator('#material-preview-dialog [data-close]').click();
  await page.locator('#material-detail-dialog [data-close]').click();
  await page.locator('#material-pending').check();
  await page.getByRole('button',{name:/设备检查照片/}).waitFor();
  await page.getByRole('button',{name:/安全培训与应急演练/}).waitFor({state:'hidden'});
  await page.locator('#material-pending').uncheck();
  await page.locator('#material-filter-toggle').click();
  await page.locator('#material-type').selectOption('audio');
  await page.getByRole('button',{name:/安全培训与应急演练/}).waitFor({state:'hidden'});
  await page.getByRole('button',{name:/设备检查照片/}).waitFor();
  await page.locator('#material-type').selectOption('');
  await page.getByRole('button',{name:/安全培训与应急演练/}).waitFor();
  for (const width of [320,393,768,1280]) {
    await page.setViewportSize({width,height:852});
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  }
  await page.setViewportSize({width:393,height:852});
  await page.locator('#toast').waitFor({state:'hidden'});
  await page.locator('#material-pending').blur();
  await page.screenshot({path:path.join(output,'掌心工作簿_年度资料库预览.png'),fullPage:true});
  await page.locator('#nav-review').click();
  await page.locator('#material-review-actions summary').click();
  await page.locator('#material-export').click();
  await page.getByRole('dialog', {name:'导出年度资料包'}).waitFor();
  assert.ok((await page.locator('#annual-scope').textContent()).includes(year));
  await page.locator('#annual-dialog').screenshot({path:path.join(output,'export-controls.png')});
  await page.locator('#annual-full').check();
  await page.locator('#annual-generate').click();
  await page.locator('#annual-status').getByText('已提交',{exact:false}).waitFor();
  await page.locator('#annual-dialog [data-close]').first().click();
  await page.reload();
  await page.locator('#settings-button').click();
  await page.locator('#material-export-jobs').click();
  const completed = page.getByRole('link',{name:'保存年度 ZIP'});
  await completed.waitFor();
  const foreignExport = await intruder.request.get(url+'/'+(await completed.getAttribute('href')).split('?')[0]+'?account='+intruderId);
  assert.equal(foreignExport.status(),404);
  const expected = page.waitForEvent('download');
  await completed.click();
  const file = await expected;
  assert.match(file.suggestedFilename(),/\.zip$/);
  const packageFile = path.join(output,'掌心工作簿_年度资料样包.zip');
  await file.saveAs(packageFile);
  await page.locator('#annual-dialog [data-close]').first().click();
  execFileSync('/usr/bin/python3',['-c',`
from zipfile import ZipFile
from io import BytesIO
from docx import Document
from openpyxl import load_workbook
import sys
with ZipFile(sys.argv[1]) as bundle:
    assert bundle.testzip() is None
    names = bundle.namelist()
    report = Document(BytesIO(bundle.read(next(n for n in names if n.endswith('.docx')))))
    assert len(report.inline_shapes) == 2
    ledger = load_workbook(BytesIO(bundle.read(next(n for n in names if n.endswith('.xlsx')))))
    assert ledger['年度台账'].max_row == 3
    assert ledger['附件清单'].max_row == 5
    for row in ledger['附件清单'].iter_rows(min_row=2):
        assert row[5].hyperlink.target in names
    original = next(n for n in names if n.endswith('签到记录.csv'))
    assert bundle.read(original).decode() == '姓名,签到\\n示例人员,已签到\\n'
`,packageFile]);
  execFileSync('/usr/bin/python3',['scripts/backup.py',temp],{stdio:'pipe'});
  const backup = path.join(temp,'backups',readdirSync(path.join(temp,'backups'))[0]);
  assert.deepEqual(readFileSync(path.join(backup,'material-files',record.files[1].id)),csv);
  const removed = await owner.request.post(url + '/api/materials/' + record.id + '/files/' + record.files[1].id + '/remove',{data:{version:record.version}});
  assert.equal(removed.status(),200);
  assert.equal((await owner.request.get(url + '/api/materials/files/' + record.files[1].id)).status(),404);
  assert.deepEqual(readFileSync(path.join(backup,'material-files',record.files[1].id)),csv);
  await page.locator('#nav-materials').click();
  await page.locator('#material-add').click();
  await page.locator('#material-title').fill('批量上传 80 MiB');
  const largeFiles = Array.from({length:4},(_,index)=>path.join(temp, '附件 ' + (index + 1) + '.txt'));
  for (const [index,name] of largeFiles.entries()) writeFileSync(name, Buffer.alloc(20 * 1024 ** 2,65+index));
  await page.locator('#material-files').setInputFiles([...largeFiles, picture]);
  await page.locator('#material-cover').selectOption('new:4');
  const editBatch = /\/api\/materials\/[a-f0-9-]+\/upload$/;
  let lastKey;
  const loseResponse = (request, response) => {
    if (request.method !== 'POST' || !editBatch.test(request.url)) return;
    lastKey = request.headers['idempotency-key'];
    const end = response.end;
    response.end = function (...args) {
      if (response.statusCode === 200) return response.destroy();
      return end.apply(response, args);
    };
  };
  server.prependListener('request', loseResponse);
  await page.locator('#material-save').click();
  await page.getByRole('button',{name:'继续上传'}).waitFor();
  assert.equal(await page.locator('#material-selected').getByText('已保存').count(),3);
  assert.equal(await page.locator('#material-selected').getByText('待重试').count(),2);
  server.removeListener('request', loseResponse);
  const lastBatch = page.waitForRequest(request=>editBatch.test(request.url()));
  await page.locator('#material-save').click();
  assert.equal((await lastBatch).headers()['idempotency-key'],lastKey);
  await page.locator('#material-dialog').waitFor({state:'hidden'});
  const batchRecords = (await (await owner.request.get(url + '/api/materials?search=80')).json()).records;
  const batchRecord = batchRecords.find(item=>item.title==='批量上传 80 MiB');
  assert.equal(batchRecord.files.length,5);
  assert.equal(batchRecord.files.reduce((total,file)=>total+file.size,0),80 * 1024 ** 2 + readFileSync(picture).length);
  assert.equal(batchRecord.representative,batchRecord.files[4].id);
  // Build a minimal two-page PDF so the result must identify the matching page.
  const pdfObjects=[
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Resources << /Font << /F1 7 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Resources << /Font << /F1 7 0 R >> >> /Contents 6 0 R >>',
    ...['First page','Quarterly safety checkpoint'].map(value=>{
      const stream='BT /F1 12 Tf 36 240 Td ('+value+') Tj ET';
      return '<< /Length '+stream.length+' >>\nstream\n'+stream+'\nendstream';
    }),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'
  ];
  let pdf='%PDF-1.4\n';
  const offsets=[];
  for (const [index,object] of pdfObjects.entries()) {
    offsets.push(String(pdf.length).padStart(10,'0')+' 00000 n \n');
    pdf+=(index+1)+' 0 obj\n'+object+'\nendobj\n';
  }
  const xref=pdf.length;
  pdf+='xref\n0 '+(pdfObjects.length+1)+'\n0000000000 65535 f \n'+offsets.join('')+
    'trailer\n<< /Size '+(pdfObjects.length+1)+' /Root 1 0 R >>\nstartxref\n'+xref+'\n%%EOF\n';
  const documentFile=path.join(temp,'正文.docx');
  execFileSync('/usr/bin/python3',['-c',
    "import sys; from docx import Document; doc=Document(); doc.add_paragraph('备用水泵复测合格'); doc.save(sys.argv[1])",documentFile]);
  const indexedUpload=new FormData();
  indexedUpload.append('metadata',JSON.stringify({title:'正文搜索测试',occurred:today}));
  indexedUpload.append('files',new Blob([pdf],{type:'application/pdf'}),'现场报告.pdf');
  indexedUpload.append('files',new Blob([readFileSync(documentFile)]),'交接说明.docx');
  const indexed=await owner.request.post(url+'/api/materials/upload',{multipart:indexedUpload});
  assert.equal(indexed.status(),201);
  const indexedRecord=(await indexed.json()).record;
  const findBody=async (context,keyword)=>(await context.request.get(url+'/api/materials?'+
    new URLSearchParams({year:today.slice(0,4),q:keyword}))).json();
  let hits;
  for (let attempt=0;attempt<28;attempt++) {
    const word=await findBody(owner,'水泵复测');
    hits=await findBody(owner,'safety checkpoint');
    if (word.total&&hits.total) break;
    await new Promise(resolve=>setTimeout(resolve,700));
  }
  assert.equal((await findBody(owner,'水泵复测')).total,1);
  assert.equal(hits.records[0]?.textMatches[0]?.section,2);
  assert.equal((await findBody(intruder,'safety checkpoint')).total,0);
  await page.locator('#material-search').fill('safety checkpoint');
  await page.locator('#material-search').press('Enter');
  await page.getByRole('button',{name:/正文搜索测试/}).click();
  await page.getByText('现场报告.pdf · 第 2 页',{exact:true}).waitFor();
  assert.match(await page.getByRole('link',{name:'打开命中页'}).getAttribute('href'),/#page=2$/);
  await page.locator('#material-detail-dialog [data-close]').click();
  assert.equal((await owner.request.post(url+'/api/materials/'+indexedRecord.id+'/files/'+indexedRecord.files[0].id+'/remove',{
    data:{version:indexedRecord.version}
  })).status(),200);
  assert.equal((await findBody(owner,'safety checkpoint')).total,0);
  const scanImage=path.join(temp,'scan-photo.jpg');
  const scanPdf=path.join(temp,'scan.pdf');
  execFileSync('/usr/bin/python3',['-c',`
from PIL import Image, ImageDraw, ImageFont
import sys
font = ImageFont.truetype('/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc', 84, index=2)
photo = Image.new('RGB', (1280, 760), 'white')
ImageDraw.Draw(photo).text((55, 240), '现场设备巡检', fill='black', font=font)
photo.save(sys.argv[1], quality=92)
first = Image.new('RGB', (1300, 800), 'white')
second = first.copy()
ImageDraw.Draw(first).text((55, 240), 'First scanned page', fill='black', font=font)
ImageDraw.Draw(second).text((55, 240), 'Electrical inspection', fill='black', font=font)
first.save(sys.argv[2], save_all=True, append_images=[second], resolution=144)
`,scanImage,scanPdf]);
  const scanUpload=new FormData();
  scanUpload.append('metadata',JSON.stringify({title:'扫描附件测试',occurred:today}));
  scanUpload.append('files',new Blob([readFileSync(scanImage)],{type:'image/jpeg'}),'现场照片.jpg');
  scanUpload.append('files',new Blob([readFileSync(scanPdf)],{type:'application/pdf'}),'纸质报告.pdf');
  assert.equal((await owner.request.post(url+'/api/materials/upload',{multipart:scanUpload})).status(),201);
  let scanHits, photoHits;
  for (let attempt=0;attempt<30;attempt++) {
    scanHits=await findBody(owner,'Electrical inspection');
    photoHits=await findBody(owner,'设备巡检');
    if (scanHits.total&&photoHits.total) break;
    await new Promise(resolve=>setTimeout(resolve,700));
  }
  assert.equal(scanHits.records[0]?.textMatches[0]?.section,2);
  assert.equal(scanHits.records[0]?.textMatches[0]?.origin,'ocr');
  assert.equal(photoHits.records[0]?.textMatches[0]?.name,'现场照片.jpg');
  assert.equal((await findBody(intruder,'设备巡检')).total,0);
  await page.locator('#material-search').fill('设备巡检');
  await page.locator('#material-search').press('Enter');
  await page.getByRole('button',{name:/扫描附件测试/}).click();
  await page.getByText('识图文字',{exact:false}).waitFor();
  await page.getByRole('button',{name:'查看图片',exact:true}).click();
  await page.locator('#material-preview-body img').waitFor();
  await page.locator('#material-preview-dialog [data-close]').click();
  await page.locator('#material-detail-dialog [data-close]').click();
  await page.locator('#nav-review').click();
  await page.locator('#material-search').fill('设备巡检');
  await page.locator('#material-search').press('Enter');
  await page.getByRole('button',{name:'生成回顾提纲'}).click();
  await page.getByRole('button',{name:'复制提纲'}).waitFor();
  await page.waitForFunction(()=>document.querySelector('#material-review-text').value.includes('扫描附件测试 [1]'));
  const cited=await page.locator('#material-review-text').inputValue();
  assert.match(cited,/扫描附件测试 \[1\]/);
  assert.match(cited,/\?material=[a-f0-9-]{36}/);
  await page.getByText('查看 1 条资料出处',{exact:true}).click();
  await page.locator('#material-review-sources').getByRole('button',{name:/纸质报告.pdf/}).click();
  await page.locator('#material-detail-dialog').getByText('附件正文命中').waitFor();
  await page.locator('#material-detail-dialog [data-close]').click();
  await page.locator('#material-review-dialog [data-close]').click();
  if (process.env.PALM_WORK_SPEECH_DIR) {
    const speech=path.join(process.env.PALM_WORK_SPEECH_DIR,'test_wavs/zh.wav');
    const uploaded=await owner.request.post(url+'/api/materials/upload',{multipart:{
      metadata:JSON.stringify({title:'值班录音样本',occurred:today}),
      files:{name:'值班安排.wav',mimeType:'audio/wav',buffer:readFileSync(speech)}
    }});
    assert.equal(uploaded.status(),201);
    const audioRecord=(await uploaded.json()).record;
    const transcriptURL=url+'/api/materials/files/'+audioRecord.files[0].id+'/transcript';
    assert.equal((await intruder.request.post(transcriptURL,{data:{}})).status(),404);
    assert.equal((await intruder.request.get(transcriptURL)).status(),404);
    await page.locator('#material-search').fill(audioRecord.title);
    await page.locator('#material-search').press('Enter');
    await page.getByRole('button',{name:/值班录音样本/}).click();
    await page.getByRole('button',{name:'转写录音',exact:true}).click();
    await page.getByRole('button',{name:'开始转写',exact:true}).click();
    await page.locator('#material-transcript-lines').getByText(/下午5点/).waitFor({timeout:35000});
    const {segments,state}=await (await owner.request.get(transcriptURL)).json();
    assert.equal(state,'done');
    assert.ok(segments[0].start>=1000);
    await page.getByRole('button',{name:/播放 00:01/}).click();
    await page.waitForFunction(()=>document.querySelector('#material-transcript-audio').currentTime>=1);
    await page.locator('#material-transcript-dialog [data-close]').click();
    await page.locator('#material-detail-dialog [data-close]').click();
    await page.locator('#material-search').fill('下午5点');
    await page.locator('#material-search').press('Enter');
    await page.getByRole('button',{name:/值班录音样本/}).click();
    await page.getByRole('button',{name:'跳到录音'}).click();
    await page.waitForFunction(()=>document.querySelector('#material-transcript-audio').currentTime>=1);
    assert.equal((await findBody(intruder,'下午5点')).total,0);
  }
  const previousYear=Number(today.slice(0,4))-1;
  const historic=await owner.request.post(url+'/api/materials/upload',{multipart:{
    metadata:JSON.stringify({title:'跨年台账记录',project:'安全与培训',occurred:previousYear+'-12-29'})
  }});
  assert.equal(historic.status(),201);
  const {token:flexToken}=await issue(owner,'review');
  const reviewBase=url+'/api/v1/review';
  const acrossYears=new URLSearchParams({from:previousYear+'-12-29',to:today,project:'安全与培训'});
  const across=await useToken(reviewBase+'?'+acrossYears,flexToken);
  assert.equal(across.status(),200);
  const {rows:crossRows}=await across.json();
  assert.ok(crossRows.some(row=>row.title==='跨年台账记录'));
  assert.ok(crossRows.some(row=>row.title===task.title));
  const allYears=await useToken(reviewBase+'?q='+encodeURIComponent('跨年台账'),flexToken);
  assert.equal((await allYears.json()).rows[0].title,'跨年台账记录');
  assert.equal((await useToken(reviewBase+'?year='+today.slice(0,4)+'&from='+today,flexToken)).status(),400);
  assert.equal((await useToken(reviewBase+'?month=01',flexToken)).status(),400);
  const indexedID=photoHits.records[0].id;
  const evidenceURL=reviewBase+'/'+indexedID+'?q='+encodeURIComponent('Electrical inspection');
  const details=await useToken(evidenceURL,flexToken);
  assert.equal(details.status(),200);
  assert.equal((await details.json()).evidence[0].section,2);
  assert.equal((await useToken(evidenceURL,outsiderToken)).status(),404);
  assert.equal((await useToken(evidenceURL,taskToken)).status(),403);
  assert.equal((await useToken(url+'/api/materials/record/'+indexedID,flexToken)).status(),401);
  assert.deepEqual(errors,[]);
  console.log('资料库回归通过：归档事项关联、多文件上传、代表照片、待整理、隔离、原件、年度包和快照验证。');
} finally {
  await browser.close();
  await new Promise(resolve => server.close(resolve));
  service.close();
  rmSync(temp,{force:true,recursive:true});
}
