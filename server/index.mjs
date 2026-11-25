import {createApp} from './app.mjs';
const instance=createApp({dataDir:process.env.DATA_DIR,initialPassword:process.env.INITIAL_PASSWORD,secure:process.env.COOKIE_SECURE==='1',publicUrl:process.env.PUBLIC_URL,basePath:process.env.BASE_PATH??'/palm-work'});
const server=instance.app.listen(Number(process.env.PORT??4538),'127.0.0.1',()=>console.log('掌心工作簿服务已启动，仅监听回环地址'));
for(const signal of ['SIGTERM','SIGINT'])process.on(signal,()=>server.close(()=>{instance.close();process.exit(0);}));
