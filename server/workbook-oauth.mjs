import {createHash,createHmac,randomBytes,timingSafeEqual} from 'node:crypto';

export const workbookOAuthPath='/api/v1/oauth';
const clientId='palm-secretary';
const redirectURI='https://ai.wiseliang.cloud/api/workbook/oauth/callback';
const scope='review:read';
const flowTTL=15*60_000;
const codeTTL=5*60_000;
const opaque=/^[A-Za-z0-9_-]{43}$/;
const verifierFormat=/^[A-Za-z0-9._~-]{43,128}$/;
const digest=value=>createHash('sha256').update(value).digest('hex');
const random=()=>randomBytes(32).toString('base64url');
const exact=(actual,expected)=>typeof actual==='string'&&
  timingSafeEqual(Buffer.from(digest(actual),'hex'),Buffer.from(digest(expected),'hex'));
const cookieName='palm_work_oauth';
const browserFor=req=>req.headers.cookie?.split(';').map(value=>value.trim())
  .find(value=>value.startsWith(cookieName+'='))?.slice(cookieName.length+1)??'';
const escapes={'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'};
const escape=value=>String(value).replace(/[&<>"']/g,char=>escapes[char]);

export function prepareWorkbookOAuth(db) {
  if (!db.prepare('PRAGMA table_info(integrations)').all().some(column=>column.name==='oauth_client')) {
    db.exec('ALTER TABLE integrations ADD COLUMN oauth_client TEXT');
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS workbook_oauth_requests(
      id TEXT PRIMARY KEY, browser_hash TEXT NOT NULL,
      state TEXT NOT NULL, challenge TEXT NOT NULL, expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS workbook_oauth_codes(
      hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      client_id TEXT NOT NULL, redirect_uri TEXT NOT NULL, scope TEXT NOT NULL,
      challenge TEXT NOT NULL, expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS workbook_oauth_codes_user ON workbook_oauth_codes(user_id);
  `);
}

export function installWorkbookOAuth(app,db,{basePath,secure,secret,auth}) {
  const available=typeof secret==='string'&&/^[a-f0-9]{64}$/i.test(secret);
  const authorize=workbookOAuthPath+'/authorize';
  const consent=workbookOAuthPath+'/consent';
  const cookieOptions={path:basePath+'/',secure,httpOnly:true,sameSite:'lax',maxAge:flowTTL};
  const flows=db.prepare('SELECT * FROM workbook_oauth_requests WHERE id=? AND browser_hash=? AND expires_at>?');
  const consumeFlow=db.prepare('DELETE FROM workbook_oauth_requests WHERE id=? AND browser_hash=? AND expires_at>?');
  const getCode=db.prepare('SELECT * FROM workbook_oauth_codes WHERE hash=? AND expires_at>?');
  const deleteCode=db.prepare('DELETE FROM workbook_oauth_codes WHERE hash=?');
  const authChallenge='Basic realm="Palm Workbook"';
  const validUser=db.prepare('SELECT id FROM users WHERE id=? AND must_change=0');
  const errorPage=(res,status,message)=>page(res,status,'连接工作簿',`<p>${escape(message)}</p><a href="${basePath}/">返回工作簿</a>`);
  function page(res,status,title,content) {
    const policy=res.get('Content-Security-Policy').replace("form-action 'self'","form-action 'self' "+redirectURI);
    return res.status(status).set({'Referrer-Policy':'same-origin','Content-Security-Policy':policy}).type('html').send(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escape(title)} · 掌心工作簿</title><link rel="stylesheet" href="${basePath}/style.css"><link rel="stylesheet" href="${basePath}/accounts.css"><link rel="stylesheet" href="${basePath}/oauth.css"></head><body><main class="oauth-card"><p class="oauth-product">掌心工作簿</p><h1>${escape(title)}</h1>${content}</main></body></html>`);
  }
  const flowFor=(req,id)=>{
    const binder=browserFor(req);
    return typeof id==='string'&&opaque.test(id)&&opaque.test(binder)?flows.get(id,digest(binder),Date.now()):null;
  };
  const loginURL=id=>basePath+'/?'+new URLSearchParams({oauth:id});
  const consentURL=id=>basePath+consent+'?'+new URLSearchParams({request:id});
  const csrf=(req,id)=>createHmac('sha256',browserFor(req)).update(id+'\n'+auth.sessionToken(req)).digest('base64url');
  function callback(res,flow,values) {
    const target=new URL(redirectURI);
    for (const [name,value] of Object.entries(values)) target.searchParams.set(name,value);
    target.searchParams.set('state',flow.state);
    return res.redirect(303,target.href);
  }

  app.get(authorize,(req,res)=>{
    if (!available) return errorPage(res,503,'工作簿授权暂未开启。');
    const q=req.query;
    if (q.client_id!==clientId||q.redirect_uri!==redirectURI) {
      return errorPage(res,400,'应用或回调地址无效，请从掌心助理重新发起。');
    }
    if (q.response_type!=='code'||q.scope!==scope||q.code_challenge_method!=='S256'||
        typeof q.state!=='string'||!/^[A-Za-z0-9._~-]{16,256}$/.test(q.state)||
        typeof q.code_challenge!=='string'||!opaque.test(q.code_challenge)) {
      return errorPage(res,400,'授权参数无效，请从掌心助理重新发起。');
    }
    auth.limit('workbook-oauth:'+req.ip,50);
    const now=Date.now();
    db.prepare('DELETE FROM workbook_oauth_requests WHERE expires_at<=?').run(now);
    db.prepare('DELETE FROM workbook_oauth_codes WHERE expires_at<=?').run(now);
    if (db.prepare('SELECT count(*) AS n FROM workbook_oauth_requests').get().n>=2000) {
      return errorPage(res,429,'待处理的授权申请较多，请稍后重试。');
    }
    const oldBinder=browserFor(req);
    const binder=opaque.test(oldBinder)?oldBinder:random();
    const request=random();
    db.prepare('INSERT INTO workbook_oauth_requests VALUES(?,?,?,?,?)')
      .run(request,digest(binder),q.state,q.code_challenge,now+flowTTL);
    res.cookie(cookieName,binder,cookieOptions);
    return res.redirect(303,consentURL(request));
  });

  app.get(consent,(req,res)=>{
    if (!available) return errorPage(res,503,'工作簿授权暂未开启。');
    const flow=flowFor(req,req.query.request);
    if (!flow) return errorPage(res,410,'授权申请已过期或已处理，请回掌心助理重试。');
    const user=auth.browserSession(req);
    if (!user||user.must_change) return res.redirect(303,loginURL(flow.id));
    return page(res,200,'授权给掌心助理',`
      <p>允许掌心助理读取工作记录、成果说明和已有附件摘录，用于查询、回顾和带出处的总结。</p>
      <dl class="oauth-access"><dt>工作簿账号</dt><dd>${escape(user.display_name)} <small>${escape(user.username)}</small></dd>
      <dt>使用权限</dt><dd>总结只读</dd></dl>
      <form method="post" action="${basePath+consent}">
        <input type="hidden" name="request" value="${flow.id}">
        <input type="hidden" name="csrf" value="${csrf(req,flow.id)}">
        <div class="oauth-actions"><button class="primary" type="submit" name="decision" value="allow">允许</button>
        <button class="quiet outline" type="submit" name="decision" value="deny">取消</button></div>
        <button class="text-button oauth-switch" type="submit" name="decision" value="switch">切换工作簿账号</button>
      </form>`);
  });

  app.post(consent,(req,res)=>{
    if (!available) return errorPage(res,503,'工作簿授权暂未开启。');
    const {request,csrf:token,decision}=req.body??{};
    const flow=flowFor(req,request);
    if (!flow) return errorPage(res,410,'授权申请已过期或已处理，请回掌心助理重试。');
    const user=auth.browserSession(req);
    if (!user||user.must_change) return res.redirect(303,loginURL(flow.id));
    if (!exact(token,csrf(req,flow.id))||!['allow','deny','switch'].includes(decision)) {
      return errorPage(res,403,'授权确认已失效，请从掌心助理重新发起。');
    }
    if (decision==='switch') {
      auth.clearSession(req,res);
      return res.redirect(303,loginURL(flow.id));
    }
    const code=random();
    const now=Date.now();
    db.exec('BEGIN IMMEDIATE');
    try {
      if (!consumeFlow.run(flow.id,flow.browser_hash,now).changes) {
        db.exec('ROLLBACK');
        return errorPage(res,410,'授权申请已过期或已处理，请回掌心助理重试。');
      }
      if (decision==='allow') {
        db.prepare('INSERT INTO workbook_oauth_codes VALUES(?,?,?,?,?,?,?)')
          .run(digest(code),user.id,clientId,redirectURI,scope,flow.challenge,now+codeTTL);
      }
      db.exec('COMMIT');
    } catch (error) {db.exec('ROLLBACK');throw error;}
    return callback(res,flow,decision==='allow'?{code}:{error:'access_denied'});
  });

  app.post(workbookOAuthPath+'/token',(req,res)=>{
    if (!available) return res.status(503).json({error:'temporarily_unavailable'});
    const authorization=req.get('authorization')??'';
    const basic=authorization.match(/^Basic ([A-Za-z0-9+/=]{1,256})$/i);
    if (!basic||!exact(Buffer.from(basic[1],'base64').toString('utf8'),clientId+':'+secret)) {
      return res.set('WWW-Authenticate',authChallenge).status(401).json({error:'invalid_client'});
    }
    const {grant_type,code,redirect_uri,code_verifier}=req.body??{};
    if (grant_type!=='authorization_code') return res.status(400).json({error:'unsupported_grant_type'});
    const invalid=()=>res.status(400).json({error:'invalid_grant'});
    if (typeof code!=='string'||!opaque.test(code)||redirect_uri!==redirectURI||
        typeof code_verifier!=='string'||!verifierFormat.test(code_verifier)) return invalid();
    const challenge=createHash('sha256').update(code_verifier).digest('base64url');
    const codeHash=digest(code);
    const access='pw_'+random();
    db.exec('BEGIN IMMEDIATE');
    try {
      const grant=getCode.get(codeHash,Date.now());
      if (!grant||grant.client_id!==clientId||grant.redirect_uri!==redirectURI||grant.scope!==scope||
          !exact(challenge,grant.challenge)||!validUser.get(grant.user_id)) {
        db.exec('ROLLBACK');
        return invalid();
      }
      deleteCode.run(codeHash);
      db.prepare("INSERT INTO integrations(hash,scope,created,user_id,oauth_client) VALUES(?,'review',?,?,?)")
        .run(digest(access),new Date().toISOString(),grant.user_id,clientId);
      db.exec('COMMIT');
      res.json({access_token:access,token_type:'Bearer',scope,account_id:grant.user_id});
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  });
}
