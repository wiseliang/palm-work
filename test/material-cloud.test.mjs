import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Readable} from 'node:stream';
import {test} from 'node:test';
import {createApp} from '../server/app.mjs';

const sha256 = value => createHash('sha256').update(value).digest('hex');
const providerError = code => Object.assign(new Error(code), {code});

function simulatedDrive() {
  const objects = new Map();
  let uploadFailure;
  let readFailure;
  let interruptRead = false;
  return {
    objects,
    uploads: 0,
    reconciliations: 0,
    failUpload(code, afterWrite = false) { uploadFailure = {code, afterWrite}; },
    failRead(code) { readFailure = code; },
    interruptRead() { interruptRead = true; },
    folderFor() { return null; },
    async upload({id, source, sha256: digest}) {
      this.uploads++;
      const failure = uploadFailure;
      uploadFailure = undefined;
      if (failure && !failure.afterWrite) throw providerError(failure.code);
      const content = readFileSync(source);
      assert.equal(sha256(content), digest);
      assert.ok(!objects.has(id), 'same attachment uploaded to Drive twice');
      objects.set(id, content);
      if (failure) throw providerError(failure.code);
      return id;
    },
    async reconcile({id, sha256: digest}) {
      this.reconciliations++;
      if (!objects.has(id)) return {absent: true};
      assert.equal(sha256(objects.get(id)), digest);
      return {reference: id};
    },
    async open(id) {
      if (readFailure) throw providerError(readFailure);
      if (!objects.has(id)) throw providerError('missing');
      if (interruptRead) {
        return Readable.from((async function* () {
          yield objects.get(id).subarray(0, 1);
          throw providerError('interrupted');
        })());
      }
      return Readable.from([objects.get(id)]);
    }
  };
}

async function serve(dataDir, materialCloud) {
  const instance = createApp({dataDir, materialCloud, initialPassword: 'Trial-owner-12345', basePath: ''});
  const server = instance.app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  return {
    db: instance.store.db,
    base: 'http://127.0.0.1:' + server.address().port + '/api/',
    async close() {
      await new Promise(resolve => server.close(resolve));
      instance.close();
    }
  };
}

function client(base) {
  let cookie;
  return {
    set base(value) { base = value; },
    async request(route, {body, job, method, headers = {}} = {}) {
      const multipart = body instanceof FormData;
      const raw = Buffer.isBuffer(body);
      if (cookie) headers.Cookie = cookie;
      if (job) headers['Idempotency-Key'] = job;
      if (body && !multipart && !raw) headers['Content-Type'] = 'application/json';
      const response = await fetch(base + route, {
        method: method ?? (body ? 'POST' : 'GET'), headers,
        body: multipart || raw ? body : body ? JSON.stringify(body) : undefined
      });
      if (response.headers.has('set-cookie')) cookie = response.headers.get('set-cookie').split(';')[0];
      return response;
    },
    async register(username) {
      const response = await this.request('register', {
        body: {username, password: 'Demo-trial-1234', passwordConfirm: 'Demo-trial-1234'}
      });
      assert.equal(response.status, 201);
      return (await response.json()).user.id;
    },
    upload(title, files, job = randomUUID()) {
      const body = new FormData();
      body.set('metadata', JSON.stringify({title, occurred: '2026-02-01'}));
      for (const [name, bytes] of files) body.append('files', new Blob([bytes]), name);
      return this.request('materials/upload', {body, job});
    }
  };
}

