import {createApp} from './app.mjs';
import {createFeishuDrive, verifiedFeishuFileLimit} from './feishu-drive.mjs';

const materialCloud = createFeishuDrive({
  appId: process.env.PALM_WORK_FEISHU_APP_ID,
  appSecret: process.env.PALM_WORK_FEISHU_APP_SECRET,
  uploads: process.env.PALM_WORK_FEISHU_UPLOADS === '1',
  oauth: process.env.PALM_WORK_FEISHU_OAUTH === '1',
  tenantKey: process.env.PALM_WORK_FEISHU_TENANT_KEY,
  capacity: {
    total: Number(process.env.PALM_WORK_FEISHU_TENANT_TOTAL_BYTES),
    used: Number(process.env.PALM_WORK_FEISHU_TENANT_USED_BYTES),
    asOf: process.env.PALM_WORK_FEISHU_TENANT_CAPACITY_AS_OF
  },
  uploadLimit: Number(process.env.PALM_WORK_FEISHU_MAX_BYTES ?? verifiedFeishuFileLimit)
});
const instance=createApp({dataDir:process.env.DATA_DIR,initialPassword:process.env.INITIAL_PASSWORD,secure:process.env.COOKIE_SECURE==='1',publicUrl:process.env.PUBLIC_URL,basePath:process.env.BASE_PATH??'/palm-work',materialCloud});
const server=instance.app.listen(Number(process.env.PORT??4538),'127.0.0.1',()=>console.log('掌心工作簿服务已启动，仅监听回环地址'));
for(const signal of ['SIGTERM','SIGINT'])process.on(signal,()=>server.close(()=>{instance.close();process.exit(0);}));
