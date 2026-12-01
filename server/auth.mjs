import {randomBytes,randomUUID,createHash,scrypt,scryptSync,timingSafeEqual} from 'node:crypto';
import {writeFileSync,rmSync} from 'node:fs';
import {promisify} from 'node:util';
import path from 'node:path';
import {fail,today} from './store.mjs';

const scryptAsync=promisify(scrypt);
const hash=v=>createHash('sha256').update(v).digest('hex');
const passwordHashSync=p=>{const salt=randomBytes(16).toString('hex');return salt+':'+scryptSync(p,salt,64).toString('hex');};
const passwordHash=async p=>{const salt=randomBytes(16).toString('hex');return salt+':'+(await scryptAsync(p,salt,64)).toString('hex');};
async function matches(p,saved){if(typeof p!=='string'||p.length>200||!saved)return false;const [salt,hex]=saved.split(':');return timingSafeEqual(Buffer.from(hex,'hex'),await scryptAsync(p,salt,64));}
function username(value){if(typeof value!=='string'||!(/^[a-zA-Z0-9][a-zA-Z0-9_-]{2,31}$/).test(value))fail(400,'账号需为3至32位字母、数字、下划线或短横线，以字母或数字开头');return value;}
function validPassword(p){if(typeof p!=='string'||p.length<8||p.length>200)fail(400,'密码请使用8至200个字符');}
const publicUser=u=>({id:u.id,username:u.username,displayName:u.display_name});