test('整夹续传保留不同子目录的同名附件，复用原件并按目录导出', async () => {
  const dir=mkdtempSync(path.join(tmpdir(),'palm-folder-upload-'));
  const drive=simulatedDrive();
  drive.uploadsEnabled=true;
  drive.folderFor=()=> 'fixture-private-folder';
  drive.findAccountFolder=drive.folderFor;
  drive.checkAccountFolder=()=>{};
  const service=await serve(dir,drive);
  try {
    const owner=client(service.base);
    const user=await owner.register('folder_user');
    const bytes=Buffer.from('same training notes');
    const payload={name:'笔记.txt',size:bytes.length,signature:sha256(bytes)};
    const folders=['培训/上午','培训/下午'];
    const ids=folders.map(()=>randomUUID());
    for (const [index,id] of ids.entries()) {
      const route='materials/transfers/'+id;
      const created=await owner.request(route,{body:{...payload,folder:folders[index]}});
      assert.equal(created.status,201);
      assert.equal((await owner.request(route,{body:{...payload,folder:'../其他目录'}})).status,400);
      assert.equal((await owner.request(route,{body:{...payload,folder:'培训/别的目录'}})).status,409);
      const sent=await owner.request(route,{method:'PATCH',body:bytes,headers:{
        'Content-Type':'application/offset+octet-stream','Upload-Offset':'0'
      }});
      assert.equal(sent.status,200);
    }
    const queue='materials/transfer-queue/'+randomUUID();
    const linkedFolder='https://fixture.feishu.cn/drive/folder/fldcTrainingNotes';
    const queued=await owner.request(queue,{body:{ids,first:0,metadata:{title:'培训材料',occurred:'2026-02-01',drive_url:linkedFolder}}});
    assert.equal(queued.status,202);
    let job;
    for (let tries=0;tries<60;tries++) {
      ({job}=await (await owner.request(queue)).json());
      if (['done','failed'].includes(job.state)) break;
      await new Promise(resolve=>setTimeout(resolve,50));
    }
    assert.equal(job.state,'done',job.error);
    const result=await (await owner.request('materials/record/'+job.recordId)).json();
    assert.deepEqual(result.record.files.map(file=>file.folder),folders);
    assert.equal(drive.uploads,1);
    const search=await (await owner.request('materials?year=2026&q='+encodeURIComponent('培训/下午/笔记.txt'))).json();
    assert.equal(search.total,1);
    const archive=await owner.request('materials/export?year=2026&account='+encodeURIComponent(user));
    assert.equal(archive.status,200);
    const file=path.join(dir,'folder-export.zip');
    writeFileSync(file,Buffer.from(await archive.arrayBuffer()));
    const names=execFileSync('/usr/bin/python3',['-c','import sys,zipfile; print("\\n".join(zipfile.ZipFile(sys.argv[1]).namelist()))',file],{encoding:'utf8'});
    assert.match(names,/培训\/上午\/01-笔记.txt/);
    assert.match(names,/培训\/下午\/02-笔记.txt/);
    const other=client(service.base);
    const otherUser=await other.register('other_folder_user');
    assert.equal((await other.request('materials/export-jobs',{body:{recordId:job.recordId}})).status,404);
    assert.equal((await owner.upload('其他资料',[['私有.txt',Buffer.from('not included')]])).status,201);
    const submitted=await owner.request('materials/export-jobs',{body:{recordId:job.recordId}});
    assert.equal(submitted.status,202);
    const exportId=(await submitted.json()).job.id;
    let pack;
    for (let tries=0;tries<60;tries++) {
      const {jobs}=await (await owner.request('materials/export-jobs?includeRecords=1')).json();
      pack=jobs.find(entry=>entry.id===exportId);
      if (['ready','failed'].includes(pack.state)) break;
      await new Promise(resolve=>setTimeout(resolve,50));
    }
    assert.equal(pack.state,'ready',pack.error);
    assert.equal(pack.format,'record');
    assert.equal(pack.title,'培训材料');
    assert.deepEqual((await (await owner.request('materials/export-jobs')).json()).jobs,[]);
    const downloadPath='materials/export-jobs/'+exportId+'/download?account=';
    assert.equal((await other.request(downloadPath+encodeURIComponent(otherUser))).status,404);
    const recordZip=await owner.request(downloadPath+encodeURIComponent(user));
    assert.equal(recordZip.status,200);
    assert.ok(recordZip.headers.get('content-disposition').includes(encodeURIComponent('培训材料.zip')));
    writeFileSync(file,Buffer.from(await recordZip.arrayBuffer()));
    const packaged=JSON.parse(execFileSync('/usr/bin/python3',['-c',
      'import json,sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); print(json.dumps({n:z.read(n).decode() for n in z.namelist()}))',file],{encoding:'utf8'}));
    assert.equal(packaged['原始附件/培训/上午/笔记.txt'],bytes.toString());
    assert.equal(packaged['原始附件/培训/下午/笔记.txt'],bytes.toString());
    assert.ok(packaged['资料说明.txt'].includes('培训材料'));
    assert.ok(packaged['飞书原件链接.txt'].includes(linkedFolder));
    assert.equal(Object.keys(packaged).length,4);
  } finally {
    await service.close();
    rmSync(dir,{recursive:true,force:true});
  }
});

