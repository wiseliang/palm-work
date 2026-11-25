import {chromium} from 'playwright-core';
import {createApp} from '../server/app.mjs';
import {mkdtempSync,rmSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
const dir=mkdtempSync(path.join(tmpdir(),'pw-browser-'));
const service=createApp({dataDir:dir,initialPassword:'Initial-browser-123',basePath:'',webDir:process.env.PALM_WORK_WEB_DIR});
const server=service.app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
const browser=await chromium.launch({executablePath:'/usr/bin/google-chrome',headless:true,args:['--no-sandbox','--disable-dev-shm-usage','--disable-gpu','--renderer-process-limit=2']});
const context=await browser.newContext({viewport:{width:393,height:852},isMobile:true,hasTouch:true,acceptDownloads:true});
const page=await context.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.message));
const screenshotDir=process.env.PALM_WORK_SCREENSHOTS??path.resolve('build');mkdirSync(screenshotDir,{recursive:true});
try{
  await page.goto('http://127.0.0.1:'+server.address().port+'/');
  await page.locator('#login-username').fill('owner');await page.locator('#login-password').fill('Initial-browser-123');await page.locator('#login-form button[type=submit]').click();
  await page.getByText('首次使用，请设置新密码').waitFor();
  await page.locator('#old-password').fill('Initial-browser-123');await page.locator('#new-password').fill('Private-browser-456');await page.locator('#confirm-password').fill('Private-browser-456');await page.locator('#password-form button[type=submit]').click();await page.locator('#password-dialog').waitFor({state:'hidden'});await page.locator('#finish-recovery').click();
  await page.locator('.empty').waitFor();
  async function create(title,needsReport=false){await page.locator('#new-task').click();await page.locator('#task-title').fill(title);await page.locator('#task-notes').fill('核对进展，补充本周完成情况。');if(needsReport){await page.locator('#task-needs-report').check();await page.locator('#task-report-to').fill('部门负责人');}await page.locator('#task-form button[type=submit]').click();await page.locator('#task-dialog').waitFor({state:'hidden'});await page.getByRole('button',{name:title,exact:true}).waitFor();}
  await create('核对本周工作进展',true);
  await create('整理明天的会议材料');
  const malicious='<img src=x onerror="alert(1)">';await create(malicious);assert.equal(await page.locator('#task-list img').count(),0);
  await page.getByRole('button',{name:'完成：'+malicious,exact:true}).click();await page.getByRole('button',{name:malicious,exact:true}).waitFor({state:'hidden'});
  await page.getByRole('button',{name:'编辑：整理明天的会议材料',exact:true}).click();await page.locator('#task-title').fill('整理明天的会议资料');await page.locator('#task-form button[type=submit]').click();await page.getByRole('button',{name:'整理明天的会议资料',exact:true}).waitFor();
  await page.getByRole('button',{name:'完成：核对本周工作进展',exact:true}).click();await page.getByRole('button',{name:'核对本周工作进展',exact:true}).waitFor({state:'hidden'});
  await page.locator('#report-tab').click();await page.getByRole('button',{name:'核对本周工作进展',exact:true}).waitFor();
  await page.getByRole('button',{name:'已汇报：核对本周工作进展',exact:true}).click();await page.getByRole('button',{name:'核对本周工作进展',exact:true}).waitFor({state:'hidden'});
  await page.locator('#archive-button').click();await page.getByRole('button',{name:'恢复：核对本周工作进展',exact:true}).waitFor();await page.getByRole('button',{name:'恢复：核对本周工作进展',exact:true}).click();await page.getByRole('button',{name:'恢复：核对本周工作进展',exact:true}).waitFor({state:'hidden'});
  await page.locator('#back-today').click();await page.getByRole('button',{name:'核对本周工作进展',exact:true}).waitFor();
  await page.locator('#export-button').click();const downloadPromise=page.waitForEvent('download');await page.locator('#export-form button[type=submit]').click();const download=await downloadPromise;assert.match(download.suggestedFilename(),/\.xlsx$/);assert.equal(await download.failure(),null);await page.locator('#export-dialog [data-close]').click();
  await page.locator('#todo-tab').click();
  // Unavailable server must leave visible records and explain stale data.
  await context.route('**/api/v1/tasks?**',r=>r.abort());await page.locator('#refresh-button').click();await page.locator('#load-error:not([hidden])').waitFor();await page.getByRole('button',{name:'整理明天的会议资料',exact:true}).waitFor();await context.unroute('**/api/v1/tasks?**');await page.locator('#refresh-button').click();await page.locator('#load-error').waitFor({state:'hidden'});
  for(const width of [320,393,768,1280]){await page.setViewportSize({width,height:852});assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),'页面无横向溢出 '+width);}
  await page.setViewportSize({width:393,height:852});
  await page.waitForTimeout(1000);await page.locator('#toast').evaluate(e=>e.hidden=true);
  await page.screenshot({path:path.join(screenshotDir,'掌心工作簿_界面预览.png'),fullPage:true});
  await page.reload();await page.getByRole('button',{name:'整理明天的会议资料',exact:true}).waitFor();
  await page.locator('#settings-button').click();await page.getByText('尚未启用联动令牌',{exact:true}).waitFor();await page.locator('#logout-button').click();await page.locator('#login-view').waitFor();assert.equal(await page.locator('#task-list').textContent(),'');
  assert.deepEqual(errors,[]);console.log('浏览器回归通过：首次改密、新增/编辑、文本安全、两阶段归档、恢复、Excel下载、网络失败保留、刷新持久化、退出清理；320/393/768/1280px无横向溢出。');
}finally{await browser.close();await new Promise(r=>server.close(r));service.close();rmSync(dir,{recursive:true,force:true});}