export function installAuth(app,db,{dataDir,initialPassword,secure,publicUrl,basePath}){
  if(!db.prepare('SELECT id FROM users LIMIT 1').get()){
    const password=initialPassword??randomBytes(18).toString('base64url');validPassword(password);
    db.prepare('INSERT INTO users VALUES(?,?,?,?,?,?,?,?)').run('legacy-owner','owner','owner','原工作簿账号',passwordHashSync(password),1,null,new Date().toISOString());
    writeFileSync(path.join(dataDir,'initial-password.txt'),password+'\n',{mode:0o600});
  }
  const dummy=passwordHashSync(randomBytes(24).toString('hex'));
  const cookieName='palm_work_session',cookieOptions={httpOnly:true,sameSite:'lax',secure,path:basePath+'/',maxAge:30*86400000};
  const tokenFrom=req=>req.headers.cookie?.split(';').map(x=>x.trim()).find(x=>x.startsWith(cookieName+'='))?.slice(cookieName.length+1);
  function session(req){const token=tokenFrom(req);if(!token||token.length>100)return null;return db.prepare('SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.hash=? AND s.expires>?').get(hash(token),Date.now());}
  function setSession(req,res,userId){
    const old=tokenFrom(req);if(old)db.prepare('DELETE FROM sessions WHERE hash=?').run(hash(old));
    const token=randomBytes(32).toString('base64url');db.prepare('DELETE FROM sessions WHERE expires<?').run(Date.now());db.prepare('INSERT INTO sessions(hash,expires,user_id) VALUES(?,?,?)').run(hash(token),Date.now()+30*86400000,userId);res.cookie(cookieName,token,cookieOptions);
  }
  function clearSession(req,res) {
    const token=tokenFrom(req);
    if (token) db.prepare('DELETE FROM sessions WHERE hash=?').run(hash(token));
    res.clearCookie(cookieName,{...cookieOptions,maxAge:undefined});
  }
  function auth(req,res,next){
    const route=req.path.replace(/^\/api(?=\/)/,''),bearer=req.get('authorization');
    if(bearer){
      if(!route.startsWith('/v1/'))return res.status(401).json({error:'请使用登录会话'});
      const token=bearer.startsWith('Bearer ')?db.prepare('SELECT i.scope,u.* FROM integrations i JOIN users u ON u.id=i.user_id WHERE i.hash=?').get(hash(bearer.slice(7))):null;
      if(!token||token.must_change)return res.status(401).json({error:'联动令牌无效或已撤销'});
      const reviewRoute=/^\/v1\/review(?:\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})?\/?$/i.test(route);
      if ((token.scope==='review')!==reviewRoute) return res.status(403).json({error:'此令牌的授权范围不含该接口'});
      if(!['GET','HEAD'].includes(req.method)&&token.scope!=='write')return res.status(403).json({error:'此令牌只允许读取'});
      req.user=token;req.integration=true;res.set('X-Palm-User',req.user.id);return next();
    }
    req.user=session(req);
    if(!req.user)return res.status(401).json({error:'请先登录'});
    if(req.user.must_change&&!['/password','/logout','/session'].includes(route))return res.status(403).json({error:'首次使用请先修改初始密码'});
    res.set('X-Palm-User',req.user.id);next();
  }
  const attempts=new Map();
  function limit(key,max,period=15*60000){
    const now=Date.now();for(const [k,v]of attempts)if(v.until<=now)attempts.delete(k);
    let item=attempts.get(key);if(!item){if(attempts.size>=10000)fail(429,'请求过多，请稍后重试');item={count:0,until:now+period};attempts.set(key,item);}
    if(++item.count>max)fail(429,'尝试次数过多，请稍后重试');
  }
  const revoke=userId=>{db.prepare('DELETE FROM sessions WHERE user_id=?').run(userId);db.prepare('DELETE FROM integrations WHERE user_id=?').run(userId);db.prepare('DELETE FROM workbook_oauth_codes WHERE user_id=?').run(userId);};
  function transaction(fn){db.exec('BEGIN IMMEDIATE');try{const result=fn();db.exec('COMMIT');return result;}catch(e){db.exec('ROLLBACK');throw e;}}
  const newRecovery=()=>randomBytes(24).toString('base64url');
  app.get('/api/session',(req,res)=>{const u=session(req);res.json({authenticated:!!u,mustChange:!!u?.must_change,user:u?publicUser(u):null,today:today()});});
  app.post('/api/login',async(req,res)=>{
    // Missing username remains compatible with the v1 single-password login screen.
    const name=username(req.body.username??'owner').toLowerCase(),key='login:'+req.ip+':'+name;
    limit('login-ip:'+req.ip,80);limit(key,8);
    const user=db.prepare('SELECT * FROM users WHERE username_key=?').get(name);
    if(!(await matches(req.body.password,user?.password_hash??dummy))||!user)fail(401,'账号或密码不正确');
    const current=transaction(()=>{
      const latest=db.prepare('SELECT * FROM users WHERE id=?').get(user.id);
      if(!latest||latest.password_hash!==user.password_hash)fail(401,'账号或密码不正确');
      setSession(req,res,latest.id);
      return latest;
    });
    attempts.delete(key);
    res.json({ok:true,mustChange:!!current.must_change,user:publicUser(current)});
  });
  app.post('/api/register',async(req,res)=>{
    limit('register:'+req.ip,5,3600000);
    const name=username(req.body.username),nameKey=name.toLowerCase();validPassword(req.body.password);
    if(req.body.password!==req.body.passwordConfirm)fail(400,'两次输入的密码不一致');
    if(req.body.displayName!==undefined&&(typeof req.body.displayName!=='string'||req.body.displayName.trim().length>30))fail(400,'称呼最多30个字符');
    const display=req.body.displayName?.trim()||name;
    if(db.prepare('SELECT id FROM users WHERE username_key=?').get(nameKey))fail(409,'这个账号已被使用，请换一个');
    const id=randomUUID(),code=newRecovery(),saved=await passwordHash(req.body.password);
    transaction(()=>{
      if(db.prepare('SELECT id FROM users WHERE username_key=?').get(nameKey))fail(409,'这个账号已被使用，请换一个');
      db.prepare('INSERT INTO users VALUES(?,?,?,?,?,?,?,?)').run(id,name,nameKey,display,saved,0,hash(code),new Date().toISOString());
      setSession(req,res,id);
    });
    res.status(201).json({ok:true,mustChange:false,user:{id,username:name,displayName:display},recoveryCode:code});
  });
  app.post('/api/recover',async(req,res)=>{
    const name=username(req.body.username).toLowerCase();limit('recover-ip:'+req.ip,40);limit('recover:'+req.ip+':'+name,8);
    validPassword(req.body.password);if(req.body.password!==req.body.passwordConfirm)fail(400,'两次输入的密码不一致');
    const user=db.prepare('SELECT * FROM users WHERE username_key=?').get(name);
    const code=req.body.recoveryCode;
    if(typeof code!=='string'||code.length>200||!user?.recovery_hash||!timingSafeEqual(Buffer.from(user.recovery_hash,'hex'),Buffer.from(hash(code.trim()),'hex')))fail(400,'账号或恢复码不正确');
    const nextCode=newRecovery(),saved=await passwordHash(req.body.password);
    transaction(()=>{
      const changed=db.prepare('UPDATE users SET password_hash=?,must_change=0,recovery_hash=? WHERE id=? AND recovery_hash=?')
        .run(saved,hash(nextCode),user.id,user.recovery_hash);
      if(changed.changes!==1)fail(400,'账号或恢复码不正确');
      revoke(user.id);
      setSession(req,res,user.id);
    });
    if(user.id==='legacy-owner')rmSync(path.join(dataDir,'initial-password.txt'),{force:true});
    res.json({ok:true,mustChange:false,user:publicUser(user),recoveryCode:nextCode});
  });
  app.post('/api/logout',auth,(req,res)=>{clearSession(req,res);res.json({ok:true});});
  app.post('/api/password',auth,async(req,res)=>{
    if(!(await matches(req.body.current,req.user.password_hash)))fail(403,'原密码不正确');validPassword(req.body.password);
    if(req.body.password===req.body.current)fail(400,'新密码不能与原密码相同');
    const saved=await passwordHash(req.body.password),code=newRecovery();
    const current=transaction(()=>{
      const latest=session(req);
      if(!latest||latest.id!==req.user.id)fail(401,'请先登录');
      if(latest.password_hash!==req.user.password_hash)fail(403,'原密码不正确');
      db.prepare('UPDATE users SET password_hash=?,must_change=0,recovery_hash=? WHERE id=?').run(saved,hash(code),latest.id);
      revoke(latest.id);
      setSession(req,res,latest.id);
      return latest;
    });
    if(current.id==='legacy-owner')rmSync(path.join(dataDir,'initial-password.txt'),{force:true});
    res.json({ok:true,recoveryCode:code,user:publicUser(current)});
  });
  app.get('/api/integration',auth,(req,res)=>res.json({tokens:db.prepare('SELECT scope,created,oauth_client AS client FROM integrations WHERE user_id=? ORDER BY created').all(req.user.id)}));
  app.post('/api/integration',auth,(req,res)=>{
    const scope=req.body.scope;
    if(!['read','write','review'].includes(scope))fail(400,'请选择联动权限');
    const token='pw_'+randomBytes(32).toString('base64url');
    transaction(()=>{
      db.prepare("DELETE FROM integrations WHERE user_id=? AND oauth_client IS NULL AND (scope='review')=?").run(req.user.id,scope==='review'?1:0);
      db.prepare('INSERT INTO integrations(hash,scope,created,user_id) VALUES(?,?,?,?)').run(hash(token),scope,new Date().toISOString(),req.user.id);
    });
    res.json({token,scope});
  });
  app.post('/api/integration/revoke',auth,(req,res)=>{
    const scope=req.body.scope;
    if (scope!=null&&!['read','write','review'].includes(scope)) fail(400,'请选择联动权限');
    transaction(()=>{
      if (scope==null) db.prepare('DELETE FROM integrations WHERE user_id=?').run(req.user.id);
      else db.prepare("DELETE FROM integrations WHERE user_id=? AND (scope='review')=?").run(req.user.id,scope==='review'?1:0);
      if (scope==null||scope==='review') db.prepare('DELETE FROM workbook_oauth_codes WHERE user_id=?').run(req.user.id);
    });
    res.json({ok:true});
  });
  return Object.assign(auth,{browserSession:session,sessionToken:tokenFrom,clearSession,limit});
}
