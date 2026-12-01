import {createHash} from 'node:crypto';
import {openAsBlob} from 'node:fs';
import {Readable} from 'node:stream';

const drive = '/drive/v1/files';
const smallFileLimit = 20_000_000;
export const verifiedFeishuFileLimit = 19_000_000;
const apiHost = 'https://open.feishu.cn/open-apis';

function driveError(code, rejected = false) {
  return Object.assign(new Error('飞书云空间请求失败'), {code, rejected});
}

function responseError(status, code) {
  if (status === 429 || [99991400, 1061045].includes(code)) return driveError('limited', true);
  if ([401, 403].includes(status) || [1061004, 1061005, 1061073, 99991672].includes(code)) return driveError('forbidden', true);
  if (code === 1061043) return driveError('size', true);
  if (status === 404 || [1061007, 1061041].includes(code)) return driveError('missing', true);
  if (status === 507 || [1061061, 1062505, 1062507].includes(code)) return driveError('quota', true);
  return driveError('uncertain');
}

function multipart(fields, blob, name) {
  const body = new FormData();
  for (const [key, value] of Object.entries(fields)) body.set(key, String(value));
  body.set('file', blob, name);
  return body;
}

// Keep the generated retry identifier stable across attempts. The workbook and annual
// archive retain the untouched user-facing filename.
function remoteName(file) {
  const stem = file.name.slice(0, -file.ext.length);
  let name = file.id + '--';
  for (const character of stem) {
    if (Buffer.byteLength(name + character) > 205) break;
    name += character;
  }
  return name + file.ext;
}

