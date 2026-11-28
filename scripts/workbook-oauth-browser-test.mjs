import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {chromium} from 'playwright-core';
import {createApp} from '../server/app.mjs';

const dir=mkdtempSync(path.join(tmpdir(),'palm-work-oauth-'));
const secret=randomBytes(32).toString('hex');
const redirect='https://ai.wiseliang.cloud/api/workbook/oauth/callback';
const instance=createApp({dataDir:dir,basePath:'',workbookOAuthSecret:secret});
const server=instance.app.listen(0,'127.0.0.1');
await new Promise(resolve=>server.once('listening',resolve));
const home='http://127.0.0.1:'+server.address().port;
const route=home+'/api/v1/oauth';
const browser=await chromium.launch({executablePath:'/usr/bin/google-chrome',args:['--no-sandbox','--disable-dev-shm-usage']});
try {
  const a=await browser.newContext();
  const b=await browser.newContext();
  const visitor=await browser.newContext();
  const password='test-oauth-123';
  const register=async(context,username)=>{
    const response=await context.request.post(home+'/api/register',{data:{username,password,passwordConfirm:password}});
    assert.equal(response.status(),201);
    return (await response.json()).user.id;
  };
  const idA=await register(a,'oauth_user_a');
  const idB=await register(b,'oauth_user_b');
  for (const [context,title] of [[a,'测试记录 A'],[b,'测试记录 B']]) {
    const response=await context.request.post(home+'/api/materials/upload',{multipart:{
      metadata:JSON.stringify({title,occurred:'2026-11-28'})
    }});
    assert.equal(response.status(),201);
  }
  const manual=(await (await a.request.post(home+'/api/integration',{data:{scope:'review'}})).json()).token;
  const flow=()=>{
    const verifier=randomBytes(32).toString('base64url');
    const state=randomBytes(24).toString('base64url');
    const query=new URLSearchParams({response_type:'code',client_id:'palm-secretary',redirect_uri:redirect,
      scope:'review:read',state,code_challenge_method:'S256',
      code_challenge:createHash('sha256').update(verifier).digest('base64url')});
    return {state,verifier,query};
  };
  const start=(context,query)=>context.request.get(route+'/authorize?'+query,{maxRedirects:0});
  const open=async(context,flowRequest)=>{
    const response=await start(context,flowRequest.query);
    assert.equal(response.status(),303);
    return home+response.headers().location;
  };
  const exchange=(context,code,verifier,key=secret,callback=redirect)=>context.request.post(route+'/token',{
    headers:{Authorization:'Basic '+Buffer.from('palm-secretary:'+key).toString('base64')},
    form:{grant_type:'authorization_code',code,redirect_uri:callback,code_verifier:verifier}
  });
  const read=(context,token,endpoint='review?year=2026')=>context.request.get(home+'/api/v1/'+endpoint,
    {headers:{Authorization:'Bearer '+token}});
  const settle=async(page,button)=>{
    await page.route(redirect+'**',request=>request.fulfill({body:'测试回调'}));
    const sent=page.waitForResponse(response=>response.request().method()==='POST'&&response.url()===route+'/consent');
    await page.getByRole('button',{name:button,exact:true}).click();
    const response=await sent;
    assert.equal(response.status(),303,'consent reply '+response.status()+' origin '+String((await response.request().allHeaders()).origin));
    return new URL(response.headers().location).searchParams;
  };

  const forged=flow();
  forged.query.set('redirect_uri',redirect+'/invalid');
  const rejected=await start(a,forged.query);
  assert.equal(rejected.status(),400);
  assert.equal(rejected.headers().location,undefined);

  const first=flow();
  const consent=await open(a,first);
  assert.equal((await b.request.get(consent,{maxRedirects:0})).status(),410);
  const page=await a.newPage();
  await page.goto(consent);
  await page.getByText('oauth_user_a',{exact:true}).waitFor();
  const requestId=new URL(consent).searchParams.get('request');
  const csrfFailure=await a.request.post(route+'/consent',{form:{request:requestId,csrf:'forged',decision:'allow'}});
  assert.equal(csrfFailure.status(),403);
  const result=await settle(page,'允许');
  assert.equal(result.get('state'),first.state);
  assert.equal(result.has('access_token'),false);
  const code=result.get('code');
  const badClient=await exchange(a,code,first.verifier,'incorrect');
  assert.equal(badClient.status(),401);
  assert.equal((await badClient.json()).error,'invalid_client');
  const wrongPKCE=await exchange(a,code,flow().verifier);
  assert.equal(wrongPKCE.status(),400);
  assert.equal((await wrongPKCE.json()).error,'invalid_grant');
  assert.equal((await exchange(a,code,first.verifier,secret,redirect+'/invalid')).status(),400);
  const contenders=await Promise.all([exchange(a,code,first.verifier),exchange(b,code,first.verifier)]);
  assert.deepEqual(contenders.map(response=>response.status()).sort(),[200,400]);
  const success=contenders.find(response=>response.ok());
  assert.match(success.headers()['cache-control'],/no-store/);
  const grant=await success.json();
  assert.equal(grant.account_id,idA);
  assert.equal(grant.scope,'review:read');
  const recordsA=await read(a,grant.access_token);
  assert.equal(recordsA.headers()['x-palm-user'],idA);
  assert.deepEqual((await recordsA.json()).rows.map(row=>row.title),['测试记录 A']);
  assert.equal((await read(a,grant.access_token,'tasks')).status(),403);
  assert.equal((await read(a,manual)).status(),200);

  const later=flow();
  const unauth=await open(visitor,later);
  const otherPage=await visitor.newPage();
  await otherPage.goto(unauth);
  await otherPage.locator('#login-username').fill('oauth_user_a');
  await otherPage.locator('#login-password').fill(password);
  await otherPage.locator('#login-form button[type=submit]').click();
  await otherPage.getByText('oauth_user_a',{exact:true}).waitFor();
  await otherPage.getByRole('button',{name:'切换工作簿账号'}).click();
  await otherPage.locator('#login-username').fill('oauth_user_b');
  await otherPage.locator('#login-password').fill(password);
  await otherPage.locator('#login-form button[type=submit]').click();
  await otherPage.getByText('oauth_user_b',{exact:true}).waitFor();
  const second=await settle(otherPage,'允许');
  assert.equal(second.get('state'),later.state);
  const grantB=await (await exchange(a,second.get('code'),later.verifier)).json();
  assert.equal(grantB.account_id,idB);
  const recordsB=await read(b,grantB.access_token);
  const rowsB=(await recordsB.json()).rows;
  assert.deepEqual(rowsB.map(row=>row.title),['测试记录 B']);
  assert.equal(recordsB.headers()['x-palm-user'],idB);
  assert.equal((await read(a,grant.access_token,'review/'+rowsB[0].id)).status(),404);
  assert.equal((await read(b,grantB.access_token,'review/'+rowsB[0].id)).status(),200);

  const denied=flow();
  await page.goto(await open(a,denied));
  const cancel=await settle(page,'取消');
  assert.equal(cancel.get('error'),'access_denied');
  assert.equal(cancel.get('state'),denied.state);
  assert.equal(cancel.has('code'),false);

  const old=flow();
  await page.goto(await open(a,old));
  const expired=await settle(page,'允许');
  instance.store.db.prepare('UPDATE workbook_oauth_codes SET expires_at=0 WHERE hash=?')
    .run(createHash('sha256').update(expired.get('code')).digest('hex'));
  assert.equal((await exchange(a,expired.get('code'),old.verifier)).status(),400);
  const pending=flow();
  await page.goto(await open(a,pending));
  const stillUnused=await settle(page,'允许');
  await a.request.post(home+'/api/integration/revoke',{data:{scope:'review'}});
  assert.equal((await read(a,grant.access_token)).status(),401);
  assert.equal((await read(a,manual)).status(),401);
  assert.equal((await exchange(a,stillUnused.get('code'),pending.verifier)).status(),400);
  assert.equal((await read(b,grantB.access_token)).status(),200);
  console.log('一键授权通过：登录续接、账号切换、取消、过期、并发重放、PKCE、回调校验、账号隔离及撤销');
} finally {
  await browser.close();
  await new Promise(resolve=>server.close(resolve));
  instance.close();
  rmSync(dir,{recursive:true,force:true});
}