test('飞书模拟试点支持重试、账号隔离、混合导出和快照恢复', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'palm-feishu-test-'));
  const cloud = simulatedDrive();
  let service = await serve(dir, cloud);
  let restored;
  try {
    const owner = client(service.base);
    const visitor = client(service.base);
    const ownerId = await owner.register('feishu_pilot');
    const visitorId = await visitor.register('local_only');
    const oldPayload = Buffer.from('这是历史本地原件\n');
    const local = (await (await owner.upload('本地历史资料', [['原件.txt', oldPayload]])).json()).record;
    assert.equal(local.files[0].storage, 'local');
    cloud.folderFor = user => user === ownerId ? 'private-demo-folder' : null;

    const png = execFileSync('/usr/bin/python3', ['-c',
      'from PIL import Image; import sys; Image.new("RGB", (100,80), "#25aaff").save(sys.stdout.buffer, format="PNG")']);
    const pdf = Buffer.from('%PDF-1.4\n%%EOF\n');
    const samples = [['照片.png', png], ['试点.pdf', pdf]];
    const job = randomUUID();
    cloud.failUpload('interrupted', true);
    let response = await owner.upload('云端试点资料', samples, job);
    assert.equal(response.status, 503);
    assert.match((await response.json()).error, /原上传作业/);
    assert.equal(cloud.objects.size, 1);
    assert.equal((await (await owner.request('materials?year=2026')).json()).total, 1);
    assert.deepEqual(readdirSync(path.join(dir, 'material-tmp')), []);

    await service.close();
    service = await serve(dir, cloud);
    owner.base = visitor.base = service.base;
    response = await owner.upload('云端试点资料', samples, job);
    assert.equal(response.status, 201);
    const remote = (await response.json()).record;
    assert.equal(cloud.uploads, 2);
    assert.equal(cloud.reconciliations, 1);
    const previewRoute = 'materials/files/' + remote.files[0].id + '?thumbnail=1';
    assert.equal((await visitor.request(previewRoute)).status, 404);
    const preview = await owner.request(previewRoute);
    assert.equal(preview.status, 200);
    assert.match(preview.headers.get('content-type'), /^image\/jpeg/);
    const previewBytes = Buffer.from(await preview.arrayBuffer());
    assert.ok(previewBytes.length < 128 * 1024);
    assert.deepEqual(previewBytes.subarray(0, 2), Buffer.from([0xff, 0xd8]));

    assert.equal(remote.files[0].remote_ref, undefined);
    assert.equal(remote.files[0].sha256, undefined);
    assert.equal(remote.files[0].storage, 'feishu');
    assert.deepEqual(readdirSync(path.join(dir, 'material-files')), [local.files[0].id]);
    assert.deepEqual((await (await owner.upload('云端试点资料', samples, job)).json()).record, remote);
    assert.equal(cloud.uploads, 2);
    assert.equal((await owner.upload('内容已改', samples, job)).status, 409);
    assert.equal((await visitor.request('materials/files/' + remote.files[0].id)).status, 404);
    assert.equal((await visitor.request('materials/export?year=2026&account=' + ownerId)).status, 409);
    assert.equal((await visitor.request('materials/export?year=2026&account=' + visitorId)).status, 404);

    response = await owner.request('materials/files/' + remote.files[0].id + '?preview=1');
    assert.match(response.headers.get('content-type'), /^image\/png/);
    assert.equal(sha256(Buffer.from(await response.arrayBuffer())), sha256(png));
    assert.equal(sha256(Buffer.from(await (await owner.request('materials/files/' + remote.files[1].id)).arrayBuffer())), sha256(pdf));

    cloud.uploadLimit = 5_000_000;
    const ownerLimit = await (await owner.request('materials/upload-limits')).json();
    const visitorLimit = await (await visitor.request('materials/upload-limits')).json();
    assert.equal(ownerLimit.maxFileBytes, 5_000_000);
    assert.equal(visitorLimit.maxFileBytes, 25 * 1024 ** 2);
    assert.equal((await owner.upload('超限', [['过大.txt', Buffer.alloc(5_000_001)]])).status, 413);
    delete cloud.uploadLimit;
    const max = Buffer.alloc(25 * 1024 ** 2, 37);
    cloud.failUpload('limited');
    const maxJob = randomUUID();
    response = await owner.upload('边界样本', [['边界.docx', max]], maxJob);
    assert.equal(response.status, 429);
    response = await owner.upload('边界样本', [['边界.docx', max]], maxJob);
    assert.equal(response.status, 201);
    assert.equal((await response.json()).record.files[0].size, max.length);
    cloud.folderFor = () => null;
    assert.equal((await owner.request('materials/files/' + remote.files[1].id)).status, 200);

    const exportRoute = 'materials/export?year=2026&account=' + ownerId;
    cloud.failRead('forbidden');
    assert.equal((await owner.request('materials/files/' + remote.files[0].id)).status, 403);
    response = await owner.request(exportRoute);
    assert.equal(response.status, 502);
    assert.match((await response.json()).error, /照片.png.*权限不足/);
    cloud.failRead(undefined);
    cloud.interruptRead();
    response = await owner.request(exportRoute);
    assert.equal(response.status, 502);
    assert.match((await response.json()).error, /连接中断/);
    assert.deepEqual(readdirSync(path.join(dir, 'material-tmp')), []);
    cloud.interruptRead = () => {};
    // Reuse the saved objects after the simulated interruption.
    cloud.open = async id => {
      if (!cloud.objects.has(id)) throw providerError('missing');
      return Readable.from([cloud.objects.get(id)]);
    };
    const missingId = remote.files[1].id;
    cloud.objects.delete(missingId);
    assert.equal((await owner.request('materials/files/' + missingId)).status, 404);
    cloud.objects.set(missingId, pdf);
    response = await owner.request(exportRoute);
    assert.equal(response.status, 200);
    const zip = path.join(dir, 'annual.zip');
    writeFileSync(zip, Buffer.from(await response.arrayBuffer()));
    execFileSync('/usr/bin/python3', ['-c', `
from zipfile import ZipFile
from io import BytesIO
from docx import Document
from openpyxl import load_workbook
import hashlib
import sys
with ZipFile(sys.argv[1]) as archive:
    assert archive.testzip() is None
    entries = archive.namelist()
    assert len(Document(BytesIO(archive.read(next(i for i in entries if i.endswith('年度工作总结.docx'))))).inline_shapes) == 1
    sheets = load_workbook(BytesIO(archive.read(next(i for i in entries if i.endswith('.xlsx')))))
    assert sheets['附件清单'].max_row == 5
    for row in sheets['附件清单'].iter_rows(min_row=2):
        assert row[5].hyperlink.target in entries
    for name, digest in zip(['原件.txt', '照片.png', '试点.pdf', '边界.docx'], sys.argv[2:]):
        assert hashlib.sha256(archive.read(next(i for i in entries if i.endswith(name)))).hexdigest() == digest
`, zip, ...[oldPayload, png, pdf, max].map(sha256)]);
    execFileSync('/usr/bin/python3', ['scripts/backup.py', dir]);
    const snapshot = path.join(dir, 'backups', readdirSync(path.join(dir, 'backups'))[0]);
    assert.ok(existsSync(path.join(snapshot, 'material-files', local.files[0].id)));
    assert.ok(!existsSync(path.join(snapshot, 'material-files', remote.files[0].id)));
    restored = await serve(snapshot, cloud);
    owner.base = restored.base;
    assert.equal(sha256(Buffer.from(await (await owner.request('materials/files/' + missingId)).arrayBuffer())), sha256(pdf));
    owner.base = service.base;
    response = await owner.request('materials/' + remote.id + '/files/' + missingId + '/remove', {body: {version: remote.version}});
    assert.equal(response.status, 200);
    assert.equal((await owner.request('materials/files/' + missingId)).status, 404);
    assert.ok(cloud.objects.has(missingId));
    cloud.folderFor = user => user === ownerId ? 'private-demo-folder' : null;
    const batch = Array.from({length:12},(_,i)=>['照片'+i+'.png',Buffer.concat([png,Buffer.from([i])])]);
    assert.equal((await visitor.upload('本地上限',batch)).status,400);
    response=await owner.upload('多图与录音',[...batch,['现场录音.mp3',Buffer.from('ID3-example')]]);
    assert.equal(response.status,201);
    const many=(await response.json()).record;
    assert.equal(many.files.length,13);
    const audio=many.files.at(-1);
    assert.equal(audio.audio,true);
    response=await owner.request('materials/files/'+audio.id+'?preview=1');
    assert.match(response.headers.get('content-type'),/^audio\/mpeg/);
    assert.equal(Buffer.from(await response.arrayBuffer()).toString(),'ID3-example');
    const all=(await (await owner.request('materials/overview?year=2026&month=02')).json());
    assert.equal(all.files.audio,1);
    assert.equal(all.photos.length,12);
    const privateOverview=(await (await visitor.request('materials/overview?year=2026')).json());
    assert.equal(privateOverview.files.total,0);
    const created=await owner.request('v1/tasks',{body:{title:'删除时保留资料',planned_date:'2026-02-01'}});
    const task=(await created.json()).task;
    service.db.prepare('UPDATE material_records SET task_id=? WHERE id=?').run(task.id,many.id);
    response=await owner.request('v1/tasks/'+task.id,{method:'PATCH',body:{version:task.version,action:'delete'}});
    assert.equal(response.status,200);
    assert.equal((await owner.request('v1/tasks/'+task.id)).status,404);
    assert.equal(service.db.prepare('SELECT task_id FROM material_records WHERE id=?').get(many.id).task_id,null);
    assert.equal((await owner.request('materials/files/'+audio.id)).status,200);
    assert.deepEqual(readdirSync(path.join(dir, 'material-tmp')), []);
  } finally {
    if (restored) await restored.close();
    await service.close();
    rmSync(dir, {recursive: true, force: true});
  }
});

