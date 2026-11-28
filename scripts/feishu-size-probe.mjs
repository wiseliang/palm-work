import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createFeishuDrive } from '../server/feishu-drive.mjs';

const appId = process.env.PALM_WORK_FEISHU_APP_ID;
const appSecret = process.env.PALM_WORK_FEISHU_APP_SECRET;
if (!appId || !appSecret) throw new Error('Missing workbook Feishu configuration');
const host = 'https://open.feishu.cn/open-apis';
let step = '';
const drive = createFeishuDrive({
  appId, appSecret, uploads: true,
  request: async (url, options) => {
    const response = await fetch(url, options);
    const endpoint = new URL(url).pathname;
    if (/upload_(prepare|part|finish|all)$/.test(endpoint)) {
      const data = await response.clone().json().catch(() => ({}));
      step = endpoint.split('/').at(-1) + ': ' + (data.code ?? response.status);
    }
    if (process.argv.includes('--dashboard') && endpoint.includes('/dashboards')) {
      const data = await response.clone().json().catch(()=>({}));
      console.log(JSON.stringify({dashboardRequest:options?.method??'GET',code:data.code??response.status}));

    }
    return response;
  }
});
const name = '掌心工作簿私有上传验证-' + randomUUID();
const temp = mkdtempSync(path.join(tmpdir(), 'palm-drive-probe-'));
let folder;
try {
  folder = await drive.createAccountFolder(name);
  await drive.checkAccountFolder(name, folder);
  if (process.argv.includes('--dashboard')) {
    const base = await drive.createBase(folder);
    await drive.checkBase(folder,base,{initial:true});
    const records = [{id:randomUUID(),title:'验证示例',occurred:'2026-02-24',project:'测试',count:0,link:'https://wiseliang.cloud/palm-work/'}];
    console.log(JSON.stringify({firstSync:await drive.syncBase(base,records,'2026')}));
    console.log(JSON.stringify({retrySync:await drive.syncBase(base,[],'2026')}));
  }
  for (const size of process.argv.includes('--dashboard') ? [] : [19_000_000,21_000_000,50_000_000,100_000_000]) {
    const id = randomUUID();
    const source = path.join(temp, id);
    writeFileSync(source, 'Palm Work synthetic test file\n');
    truncateSync(source, size);
    step = 'before upload';
    try {
      const reference = await drive.upload({source, size, folder, id, name:'probe.txt', ext:'.txt'});
      const remote = createHash('sha256');
      const local = createHash('sha256');
      const zero = Buffer.alloc(1024 * 1024);
      const first = Buffer.from('Palm Work synthetic test file\n');
      local.update(first);
      for (let remaining = size - first.length; remaining > 0; remaining -= zero.length) local.update(zero.subarray(0, Math.min(remaining, zero.length)));
      const input = await drive.open(reference, {signal:AbortSignal.timeout(180_000)});
      for await (const chunk of input) remote.update(chunk);
      if (local.digest('hex') !== remote.digest('hex')) throw new Error('mismatch');
      console.log(JSON.stringify({size, step, verified:true}));
    } catch (error) {
      console.log(JSON.stringify({size, step, verified:false, result:error.code ?? error.name}));
    }
  }
} finally {
  rmSync(temp, {recursive:true, force:true});
  if (folder) {
    await drive.checkAccountFolder(name, folder);
    const auth = await fetch(host + '/auth/v3/tenant_access_token/internal', {
      method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({app_id:appId,app_secret:appSecret}),
      signal:AbortSignal.timeout(15_000)
    }).then(response => response.json());
    const removed = await fetch(host + '/drive/v1/files/' + encodeURIComponent(folder) + '?type=folder', {
      method:'DELETE', headers:{Authorization:'Bearer ' + auth.tenant_access_token}, signal:AbortSignal.timeout(15_000)
    }).then(response => response.json());
    console.log(JSON.stringify({cleanup:removed.code === 0 ? 'accepted' : removed.code}));
  }
}
