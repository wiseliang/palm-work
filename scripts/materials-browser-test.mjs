import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { createApp } from '../server/app.mjs';
import { mkdtempSync, rmSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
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
  await register(intruder, 'other_demo');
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
  await page.locator('#material-save').click();
  await page.locator('#material-dialog').waitFor({state:'hidden'});
  await page.locator('#nav-materials').click();
  await page.locator('.material-record').waitFor();
  await page.locator('.material-cover').waitFor();
  assert.equal(await page.locator('#material-count').textContent(), '共 1 条资料');
  const record = (await (await owner.request.get(url + '/api/materials')).json()).records[0];
  assert.equal(record.task_id,task.id);
  assert.equal(record.representative,record.files[0].id);
  assert.equal(record.files[1].name,'签到记录.csv');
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
  await page.locator('#material-add').click();
  await page.locator('#material-title').fill('设备检查照片（示例）');
  await page.locator('#material-date').fill(year + '-02-15');
  await page.locator('#material-outcome').fill('待补充对应项目。');
  await page.locator('#material-files').setInputFiles([{ name:'巡检示意图.png',mimeType:'image/png',buffer:readFileSync(picture) }]);
  await page.locator('#material-save').click();
  await page.locator('#material-dialog').waitFor({state:'hidden'});
  await page.locator('#material-list button').nth(1).waitFor();
  await page.locator('#material-pending').check();
  await page.getByRole('button',{name:/设备检查照片/}).waitFor();
  await page.getByRole('button',{name:/安全培训与应急演练/}).waitFor({state:'hidden'});
  await page.locator('#material-pending').uncheck();
  await page.getByRole('button',{name:/安全培训与应急演练/}).waitFor();
  for (const width of [320,393,768,1280]) {
    await page.setViewportSize({width,height:852});
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  }
  await page.setViewportSize({width:393,height:852});
  await page.locator('#toast').waitFor({state:'hidden'});
  await page.locator('#material-pending').blur();
  await page.screenshot({path:path.join(output,'掌心工作簿_年度资料库预览.png'),fullPage:true});
  const filterBounds = await page.locator('#material-filters').boundingBox();
  const summaryBounds = await page.locator('.material-summary').boundingBox();
  await page.screenshot({path:path.join(output,'export-controls.png'),clip:{
    x:filterBounds.x, y:filterBounds.y, width:filterBounds.width,
    height:summaryBounds.y + summaryBounds.height - filterBounds.y
  }});
  const expected = page.waitForEvent('download');
  await page.locator('#material-export').click();
  const file = await expected;
  assert.match(file.suggestedFilename(), /\.zip$/);
  const packageFile = path.join(output,'掌心工作簿_年度资料样包.zip');
  await file.saveAs(packageFile);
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
    assert ledger['附件清单'].max_row == 4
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
  assert.deepEqual(errors,[]);
  console.log('资料库回归通过：归档事项关联、多文件上传、代表照片、待整理、隔离、原件、年度包和快照验证。');
} finally {
  await browser.close();
  await new Promise(resolve => server.close(resolve));
  service.close();
  rmSync(temp,{force:true,recursive:true});
}