function driveTransport() {
  const directories = new Map();
  const originals = new Map();
  let next = 0;
  let loseCreationReply = true;
  const send = (data = {}) => Response.json({code: 0, data});
  return {
    directories, originals,
    async request(address, options) {
      const {pathname, searchParams} = new URL(address);
      const route = pathname.replace('/open-apis', '');
      if (route === '/auth/v3/tenant_access_token/internal') {
        return Response.json({code: 0, tenant_access_token: 'fixture-session', expire: 7200});
      }
      if (route === '/drive/explorer/v2/root_folder/meta') return send({token: 'app-root'});
      if (route === '/bot/v3/info/') return Response.json({code:0,bot:{open_id:'fixture-bot'}});
      if (route === '/drive/v1/files/create_folder') {
        const body = JSON.parse(options.body);
        assert.equal(body.folder_token, 'app-root');
        assert.ok(![...directories.values()].some(entry => entry.name === body.name));
        const token = 'folder-' + ++next;
        directories.set(token, {name: body.name, token, type:'folder', private: true});
        if (loseCreationReply) { loseCreationReply = false; throw new TypeError('lost response'); }
        return send({token});
      }
      if (route === '/drive/v1/files') {
        const folder = searchParams.get('folder_token');
        return send({files: folder === 'app-root' ? [...directories.values()]
          : [...originals.values()].filter(entry => entry.folder === folder), has_more:false});
      }
      if (route.endsWith('/public')) {
        const folder = directories.get(route.split('/').at(-2));
        return send({permission_public:{link_share_entity:folder.private ? 'closed' : 'tenant_readable'}});
      }
      if (route.endsWith('/members')) {
        return send({items:[{member_id:'fixture-bot',member_type:'openid',perm:'full_access'}]});
      }
      if (route === '/drive/v1/files/upload_all') {
        const body = options.body;
        const folder = body.get('parent_node');
        assert.equal(directories.get(folder).private, true);
        const token = 'original-' + ++next;
        const bytes = Buffer.from(await body.get('file').arrayBuffer());
        originals.set(token, {token, type:'file', folder, name:body.get('file_name'), bytes});
        return send({file_token:token});
      }
      if (route.endsWith('/download')) {
        const entry = originals.get(route.split('/').at(-2));
        return entry ? new Response(entry.bytes) : new Response(null,{status:404});
      }
      assert.fail('unexpected Drive API: ' + route);
    }
  };
}

