import express from 'express';
import ExcelJS from 'exceljs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {openStore,fail} from './store.mjs';
import {installAuth} from './auth.mjs';
import {installMaterials} from './materials.mjs';
import {installWorkSharing} from './work-sharing.mjs';
import {transferPatch} from './material-transfers.mjs';
import {installWorkbookOAuth,prepareWorkbookOAuth,workbookOAuthPath} from './workbook-oauth.mjs';

const materialUpload = req => req.method === 'POST' && /^\/(?:api\/)?materials(?:\/[^/]+)?\/upload$/i.test(req.path) && req.is('multipart/form-data');

const oauthPost=req=>req.method==='POST'&&/^\/(?:api\/)?v1\/oauth\/(?:consent|token)\/?$/i.test(req.path);
const root=path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export function createApp({dataDir=path.join(root,'data'),initialPassword,secure=false,publicUrl,basePath='/palm-work',webDir=path.join(root,'web'),materialCloud,workbookOAuthSecret=process.env.PALM_WORK_OAUTH_CLIENT_SECRET}={}){
  const store=openStore(dataDir),{db}=store;
  prepareWorkbookOAuth(db);
  const app=express();app.disable('x-powered-by');
  app.set('trust proxy','loopback');
  app.use((req,res,next)=>{
    const staticAsset=(req.method==='GET'||req.method==='HEAD')&&!/^\/api\//i.test(req.path)&&/\.(?:css|js|svg|png|webp|webmanifest)$/i.test(req.path);
    res.set({'Cache-Control':staticAsset?'no-cache':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','X-Frame-Options':'DENY','Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; media-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"});
    if(/^\/api\//i.test(req.path)&&!['GET','HEAD'].includes(req.method)){
      if (oauthPost(req)) {
        if (!req.is('application/x-www-form-urlencoded')) return res.status(415).json({error:'invalid_request'});
      } else if(!req.is('application/json')&&!materialUpload(req)&&!transferPatch(req))return res.status(415).json({error:'请求必须为JSON'});
      if(req.headers.origin){const expected=publicUrl?new URL(publicUrl).origin:`${secure?'https':'http'}://${req.get('host')}`;if(req.headers.origin!==expected)return res.status(403).json({error:'请求来源无效'});}
    }
    next();
  });
  const normalJson=express.json({limit:'64kb',strict:true});
  const manuscriptJson=express.json({limit:'1mb',strict:true});
  app.use((req,res,next)=>{
    const manuscript=req.method==='POST' && /^\/api\/materials\/files\/[^/]+\/recognition\/(?:document|tasks)\/?$/i.test(req.path);
    return (manuscript?manuscriptJson:normalJson)(req,res,next);
  });
  app.use(workbookOAuthPath,express.urlencoded({extended:false,limit:'4kb',parameterLimit:12}));
  app.use('/api',(req,_res,next)=>{if(!['GET','HEAD'].includes(req.method)&&!materialUpload(req)&&!transferPatch(req)&&!oauthPost(req)&&(!req.body||typeof req.body!=='object'||Array.isArray(req.body)))fail(400,'请求内容必须为JSON对象');next();});
  app.get('/api/health',(_req,res)=>res.json({ok:true,app:'palm-work',version:'1.13.4'}));
  const auth=installAuth(app,db,{dataDir,initialPassword,secure,publicUrl,basePath});
  installWorkbookOAuth(app,db,{basePath,secure,secret:workbookOAuthSecret,auth});
  app.use('/api',auth);
  const closeMaterials=installMaterials(app, db, store, dataDir, materialCloud, publicUrl);
  installWorkSharing(app,db,publicUrl);
  app.get('/api/v1/tasks',(req,res)=>res.json({tasks:store.list(req.query,req.user.id)}));
  app.post('/api/v1/tasks',(req,res)=>{const result=store.create(req.body,req.user.id);res.status(result.duplicate?200:201).json(result);});
  app.get('/api/v1/tasks/:id',(req,res)=>res.json({task:store.get(req.params.id,req.user.id)}));
  app.patch('/api/v1/tasks/:id',(req,res)=>{
    if(req.integration&&req.body.action==='delete')fail(403,'请在工作簿内删除待办');
    res.json({task:store.update(req.params.id,req.body,req.user.id)});
  });
  app.get('/api/v1/changes',(req,res)=>{
    const after=Number(req.query.after??0);if(!Number.isSafeInteger(after)||after<0)fail(400,'变更游标无效');
    const changes=db.prepare('SELECT seq,task_id,at,action,snapshot FROM changes WHERE user_id=? AND seq>? ORDER BY seq LIMIT 200').all(req.user.id,after).map(c=>({...c,snapshot:JSON.parse(c.snapshot)}));
    res.json({changes,next:changes.at(-1)?.seq??after,hasMore:changes.length===200});
  });
  app.get('/api/export',async(req,res)=>{
    if(!req.query.from||!req.query.to)fail(400,'请选择导出日期范围');
    const tasks=store.list({...req.query,status:req.query.status??'all'},req.user.id);
    const workbook=new ExcelJS.Workbook();workbook.creator='掌心工作簿';
    const sheet=workbook.addWorksheet('工作记录',{views:[{state:'frozen',ySplit:1}]});
    const names=['事项','当前模块','状态','计划日期','优先级','需要汇报','汇报对象','备注','工作完成时间','归档时间','创建时间','来源'];
    sheet.columns=names.map((header,i)=>({header,key:String(i),width:[36,14,12,15,12,12,18,50,23,23,23,18][i]}));
    const local=v=>v?new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',dateStyle:'short',timeStyle:'medium'}).format(new Date(v)):'';
    for(const t of tasks) sheet.addRow([t.title,t.kind==='todo'?'待办':'待汇报',t.status==='archived'?'已归档':'未归档',t.planned_date,t.priority==='high'?'重要':'普通',t.needs_report?'是':'否',t.report_to,t.notes,local(t.completed_at),local(t.archived_at),local(t.created_at),t.source]);
    sheet.getRow(1).font={bold:true,color:{argb:'FFFFFFFF'}};sheet.getRow(1).fill={type:'pattern',pattern:'solid',fgColor:{argb:'FF255FAD'}};sheet.getRow(1).height=26;
    sheet.eachRow(row=>{row.alignment={vertical:'top',wrapText:true};});sheet.autoFilter={from:'A1',to:'L1'};
    const info=workbook.addWorksheet('导出说明');info.addRows([['导出时间（北京时间）',local(new Date().toISOString())],['日期口径',req.query.basis==='archived'?'归档日期':'计划日期'],['开始日期',req.query.from],['结束日期',req.query.to],['记录数',tasks.length],['状态筛选',req.query.status??'all'],['说明','全部日期均按北京时间；未完成的事项不会自动归档。']]);info.getColumn(1).width=26;info.getColumn(2).width=70;
    const bytes=await workbook.xlsx.writeBuffer();res.attachment(`工作记录_${req.query.from}_${req.query.to}.xlsx`);res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').send(Buffer.from(bytes));
  });
  app.use('/api',(_req,res)=>res.status(404).json({error:'接口不存在'}));
  app.use(express.static(webDir,{etag:true,maxAge:0,cacheControl:false}));
  app.use((err,_req,res,_next)=>{if(res.headersSent)return;const status=err.status??500;res.status(status).json({error:status>=500&&!err.publicMessage?'服务器处理失败，请稍后重试':err.type==='entity.parse.failed'?'JSON格式无效':err.message});if(status>=500)console.error(err.stack);});
  return {app,store,close:()=>{closeMaterials();store.close();}};
}