export function createFeishuDrive({appId, appSecret, uploads = false, oauth = false, tenantKey, uploadLimit = verifiedFeishuFileLimit, capacity, request = fetch}) {
  if (!appId && !appSecret && !uploads) return undefined;
  if (!appId || !appSecret || (uploads && (
      !Number.isSafeInteger(uploadLimit) || uploadLimit < 1 || uploadLimit > 25 * 1024 ** 2))) {
    throw new Error('飞书存储配置不完整');
  }
  let credentials;
  let refreshing;
  async function getToken() {
    if (credentials?.validUntil > Date.now()) return credentials.value;
    refreshing ??= (async () => {
      const response = await request(apiHost + '/auth/v3/tenant_access_token/internal', {
        method: 'POST', headers: {'Content-Type': 'application/json'},
        redirect: 'error', signal: AbortSignal.timeout(15_000),
        body: JSON.stringify({app_id: appId, app_secret: appSecret})
      });
      const result = await response.json();
      if (!response.ok || result.code !== 0 || !result.tenant_access_token) {
        throw responseError(response.status, result.code);
      }
      credentials = {value: result.tenant_access_token, validUntil: Date.now() + (result.expire - 90) * 1000};
      return credentials.value;
    })().finally(() => { refreshing = undefined; });
    return refreshing;
  }

  async function api(path, {body, signal, raw = false, method = body ? 'POST' : 'GET'} = {}) {
    const headers = {Authorization: 'Bearer ' + await getToken()};
    if (body && !(body instanceof FormData)) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(body);
    }
    const response = await request(apiHost + path, {
      method, headers, body,
      signal: signal ?? AbortSignal.timeout(25_000), redirect: 'error'
    });
    if (raw && response.ok) return Readable.fromWeb(response.body);
    const result = await response.json().catch(() => ({}));
    if (!response.ok || result.code !== 0) throw responseError(response.status, result.code);
    return result.data ?? result;
  }

  const open = (ref, {signal} = {}) => api(drive + '/' + encodeURIComponent(ref) + '/download', {signal, raw: true});

  async function upload(file) {
    const name = remoteName(file);
    const blob = await openAsBlob(file.source);
    if (blob.size !== file.size) throw driveError('interrupted', true);
    const fields = {file_name: name, parent_type: 'explorer', parent_node: file.folder, size: blob.size};
    if (blob.size <= smallFileLimit) {
      return (await api(drive + '/upload_all', {body: multipart(fields, blob, name), signal: AbortSignal.timeout(90_000)})).file_token;
    }
    let upload;
    try {
      upload = await api(drive + '/upload_prepare', {body: fields});
      if (!upload.upload_id || !Number.isInteger(upload.block_size) || upload.block_size <= 0 ||
          Math.ceil(blob.size / upload.block_size) !== upload.block_num) throw driveError('interrupted');
      for (let seq = 0; seq < upload.block_num; seq++) {
        const part = blob.slice(seq * upload.block_size, (seq + 1) * upload.block_size);
        await api(drive + '/upload_part', {
          body: multipart({upload_id: upload.upload_id, seq, size: part.size}, part, name)
        });
      }
    } catch (error) {
      // The Drive file only becomes visible after finishing the multipart upload.
      throw driveError(error?.code ?? 'interrupted', true);
    }
    return (await api(drive + '/upload_finish', {
      body: {upload_id: upload.upload_id, block_num: upload.block_num}
    })).file_token;
  }

  async function list(path, key, query, signal = AbortSignal.timeout(45_000)) {
    const items = [];
    const params = new URLSearchParams({...query, page_size: '100'});
    const pages = new Set();
    for (;;) {
      const page = await api(path + '?' + params, {signal});
      if (page[key] != null && !Array.isArray(page[key])) throw driveError('uncertain');
      items.push(...(page[key] ?? []));
      if (!page.has_more) return items;
      const next=page.next_page_token??page.page_token;
      if (!next || pages.has(next)) throw driveError('uncertain');
      pages.add(next);
      params.set('page_token',next);
    }
  }

  let rootIdentity;
  function applicationRoot() {
    rootIdentity ??= Promise.all([api('/drive/explorer/v2/root_folder/meta'), api('/bot/v3/info/')])
      .then(([root, identity]) => {
        if (!root.token || !identity.bot?.open_id) throw driveError('forbidden');
        return {root: root.token, owner: identity.bot.open_id};
      })
      .catch(error => { rootIdentity = undefined; throw error; });
    return rootIdentity;
  }

  async function findAccountFolder(name) {
    const {root} = await applicationRoot();
    const folders = (await list(drive, 'files', {folder_token: root}))
      .filter(item => item.type === 'folder' && item.name === name);
    if (folders.length > 1 || (folders.length && !folders[0].token)) throw driveError('uncertain');
    return folders[0]?.token ?? null;
  }

  let folderWrites = Promise.resolve();
  function createAccountFolder(name) {
    const operation = folderWrites.then(async () => {
      const {root} = await applicationRoot();
      const existing = await findAccountFolder(name);
      if (existing) return existing;
      const result = await api(drive + '/create_folder', {body: {name, folder_token: root}});
      if (!result.token) throw driveError('uncertain');
      return result.token;
    });
    folderWrites = operation.catch(() => {});
    return operation;
  }

  async function checkAccountFolder(name, ref) {
    const {owner} = await applicationRoot();
    const resource = encodeURIComponent(ref);
    const [found, settings, members] = await Promise.all([
      findAccountFolder(name),
      api('/drive/v2/permissions/' + resource + '/public?type=folder'),
      list('/drive/v1/permissions/' + resource + '/members', 'items', {type: 'folder'})
    ]);
    if (found !== ref || settings.permission_public?.link_share_entity !== 'closed' ||
        members.length !== 1 || members[0].member_id !== owner ||
        members[0].member_type !== 'openid' || members[0].perm !== 'full_access') {
      throw driveError('forbidden');
    }
  }

  async function reconcile(file) {
    const signal = AbortSignal.timeout(45_000);
    const matches = (await list(drive, 'files', {folder_token: file.folder}, signal))
      .filter(item => item.type === 'file' && item.name === remoteName(file));
    // A missing listing entry cannot prove that an earlier write never completed.
    if (matches.length !== 1 || !matches[0].token) return null;
    const hash = createHash('sha256');
    let size = 0;
    const source = await open(matches[0].token, {signal});
    for await (const chunk of source) {
      size += chunk.length;
      if (size > file.size) throw driveError('uncertain');
      hash.update(chunk);
    }
    return size === file.size && hash.digest('hex') === file.sha256 ? {reference: matches[0].token} : null;
  }

  const baseName = '年度资料看板';
  const monthField = '统计月份';
  const reportingStatus = '资料整理标记';
  const tableName = '工作簿资料';
  const fields = [
    {field_name:'工作簿资料ID',type:1},
    {field_name:'资料标题',type:1},
    {field_name:'工作发生日期',type:5},
    {field_name:monthField,type:1},
    {field_name:reportingStatus,type:1},
    {field_name:'项目',type:1},
    {field_name:'整理状态',type:3},
    {field_name:'附件数',type:2},
    {field_name:'工作簿链接',type:15}
  ];

  async function findBase(folder) {
    const matching=(await list(drive,'files',{folder_token:folder})).filter(item=>item.type==='bitable'&&item.name===baseName);
    if(matching.length>1||(matching.length&&!matching[0].token))throw driveError('uncertain');
    return matching[0]?.token??null;
  }

  async function createBase(folder) {
    const existing=await findBase(folder);
    if(existing)return existing;
    const data=await api('/bitable/v1/apps',{body:{name:baseName,folder_token:folder,time_zone:'Asia/Shanghai'}});
    if(!data.app?.app_token)throw driveError('uncertain');
    return data.app.app_token;
  }

  async function checkBase(folder, ref, {initial=false,reader=null}={}) {
    const {owner}=await applicationRoot();
    const node=encodeURIComponent(ref);
    const permission='/drive/v2/permissions/'+node+'/public?type=bitable';
    const [found,settings,members]=await Promise.all([
      findBase(folder),api(permission),
      list('/drive/v1/permissions/'+node+'/members','items',{type:'bitable'})
    ]);
    const isApp = member => member.perm === 'full_access' &&
      ((member.member_type==='openid'&&member.member_id===owner) ||
       (member.member_type==='appid'&&member.member_id===appId));
    const isReader = member => reader && member.member_type==='openid' && member.member_id===reader && member.perm==='view';
    if(found!==ref||!members.some(isApp)||!members.every(member=>isApp(member)||isReader(member)))throw driveError('forbidden');
    const isClosed = value => value.permission_public?.link_share_entity === 'closed' &&
      value.permission_public?.external_access_entity === 'closed';
    if(isClosed(settings))return {reader:members.some(isReader)};
    if(!initial)throw driveError('forbidden');
    await api(permission,{method:'PATCH',body:{link_share_entity:'closed',external_access_entity:'closed'}});
    if(!isClosed(await api(permission)))throw driveError('forbidden');
    return {reader:members.some(isReader)};
  }

  const accountHost = 'https://accounts.feishu.cn';
  const userAuthHeaders = () => ({Authorization:'Basic '+Buffer.from(appId+':'+appSecret).toString('base64')});
  const identityScope = 'contact:user.base:readonly';
  const driveScopes = ['space:document:retrieve','drive:drive.metadata:readonly'];
  async function beginReaderAuthorization(scopes = [identityScope]) {
    const response = await request(accountHost+'/oauth/v1/device_authorization',{
      method:'POST',headers:userAuthHeaders(),
      body:new URLSearchParams({client_id:appId,scope:scopes.join(' ')}),
      signal:AbortSignal.timeout(20_000),redirect:'error'
    });
    const value = await response.json();
    let url;
    try {url = new URL(value.verification_uri_complete ?? value.verification_uri);}
    catch {throw driveError('forbidden');}
    if (!response.ok || !value.device_code || typeof value.user_code!=='string' ||
        url.origin!==accountHost) throw driveError('forbidden');
    return {url:url.href,userCode:value.user_code,deviceCode:value.device_code,expiresIn:value.expires_in,interval:value.interval};
  }
  async function pollReaderAuthorization(deviceCode, driveAccess = false) {
    const signal = AbortSignal.timeout(20_000);
    const params = {grant_type:'urn:ietf:params:oauth:grant-type:device_code',client_id:appId,device_code:deviceCode};
    const token = await request(accountHost+'/oauth/v3/token',{
      method:'POST',headers:userAuthHeaders(),body:new URLSearchParams(params),signal,redirect:'error'
    });
    const result = await token.json();
    if (['authorization_pending','slow_down'].includes(result.error)) return {state:result.error};
    if (['access_denied','expired_token'].includes(result.error)) return {state:'declined'};
    if (!token.ok || result.code!==0 || !result.access_token) throw driveError('forbidden');
    const response = await request(apiHost+'/authen/v1/user_info',{
      headers:{Authorization:'Bearer '+result.access_token},signal,redirect:'error'});
    const identity = await response.json();
    const openId = identity.data?.open_id;
    if (!response.ok || identity.code!==0 || !/^ou_[a-zA-Z0-9]+$/.test(openId??'') ||
        (tenantKey && identity.data.tenant_key!==tenantKey)) throw driveError('forbidden');
    if (openId===(await applicationRoot()).owner) throw driveError('forbidden');
    if (!driveAccess) return {state:'authorized',openId};
    const granted = new Set(String(result.scope??'').split(/\s+/));
    const canList = granted.has(driveScopes[0]) || granted.has('drive:drive:readonly') || granted.has('drive:drive');
    const canReadMetadata = granted.has(driveScopes[1]) || granted.has('drive:drive:readonly') || granted.has('drive:drive');
    if (!canList && !canReadMetadata) return {state:'no-scope'};
    return {state:'authorized',openId,token:result.access_token,expiresIn:result.expires_in,canList,canReadMetadata};
  }
  async function userDrive(path, token, signal, body) {
    const headers = {Authorization:'Bearer '+token};
    if (body) headers['Content-Type']='application/json';
    const response = await request(apiHost+path,{method:body?'POST':'GET',headers,body:body?JSON.stringify(body):undefined,signal,redirect:'error'});
    const result = await response.json().catch(()=>({}));
    if ([99991661,99991663,99991664,99991665].includes(result.code) || response.status===401) throw driveError('expired');
    if (!response.ok || result.code!==0) throw responseError(response.status,result.code);
    return result.data ?? {};
  }

  async function inspectDrive(target, session) {
    const signal=AbortSignal.timeout(40_000);
    if (target.type!=='folder') {
      if (!session.canReadMetadata) throw driveError('forbidden');
      const result=await userDrive('/drive/v1/metas/batch_query',session.token,signal,{
        request_docs:[{doc_token:target.token,doc_type:target.type}],with_url:true
      });
      const file=result.metas?.find(item=>item.doc_token===target.token);
      if (!file?.title) throw driveError('forbidden');
      return {files:[{token:target.token,type:target.type,name:file.title,url:file.url,modified_time:file.latest_modify_time,size:file.size}],depth:0};
    }
    if (!session.canList) throw driveError('forbidden');
    const scanned=new Set([target.token]);
    const pending=[{token:target.token,path:'',depth:0}];
    const files=[];
    let depth=0;
    let calls=0;
    for (let index=0; index<pending.length; index++) {
      const folder=pending[index];
      depth=Math.max(depth,folder.depth);
      const seenPages=new Set();
      let cursor;
      do {
        if (++calls>60) throw driveError('manifest-limit');
        const query=new URLSearchParams({folder_token:folder.token,page_size:'50'});
        if (cursor) query.set('page_token',cursor);
        const page=await userDrive('/drive/v1/files?'+query,session.token,signal);
        if (!Array.isArray(page.files)) throw driveError('uncertain');
        for (const item of page.files) {
          if (item.type==='folder') {
            if (scanned.has(item.token)) continue;
            if (folder.depth>=8 || scanned.size>=60) throw driveError('manifest-limit');
            scanned.add(item.token);
            pending.push({token:item.token,path:folder.path+item.name+'/',depth:folder.depth+1});
          } else if (item.token && item.name && item.type!=='shortcut') {
            files.push({...item,path:folder.path});
            if (files.length>1500) throw driveError('manifest-limit');
          }
        }
        if (!page.has_more) break;
        cursor=page.next_page_token;
        if (!cursor || seenPages.has(cursor)) throw driveError('uncertain');
        seenPages.add(cursor);
      } while (true);
    }
    return {files,depth};
  }

  async function grantBase(folder,ref,reader) {
    const endpoint = '/drive/v1/permissions/'+encodeURIComponent(ref)+'/members';
    if (!(await checkBase(folder,ref,{reader})).reader) {
      await api(endpoint+'?type=bitable&need_notification=false',{
        body:{member_type:'openid',member_id:reader,perm:'view',type:'user'}
      });
    }
    if (!(await checkBase(folder,ref,{reader})).reader) throw driveError('uncertain');
  }
  async function revokeBase(folder,ref,reader) {
    const endpoint = '/drive/v1/permissions/'+encodeURIComponent(ref)+'/members/'+encodeURIComponent(reader);
    if ((await checkBase(folder,ref,{reader})).reader) {
      await api(endpoint+'?type=bitable&member_type=openid',{method:'DELETE'});
    }
    await checkBase(folder,ref);
  }
  function findMaterialsTable(tables) {
    const matches = tables.filter(item=>item.name===tableName);
    if (matches.length>1 || (matches.length && !matches[0].table_id)) throw driveError('uncertain');
    return matches[0]?.table_id;
  }

  async function baseLink(ref) {
    const endpoint = '/bitable/v1/apps/'+encodeURIComponent(ref);
    const tableId = findMaterialsTable(await list(endpoint+'/tables','items',{}));
    if (!tableId) throw driveError('base-table-missing');
    const result = await api(endpoint);
    let url = new URL('https://www.feishu.cn/base/'+encodeURIComponent(ref));
    try {
      const candidate = new URL(result.app?.url);
      if (candidate.protocol==='https:' && /(^|\.)feishu\.cn$/.test(candidate.hostname)
        && !candidate.username && !candidate.password && !candidate.port && candidate.pathname.startsWith('/base/')) {
        url = candidate;
      }
    } catch {}
    url.searchParams.set('table',tableId);
    url.searchParams.delete('view');
    url.hash = '';
    return url.href;
  }

  async function updateDashboard(ref, year) {
    const dashboards = '/base/v3/bases/'+encodeURIComponent(ref)+'/dashboards';
    const signal = AbortSignal.timeout(55_000);
    const name = year+' 年工作汇报';
    const matches = (await list(dashboards,'items',{},signal)).filter(item=>item.name===name);
    if (matches.length>1) throw driveError('uncertain');
    const id = matches[0]?.dashboard_id ?? (await api(dashboards,{body:{name},signal})).dashboard_id;
    if (!id) throw driveError('uncertain');
    const endpoint = dashboards+'/'+encodeURIComponent(id)+'/blocks';
    const existing = await list(endpoint,'items',{},signal);
    const conditions = [{field_name:monthField,operator:'contains',value:year+'-'}];
    const configs = [
      {name:'月度工作量',type:'column',group_by:[{field_name:monthField,mode:'integrated',sort:{type:'group',order:'asc'}}]},
      {name:'项目成果',type:'bar',group_by:[{field_name:'项目',mode:'integrated',sort:{type:'value',order:'desc'}}]},
      {name:'待整理资料',type:'statistics',extra:[{field_name:reportingStatus,operator:'contains',value:'待整理'}]}
    ];
    for (const {name,type,group_by,extra} of configs) {
      if (existing.some(block=>block.name===name)) continue;
      const filter = {conjunction:'and',conditions:[...conditions,...(extra??[])]};
      await api(endpoint,{body:{name,type,data_config:{table_name:tableName,count_all:true,group_by,filter}},signal});
    }
    return {state:'ready',components:configs.length};
  }

  async function removeEmptyStarterTable(tables, tableId, signal) {
    const all = await list(tables,'items',{},signal);
    if (all.length!==2 || !all.some(table=>table.table_id===tableId && table.name===tableName)) return;
    const starter = all.find(table=>table.name==='数据表' && table.table_id!==tableId);
    if (!starter?.table_id) return;
    const endpoint = tables+'/'+encodeURIComponent(starter.table_id);
    const [columns, views] = await Promise.all([
      list(endpoint+'/fields','items',{},signal), list(endpoint+'/views','items',{},signal)
    ]);
    const expected = [['文本',1],['单选',3],['日期',5],['附件',17]];
    if (columns.length!==expected.length || !expected.every(([name,type])=>
      columns.some(field=>field.field_name===name && field.type===type && (name!=='文本' || field.is_primary===true))
    )) return;
    if (views.length!==1 || views[0].view_name!=='表格' || views[0].view_type!=='grid') return;
    const page = await api(endpoint+'/records?page_size=11',{signal});
    const rows = page.items ?? (page.total===0 ? [] : null);
    if (page.has_more!==false || !Array.isArray(rows) || rows.length>10 || !rows.every(row=>
      row.fields && typeof row.fields==='object' && !Array.isArray(row.fields)
      && Object.values(row.fields).every(value=>value===null || value==='' || (Array.isArray(value) && !value.length))
    )) return;
    await api(endpoint,{method:'DELETE',signal});
  }

  async function syncBase(ref, records, year) {
    const tables='/bitable/v1/apps/'+encodeURIComponent(ref)+'/tables';
    const signal=AbortSignal.timeout(105_000);
    const existingTables = await list(tables,'items',{},signal);
    const existingTableId = findMaterialsTable(existingTables);
    const tableId=existingTableId??(await api(tables,{body:{table:{name:tableName,default_view_name:'资料清单',fields}},signal})).table_id;
    if(!tableId)throw driveError('uncertain');
    const table=tables+'/'+encodeURIComponent(tableId);
    if (existingTableId) {
      const tableFields = await list(table+'/fields','items',{},signal);
      for (const field_name of [monthField,reportingStatus]) {
        if (!tableFields.some(field=>field.field_name===field_name)) {
          await api(table+'/fields',{body:{field_name,type:1},signal});
        }
      }
    }
    const views=await list(table+'/views','items',{},signal);
    if(!views.some(view=>view.view_name==='整理看板')){
      await api(table+'/views',{body:{view_name:'整理看板',view_type:'kanban'},signal});
    }
    const endpoint=table+'/records';
    const current=await list(endpoint,'items',{},signal);
    const text=value=>Array.isArray(value)?value.map(part=>part.text??'').join(''):value;
    const stored=new Map();
    for(const row of current){
      const id=text(row.fields?.['工作簿资料ID']);
      if(!id)continue;
      if(stored.has(id)||!row.record_id)throw driveError('uncertain');
      stored.set(id,row);
    }
    const created=[],updated=[];
    const expected=new Set(records.map(record=>record.id));
    for(const item of records){
      const value={
        '工作簿资料ID':item.id,'资料标题':item.title,
        '工作发生日期':Date.parse(item.occurred+'T00:00:00+08:00'),[monthField]:item.occurred.slice(0,7),
        [reportingStatus]:item.project?'已整理':'待整理',
        '项目':item.project||'待整理','整理状态':item.project?'已整理':'待整理',
        '附件数':item.count,'工作簿链接':{text:'在工作簿查看',link:item.link}
      };
      const existing=stored.get(item.id);
      if(existing)updated.push({record_id:existing.record_id,fields:value});
      else created.push({fields:value});
    }
    let removed=0;
    for(const [id,row] of stored){
      const date=row.fields?.['工作发生日期'];
      if(expected.has(id)||typeof date!=='number'||text(row.fields?.['整理状态'])==='已移除')continue;
      const actual=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai',year:'numeric'}).format(new Date(date));
      if(actual===year){updated.push({record_id:row.record_id,fields:{'整理状态':'已移除',[monthField]:'',[reportingStatus]:'已移除'}});removed++;}
    }
    for(const [operation,batch] of [['batch_create',created],['batch_update',updated]]){
      for(let start=0;start<batch.length;start+=100){
        await api(endpoint+'/'+operation,{body:{records:batch.slice(start,start+100)},signal});
      }
    }
    if (existingTables.some(item=>item.name==='数据表')) {
      try {
        await removeEmptyStarterTable(tables, tableId, signal);
      } catch {
        // Leave the synchronized data usable and retry cleanup on the next sync.
      }
    }
    let dashboard;
    try {
      dashboard = await updateDashboard(ref, year);
    } catch (error) {
      dashboard = {state:error?.code==='forbidden'?'permission':'retry',components:0};
    }
    return {records:records.length,created:created.length,updated:updated.length-removed,removed,dashboard};
  }

  return {
    uploadsEnabled: uploads, uploadLimit, capacity, authorizeReader: oauth ? {beginReaderAuthorization,pollReaderAuthorization,grantBase,revokeBase,baseLink} : null,
    readPersonalDrive: oauth ? {begin:()=>beginReaderAuthorization([identityScope,...driveScopes]),poll:code=>pollReaderAuthorization(code,true),inspect:inspectDrive} : null,
    findAccountFolder, createAccountFolder, checkAccountFolder, findBase, createBase, checkBase, syncBase, upload, open, reconcile
  };
}