test('飞书入口打开工作簿资料表，并绕开默认表', async () => {
  const {createFeishuDrive} = await import('../server/feishu-drive.mjs');
  const tables = [{name:'年度资料看板',table_id:'tblDefault'}];
  const cloud = createFeishuDrive({
    appId:'fixture-app',appSecret:'fixture-secret',oauth:true,
    async request(address) {
      const url = new URL(address);
      const send = data => Response.json({code:0,data});
      switch (url.pathname) {
        case '/open-apis/auth/v3/tenant_access_token/internal':
          return Response.json({code:0,tenant_access_token:'fixture-session',expire:7200});
        case '/open-apis/bitable/v1/apps/baseToken/tables':
          return send({items:tables,has_more:false});
        case '/open-apis/bitable/v1/apps/baseToken':
          return send({app:{url:'https://team.feishu.cn/base/baseToken?table=tblDefault&view=vewDefault'}});
        default:
          assert.fail('unexpected Drive API: '+url.pathname);
      }
    }
  });
  await assert.rejects(cloud.authorizeReader.baseLink('baseToken'),{code:'base-table-missing'});
  tables.push({name:'工作簿资料',table_id:'tblWorkbook'});
  assert.equal(await cloud.authorizeReader.baseLink('baseToken'),'https://team.feishu.cn/base/baseToken?table=tblWorkbook');
});

