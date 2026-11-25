import {chromium} from 'playwright-core';
import {createApp} from '../server/app.mjs';
import {mkdtempSync,rmSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
const dir=mkdtempSync(path.join(tmpdir(),'pw-auth-browser-'));
const instance=createApp({dataDir:dir,initialPassword:'Private-owner-12345',basePath:'',webDir:process.env.PALM_WORK_WEB_DIR});
const server=instance.app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
const base='http://127.0.0.1:'+server.address().port;
const browser=await chromium.launch({executablePath:'/usr/bin/google-chrome',headless:true,args:['--no-sandbox','--disable-dev-shm-usage','--disable-gpu','--renderer-process-limit=2']});
const context=await browser.newContext({viewport:{width:393,height:852},isMobile:true,hasTouch:true,acceptDownloads:true});
const p=await context.newPage(),errors=[];p.on('pageerror',e=>errors.push(e.message));
const output=path.resolve(process.env.PALM_WORK_SCREENSHOTS??'build');mkdirSync(output,{recursive:true});
const ack=async()=>{assert.equal(await p.locator('#finish-recovery').isEnabled(),true);await p.locator('#finish-recovery').click();await p.locator('#recovery-dialog').waitFor({state:'hidden'});await p.waitForFunction(()=>document.querySelector('#saved-recovery-code').value==='');};
const logout=async()=>{await p.locator('#settings-button').click();await p.locator('#logout-button').click();await p.locator('#login-view').waitFor();};
async function registration(username,name){await p.locator('#auth-register-tab').click();await p.locator('#register-username').fill(username);await p.locator('#register-name').fill(name);await p.locator('#register-password').fill('Browser-private-12345');await p.locator('#register-confirm').fill('Browser-private-12345');await p.locator('#register-form button[type=submit]').click();await p.locator('#recovery-dialog').waitFor();const code=await p.locator('#saved-recovery-code').inputValue();await ack();await p.locator('.empty').waitFor();return code;}
try{
  await p.goto(base+'/');await p.locator('#login-form').waitFor();
  await p.locator('#auth-login-tab').press('ArrowRight');await p.locator('#register-form').waitFor();
  await p.locator('#auth-register-tab').press('Home');await p.locator('#login-form').waitFor();
  for(const mode of ['login','register','recover']){
    if(mode==='register')await p.locator('#auth-register-tab').click();
    if(mode==='recover'){await p.locator('#auth-login-tab').click();await p.locator('#forgot-password').click();}
    for(const width of [320,393,768,1280]){await p.setViewportSize({width,height:852});assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),mode+'无横向溢出'+width);}
    await p.setViewportSize({width:393,height:852});
    await p.screenshot({path:path.join(output,`掌心工作簿_${{login:'登录',register:'注册',recover:'找回密码'}[mode]}页面.png`),fullPage:true});
  }
  await p.locator('#back-to-login').click();
  await p.locator('#login-username').fill('missing_user');await p.locator('#login-password').fill('Wrong-pass-12345');await p.locator('#login-form button[type=submit]').click();await p.getByText('账号或密码不正确',{exact:true}).waitFor();assert.equal(await p.locator('#login-username').inputValue(),'missing_user');
  await p.locator('[data-password=login-password]').click();assert.equal(await p.locator('#login-password').getAttribute('type'),'text');await p.locator('[data-password=login-password]').click();
  await p.locator('#auth-register-tab').click();await p.locator('#register-username').fill('alice');await p.locator('#register-password').fill('Browser-private-12345');await p.locator('#register-confirm').fill('Different-pass-12345');await p.locator('#register-form button[type=submit]').click();await p.getByText('两次输入的密码不一致',{exact:true}).waitFor();
  const codeA=await registration('alice','小林');assert.ok(codeA.length>=32);
  await p.locator('#new-task').click();await p.locator('#task-title').fill('小林的私人待办');await p.locator('#task-form button[type=submit]').click();await p.getByRole('button',{name:'小林的私人待办',exact:true}).waitFor();
  await p.locator('#settings-button').click();assert.equal(await p.locator('#account-name').textContent(),'小林');assert.equal(await p.locator('#account-username').textContent(),'账号：alice');await p.locator('#logout-button').click();await p.locator('#login-view').waitFor();assert.equal(await p.locator('#task-list').textContent(),'');
  await registration('bob','小周');assert.equal(await p.getByRole('button',{name:'小林的私人待办',exact:true}).count(),0);await logout();
  await p.locator('#forgot-password').click();await p.locator('#recover-username').fill('alice');await p.locator('#recover-code').fill(codeA);await p.locator('#recover-password').fill('Recovered-private-12345');await p.locator('#recover-confirm').fill('Recovered-private-12345');await p.locator('#recover-form button[type=submit]').click();await p.locator('#recovery-dialog').waitFor();const newCode=await p.locator('#saved-recovery-code').inputValue();assert.notEqual(newCode,codeA);await ack();await p.getByRole('button',{name:'小林的私人待办',exact:true}).waitFor();
  await p.reload();await p.getByRole('button',{name:'小林的私人待办',exact:true}).waitFor();
  // Another tab switches the same cookie jar to bob. Old alice screen must clear
  // before accepting a response authenticated as bob.
  const response=await context.request.post(base+'/api/login',{data:{username:'bob',password:'Browser-private-12345'}});assert.equal(response.status(),200);
  await p.locator('#refresh-button').click();await p.locator('#login-view').waitFor();assert.equal(await p.locator('#task-list').textContent(),'');
  assert.deepEqual(errors,[]);console.log('账号浏览器回归通过：登录/注册/找回页适配、错误保留、显示密码、注册直入、恢复码可直接跳过、账号显示、退出清理、多账号隔离、密码找回、刷新保留及跨标签切换保护。');
}finally{await browser.close();await new Promise(r=>server.close(r));instance.close();rmSync(dir,{recursive:true,force:true});}