test('年度同步仅在资料表准备好后移除全空的飞书默认表', async () => {
  const {createFeishuDrive} = await import('../server/feishu-drive.mjs');
  const tables = [{name:'数据表',table_id:'tblDefault'}];
  let starterFields = {};
  let deletes = 0;
  const cloud = createFeishuDrive({
    appId:'fixture-app',appSecret:'fixture-secret',
    async request(address, options) {
      const path = new URL(address).pathname.replace('/open-apis','');
      const send = data => Response.json({code:0,data});
      const page = items => send({items,has_more:false});
      const endpoint = '/bitable/v1/apps/baseToken/tables';
      if (path==='/auth/v3/tenant_access_token/internal') {
        return Response.json({code:0,tenant_access_token:'fixture-session',expire:7200});
      }
      if (path===endpoint && options.method==='GET') return page(tables);
      if (path===endpoint && options.method==='POST') {
        assert.equal(JSON.parse(options.body).table.name,'工作簿资料');
        tables.push({name:'工作簿资料',table_id:'tblMaterials'});
        return send({table_id:'tblMaterials'});
      }
      if (path===endpoint+'/tblDefault' && options.method==='DELETE') {
        assert.ok(tables.some(table=>table.table_id==='tblMaterials'));
        tables.shift();
        deletes++;
        return send({});
      }
      if (path===endpoint+'/tblDefault/fields') return page([
        {field_name:'文本',type:1,is_primary:true},{field_name:'单选',type:3},
        {field_name:'日期',type:5},{field_name:'附件',type:17}
      ]);
      if (path===endpoint+'/tblDefault/views') return page([{view_name:'表格',view_type:'grid'}]);
      if (path===endpoint+'/tblDefault/records') return page([{fields:starterFields}]);
      if (path===endpoint+'/tblMaterials/views') return page([{view_name:'整理看板'}]);
      if (path===endpoint+'/tblMaterials/fields') return page([
        {field_name:'统计月份'},{field_name:'资料整理标记'}
      ]);
      if (path===endpoint+'/tblMaterials/records') return page([]);
      if (path.endsWith('/dashboards')) return page([{name:'2026 年工作汇报',dashboard_id:'dashboard'}]);
      if (path.endsWith('/blocks')) return page(['月度工作量','项目成果','待整理资料'].map(name=>({name})));
      assert.fail('unexpected Feishu API '+options.method+' '+path);
    }
  });
  starterFields = {文本:'有人写过的内容'};
  await cloud.syncBase('baseToken',[],'2026');
  assert.equal(tables.length,2);
  starterFields = {};
  await cloud.syncBase('baseToken',[],'2026');
  await cloud.syncBase('baseToken',[],'2026');
  assert.deepEqual(tables,[{name:'工作簿资料',table_id:'tblMaterials'}]);
  assert.equal(deletes,1);
});

test('飞书为每个工作簿账号建立不同私有目录，独立统计、无账号配额、隔离和首次创建恢复', async () => {
  const dir = mkdtempSync(path.join(tmpdir(),'palm-feishu-account-spaces-'));
  const transport = driveTransport();
  const {createFeishuDrive}=await import('../server/feishu-drive.mjs');
  const configure=uploads=>createFeishuDrive({
    appId:'fixture-app',appSecret:'fixture-secret',uploads,uploadLimit:12,capacity:{total:1000,used:375,asOf:'2026-11-26T07:00:00+08:00'},
    request:transport.request
  });
  let instance=await serve(dir,configure(true));
  try {
    const alpha=client(instance.base), beta=client(instance.base);
    const alphaId=await alpha.register('alpha_folders'), betaId=await beta.register('beta_folders');
    for(const account of [alpha,beta]) {
      const usage=await (await account.request('materials/upload-limits')).json();
      assert.deepEqual([usage.storage,usage.accountUsedBytes,usage.organizationUsagePercent],['feishu',0,37.5]);
      assert.equal(usage.accountQuotaBytes,undefined);
    }
    const job=randomUUID();
    const sample=[['same.txt',Buffer.from('12345678')]];
    assert.equal((await alpha.upload('甲的附件',sample,job)).status,503);
    assert.equal(transport.directories.size,1);
    assert.equal(transport.originals.size,0);

    await instance.close();
    instance=await serve(dir,configure(true));
    alpha.base=beta.base=instance.base;
    const [a,b]=await Promise.all([alpha.upload('甲的附件',sample,job),beta.upload('乙的附件',sample,job)]);
    assert.deepEqual([a.status,b.status],[201,201]);
    const recordA=(await a.json()).record, recordB=(await b.json()).record;
    const mappings=instance.db.prepare('SELECT * FROM material_account_folders').all();
    const folders=new Map(mappings.map(entry=>[entry.user_id,entry.remote_folder]));
    assert.equal(folders.size,2);
    assert.notEqual(folders.get(alphaId),folders.get(betaId));
    assert.ok([...transport.directories.values()].every(entry=>/^掌心工作簿-[0-9a-f]{32}$/.test(entry.name)));
    assert.deepEqual(new Set([...transport.originals.values()].map(entry=>entry.folder)),new Set(folders.values()));
    assert.equal((await beta.request('materials/files/'+recordA.files[0].id)).status,404);
    assert.equal((await alpha.request('materials/files/'+recordB.files[0].id+'?preview=1')).status,404);
    assert.equal((await beta.request('materials/export?year=2026&account='+alphaId)).status,409);
    assert.equal((await (await alpha.request('materials/overview?year=2026')).json()).totals.records,1);
    assert.equal((await (await beta.request('materials/overview?year=2026')).json()).totals.records,1);

    assert.equal((await alpha.upload('甲的额外文件',[['extra.txt',Buffer.alloc(7,3)]])).status,201);
    const removed=await alpha.request('materials/'+recordA.id+'/files/'+recordA.files[0].id+'/remove',{body:{version:recordA.version}});
    assert.equal(removed.status,200);
    assert.equal((await (await alpha.request('materials/upload-limits')).json()).accountUsedBytes,15);
    assert.equal((await alpha.upload('继续上传',[['extra.txt',Buffer.alloc(7,3)]])).status,201);

    const betaFolder=transport.directories.get(folders.get(betaId));
    betaFolder.private=false;
    assert.equal((await beta.upload('旧目录权限发生变化',[['extra.txt',Buffer.from('b')]])).status,503);
    assert.equal((await alpha.upload('甲的第二次上传',[['extra.txt',Buffer.from('a')]])).status,201);
    assert.equal(transport.directories.size,2);

    await instance.close();
    instance=await serve(dir,configure(false));
    beta.base=instance.base;
    assert.equal((await (await beta.request('materials/upload-limits')).json()).storage,'local');
    assert.equal((await beta.request('materials/files/'+recordB.files[0].id)).status,200);
  } finally {
    await instance.close();
    rmSync(dir,{force:true,recursive:true});
  }
});
