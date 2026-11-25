import { setupMaterials } from './materials.js';
const $=s=>document.querySelector(s);
const escape=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const nowDate=()=>new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
let selected=nowDate(),kind='todo',archive=false,tasks=[],editing=null,requestId=0,mustChange=false,toastTimer,downloadUrl,authEpoch=0,currentUser=null;
function notify(message){$('#toast').textContent=message;$('#toast').hidden=false;clearTimeout(toastTimer);toastTimer=setTimeout(()=>$('#toast').hidden=true,4000);}
async function api(route,{method='GET',body,raw=false}={}){
  const epoch=authEpoch;
  const multipart = body instanceof FormData;
  const response=await fetch('api/'+route,{method,headers:body&&!multipart?{'Content-Type':'application/json'}:undefined,body:multipart?body:body?JSON.stringify(body):undefined,cache:'no-store'});
  const data=raw&&response.ok?null:await response.json().catch(()=>({error:'网络请求失败，请稍后重试'}));
  if(epoch!==authEpoch)throw Error('账号已切换，请重新操作');
  if(response.ok&&currentUser&&!['login','register','recover','session'].includes(route)&&response.headers.get('X-Palm-User')!==currentUser.id){logoutUI();throw Error('账号已在其他页面切换，请重新登录');}
  if(!response.ok){if(response.status===401&&!['login','register','recover'].includes(route)){logoutUI();}throw Error(data.error??'网络请求失败，请稍后重试');}
  return raw?response:data;
}
function logoutUI(){
  materials.reset();
  authEpoch++;requestId++;currentUser=null;mustChange=false;tasks=[];editing=null;
  $('#task-list').replaceChildren();$('#detail-body').replaceChildren();$('#app-view').hidden=true;$('#login-view').hidden=false;
  for(const d of document.querySelectorAll('dialog'))d.close();
  for(const button of document.querySelectorAll('[data-password]')){$('#'+button.dataset.password).type='password';button.textContent='显示';button.setAttribute('aria-label','显示密码');}
  for(const id of ['#task-form','#password-form','#register-form','#recover-form'])$(id).reset();
  $('#integration-token').value='';$('#saved-recovery-code').value='';$('#token-panel').hidden=true;$('#login-password').value='';$('#account-name').textContent='';$('#account-username').textContent='';
  if(downloadUrl)URL.revokeObjectURL(downloadUrl);downloadUrl=null;$('#download-link').hidden=true;$('#toast').hidden=true;authMode('login');
}
function openDialog(id){const d=$(id);d.querySelector('.form-error')?.replaceChildren();d.showModal();}
document.querySelectorAll('[data-close]').forEach(b=>b.addEventListener('click',()=>b.closest('dialog').close()));
$('#selected-date').value=selected;
const monthStart=()=>nowDate().slice(0,7)+'-01';
$('#archive-from').value=monthStart();$('#archive-to').value=nowDate();$('#export-from').value=monthStart();$('#export-to').value=nowDate();
function heading(){
  const d=new Date(selected+'T12:00:00+08:00');
  $('#date-caption').textContent=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',month:'long',day:'numeric',weekday:'long'}).format(d);
  $('#day-title').textContent=archive?'归档记录':selected===nowDate()?'今天的工作':'这一天的工作';
  $('#date-controls').hidden=archive;$('#tabs').hidden=archive;$('#archive-controls').hidden=!archive;$('#back-today').hidden=!archive;$('#new-task').hidden=archive;
  $('#list-caption').textContent=archive?'按归档日期查询，可恢复事项':'所选日期及此前未完成的事项';
  $('#today-button').hidden=archive||selected===nowDate();
}
function render(){
  heading();$('#todo-count').textContent=tasks.filter(t=>t.kind==='todo').length;$('#report-count').textContent=tasks.filter(t=>t.kind==='report').length;
  for(const tab of document.querySelectorAll('[data-kind]'))tab.setAttribute('aria-selected',String(tab.dataset.kind===kind));
  const items=archive?tasks:tasks.filter(t=>t.kind===kind);
  $('#task-list').innerHTML=items.length?items.map(t=>{
    const overdue=!archive&&t.planned_date<nowDate();
    return `<article class="task-row" data-id="${escape(t.id)}">${archive?'':`<button class="task-check" data-action="complete" aria-label="${t.kind==='todo'?'完成':'已汇报'}：${escape(t.title)}">${t.kind==='report'?'↗':''}</button>`}<div class="task-main"><button class="task-title" data-action="detail">${escape(t.title)}</button>${t.notes?`<p class="task-note">${escape(t.notes)}</p>`:''}<div class="task-meta">${t.priority==='high'?'<span class="priority">重要</span>':''}<span class="${overdue?'overdue':''}">${overdue?'逾期 · ':''}${escape(t.planned_date)}</span>${archive?`<span>${t.kind==='todo'?'待办已完成':'已汇报'}</span>`:''}${t.report_to?`<span>汇报给 ${escape(t.report_to)}</span>`:''}${t.kind==='todo'&&t.needs_report?'<span>完成后待汇报</span>':''}</div></div><button class="quiet task-more" data-action="${archive?'restore':'edit'}" aria-label="${archive?'恢复':'编辑'}：${escape(t.title)}">${archive?'恢复':'编辑'}</button></article>`;
  }).join(''):`<div class="empty"><strong>${archive?'这段时间还没有归档':kind==='todo'?'清单很清爽':'暂无待汇报事项'}</strong><p>${archive?'换个日期范围查看。':kind==='todo'?'点下方“新增事项”，记下接下来要做的事。':'需要汇报的工作完成后会出现在这里，也可以直接新增。'}</p></div>`;
}
async function load(){
  heading();const id=++requestId;$('#load-error').hidden=true;
  const query=new URLSearchParams(archive?{status:'archived',basis:'archived',from:$('#archive-from').value,to:$('#archive-to').value,q:$('#archive-search').value}:{status:'active',date:selected});
  try{const data=await api('v1/tasks?'+query);if(id!==requestId)return;tasks=data.tasks;render();$('#sync-caption').textContent='已从服务器更新 · '+new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',hour:'2-digit',minute:'2-digit'}).format(new Date());}
  catch(e){if(id!==requestId)return;$('#load-error').textContent=e.message+'。当前列表可能不是最新，请点击刷新。';$('#load-error').hidden=false;$('#sync-caption').textContent='更新失败';}
}
async function enter(change=false){mustChange=change;$('#login-view').hidden=true;$('#app-view').hidden=false;if(mustChange)showPassword(true);else await load();}
const authTabs = ['login', 'register'].map(name => $('#auth-' + name + '-tab'));
const authCopy = {
  login: ['登录工作簿', '查看你的待办和待汇报。'],
  register: ['创建工作簿账号', '每个账号独立保存工作记录。'],
  recover: ['重设密码', '使用保存的恢复码，找回原来的工作簿。']
};

function authMode(mode) {
  for (const name of Object.keys(authCopy)) {
    $('#' + name + '-form').hidden = name !== mode;
    $('#' + name + '-error').textContent = '';
  }
  for (const [index, name] of ['login', 'register'].entries()) {
    authTabs[index].setAttribute('aria-selected', String(mode === name));
    authTabs[index].tabIndex = mode === name ? 0 : -1;
  }
  $('.auth-tabs').hidden = mode === 'recover';
  const [title, caption] = authCopy[mode];
  $('#auth-title').textContent = title;
  $('#auth-caption').textContent = caption;
}
for (const [index, name] of ['login', 'register'].entries()) {
  authTabs[index].onclick = () => authMode(name);
  authTabs[index].onkeydown = event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? 1 : 1 - index;
    authTabs[next].click();
    authTabs[next].focus();
  };
}
$('#forgot-password').onclick = () => {
  $('#recover-username').value = $('#login-username').value;
  authMode('recover');
  $('#recover-username').focus();
};
$('#back-to-login').onclick = () => {
  authMode('login');
  $('#forgot-password').focus();
};
document.querySelectorAll('[data-password]').forEach(button=>button.onclick=()=>{const input=$('#'+button.dataset.password),show=input.type==='password';input.type=show?'text':'password';button.textContent=show?'隐藏':'显示';button.setAttribute('aria-label',show?'隐藏密码':'显示密码');});
const recoveryDialog = $('#recovery-dialog');
function showRecovery(code, user = currentUser) {
  $('#saved-recovery-code').value = code;
  $('#recovery-account').textContent = '账号 ' + (user?.username ?? '');
  $('#copy-status').textContent = '';
  $('#finish-recovery').textContent = '直接继续';
  openDialog('#recovery-dialog');
}
recoveryDialog.addEventListener('close', () => {
  $('#saved-recovery-code').value = '';
});
$('#finish-recovery').onclick = () => recoveryDialog.close();
$('#copy-recovery').onclick = async () => {
  const code = $('#saved-recovery-code').value;
  try {
    await navigator.clipboard.writeText(code);
    if (!recoveryDialog.open || $('#saved-recovery-code').value !== code) return;
    $('#copy-status').textContent = '已复制，请粘贴到密码管理器或其他安全位置。';
    $('#finish-recovery').textContent = '继续使用';
  } catch {
    if (!recoveryDialog.open || $('#saved-recovery-code').value !== code) return;
    $('#saved-recovery-code').focus();
    $('#saved-recovery-code').select();
    $('#copy-status').textContent = '请手动复制上方的恢复码。';
  }
};
async function signedIn(result){
  authEpoch++;currentUser=result.user;$('#login-password').value='';selected=nowDate();$('#selected-date').value=selected;archive=false;kind='todo';tasks=[];render();
  if(result.recoveryCode)showRecovery(result.recoveryCode,result.user);
  await enter(result.mustChange);
}
for(const name of ['login','register','recover'])$('#'+name+'-form').addEventListener('submit',async e=>{
  e.preventDefault();const button=e.submitter,error=$('#'+name+'-error');error.textContent='';
  let body={username:$('#'+name+'-username').value.trim(),password:$('#'+name+'-password').value};
  if(name!=='login'){
    body.passwordConfirm=$('#'+name+'-confirm').value;
    if(body.password!==body.passwordConfirm){error.textContent='两次输入的密码不一致';$('#'+name+'-confirm').focus();return;}
    if(name==='register')body.displayName=$('#register-name').value;
    else body.recoveryCode=$('#recover-code').value.trim();
  }
  const caption=button.textContent;button.disabled=true;button.textContent=name==='login'?'正在登录…':name==='register'?'正在创建…':'正在重设…';
  try{const result=await api(name,{method:'POST',body});$('#'+name+'-form').reset();await signedIn(result);}catch(err){error.textContent=err.message;}finally{button.disabled=false;button.textContent=caption;}
});
function switchDay(amount){const d=new Date(selected+'T12:00:00Z');d.setUTCDate(d.getUTCDate()+amount);selected=d.toISOString().slice(0,10);$('#selected-date').value=selected;tasks=[];render();load();}
$('#previous-day').onclick=()=>switchDay(-1);$('#next-day').onclick=()=>switchDay(1);
$('#selected-date').onchange=()=>{if(!$('#selected-date').value)return;selected=$('#selected-date').value;tasks=[];render();load();};
function goToday(){selected=nowDate();$('#selected-date').value=selected;archive=false;tasks=[];render();load();}
$('#today-button').onclick=goToday;$('#back-today').onclick=goToday;$('#refresh-button').onclick=load;
document.querySelectorAll('[data-kind]').forEach(tab=>tab.onclick=()=>{kind=tab.dataset.kind;render();});
$('#archive-button').onclick=()=>{archive=true;tasks=[];render();load();};$('#archive-refresh').onclick=load;
function editTask(task=null){
  editing=task;$('#task-form').reset();$('#task-form-title').textContent=task?'编辑事项':'新增事项';$('#task-title').value=task?.title??'';$('#task-date').value=task?.planned_date??selected;$('#task-kind').value=task?.kind??kind;$('#task-kind').disabled=!!task;$('#task-priority').value=task?.priority??'normal';$('#task-needs-report').checked=!!task?.needs_report;$('#task-report-to').value=task?.report_to??'';$('#task-notes').value=task?.notes??'';$('#report-check').hidden=$('#task-kind').value==='report';openDialog('#task-dialog');
}
$('#task-kind').onchange=()=>$('#report-check').hidden=$('#task-kind').value==='report';$('#new-task').onclick=()=>editTask();
$('#task-form').addEventListener('submit',async e=>{
  e.preventDefault();const button=e.submitter;button.disabled=true;const error=$('#task-form .form-error');error.textContent='';
  const body={title:$('#task-title').value,planned_date:$('#task-date').value,priority:$('#task-priority').value,notes:$('#task-notes').value,report_to:$('#task-report-to').value,needs_report:$('#task-kind').value==='todo'&&$('#task-needs-report').checked};
  try{if(editing)await api('v1/tasks/'+editing.id,{method:'PATCH',body:{...body,version:editing.version}});else await api('v1/tasks',{method:'POST',body:{...body,kind:$('#task-kind').value}});$('#task-dialog').close();notify('事项已保存');await load();}catch(err){error.textContent=err.message;}finally{button.disabled=false;}
});
async function actionTask(t,action,button){
  if(button)button.disabled=true;
  try{await api('v1/tasks/'+t.id,{method:'PATCH',body:{version:t.version,action}});$('#detail-dialog').close();notify(action==='restore'?'事项已恢复':t.kind==='todo'&&t.needs_report?'已完成，转入待汇报':'已归档');await load();}
  catch(e){notify(e.message);if(e.message.includes('刷新'))await load();}finally{if(button)button.disabled=false;}
}
function details(t){
  $('#detail-dialog').dataset.taskId = t.id;
  const local=v=>new Date(v).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'});
  $('#detail-body').innerHTML=`<h3 class="detail-title">${escape(t.title)}</h3><p class="detail-meta">${escape(t.planned_date)} · ${t.kind==='todo'?'待办':'待汇报'} · ${t.status==='archived'?'已归档':'未归档'}</p>${t.report_to?`<p>汇报对象：${escape(t.report_to)}</p>`:''}<p class="detail-notes">${escape(t.notes||'暂无备注')}</p><p class="detail-meta">创建：${escape(local(t.created_at))}${t.completed_at?'<br>完成：'+escape(local(t.completed_at)):''}${t.archived_at?'<br>归档：'+escape(local(t.archived_at)):''}</p><div class="detail-actions"><button class="quiet" id="detail-materials">工作资料</button><button class="primary" id="detail-primary">${t.status==='archived'?'恢复事项':t.kind==='report'?'已汇报，归档':t.needs_report?'完成，转入待汇报':'完成并归档'}</button>${t.status==='active'?'<button class="quiet" id="detail-edit">编辑事项</button>':''}</div>`;
  $('#detail-materials').onclick = async event => {
    const button = event.currentTarget;
    button.disabled = true;
    try { await materials.openTask(t); } catch (err) { notify(err.message); }
    finally { button.disabled = false; }
  };
  $('#detail-primary').onclick=e=>actionTask(t,t.status==='archived'?'restore':'complete',e.currentTarget);if($('#detail-edit'))$('#detail-edit').onclick=()=>{$('#detail-dialog').close();editTask(t);};openDialog('#detail-dialog');
}
$('#task-list').onclick=e=>{const b=e.target.closest('[data-action]');if(!b)return;const t=tasks.find(t=>t.id===b.closest('[data-id]').dataset.id);if(!t)return;if(b.dataset.action==='detail')details(t);else if(b.dataset.action==='edit')editTask(t);else actionTask(t,b.dataset.action,b);};
$('#export-button').onclick=()=>{if(archive){$('#export-from').value=$('#archive-from').value;$('#export-to').value=$('#archive-to').value;$('#export-basis').value='archived';$('#export-status').value='archived';}$('#download-link').hidden=true;openDialog('#export-dialog');};
$('#export-form').addEventListener('submit',async e=>{
  e.preventDefault();const button=e.submitter,error=$('#export-form .form-error');error.textContent='';const from=$('#export-from').value,to=$('#export-to').value;if(from>to){error.textContent='开始日期不能晚于结束日期';return;}button.disabled=true;
  const query=new URLSearchParams({from,to,basis:$('#export-basis').value,status:$('#export-status').value});
  try{
    // Download from a normal authenticated URL so Android's document saver can handle it.
    const epoch=authEpoch;const response=await api('export?'+query,{raw:true});const blob=await response.blob();if(epoch!==authEpoch)throw Error('账号已切换，请重新导出');if(downloadUrl)URL.revokeObjectURL(downloadUrl);downloadUrl=URL.createObjectURL(blob);
    const link=$('#download-link');link.href=/PalmWork\//.test(navigator.userAgent)?'api/export?'+query:downloadUrl;link.download=`工作记录_${from}_${to}.xlsx`;link.hidden=false;link.click();notify('Excel 已生成，可再次点击保存文件');
  }catch(err){error.textContent=err.message;}finally{button.disabled=false;}
});
async function integrationStatus(){const result=await api('integration');$('#integration-status').textContent=result.tokens.length?'联动令牌已启用（'+(result.tokens[0].scope==='read'?'只读':'读写')+'）':'尚未启用联动令牌';}
$('#settings-button').onclick=async()=>{$('#account-name').textContent=currentUser?.displayName??'';$('#account-username').textContent='账号：'+(currentUser?.username??'');$('#settings-error').textContent='';$('#token-panel').hidden=true;$('#integration-token').value='';openDialog('#settings-dialog');try{await integrationStatus();}catch(e){$('#settings-error').textContent=e.message;}};
$('#generate-token').onclick=async e=>{if(!confirm('生成新令牌后，旧令牌会立即失效。继续吗？'))return;e.currentTarget.disabled=true;try{const r=await api('integration',{method:'POST',body:{scope:$('#integration-scope').value}});$('#integration-token').value=r.token;$('#token-panel').hidden=false;await integrationStatus();}catch(err){$('#settings-error').textContent=err.message;}finally{$('#generate-token').disabled=false;}};
$('#revoke-token').onclick=async()=>{try{await api('integration/revoke',{method:'POST',body:{}});$('#token-panel').hidden=true;$('#integration-token').value='';await integrationStatus();notify('联动令牌已撤销');}catch(e){$('#settings-error').textContent=e.message;}};
function showPassword(forced=false){$('#password-form').reset();$('#password-heading').textContent=forced?'首次使用，请设置新密码':'修改访问密码';$('#password-close').hidden=forced;openDialog('#password-dialog');}
$('#password-dialog').addEventListener('cancel',e=>{if(mustChange)e.preventDefault();});
$('#change-password').onclick=()=>{$('#settings-dialog').close();showPassword();};
$('#password-form').addEventListener('submit',async e=>{e.preventDefault();const error=$('#password-form .form-error');error.textContent='';if($('#new-password').value!==$('#confirm-password').value){error.textContent='两次新密码不一致';return;}const button=e.submitter;button.disabled=true;try{const result=await api('password',{method:'POST',body:{current:$('#old-password').value,password:$('#new-password').value}});mustChange=false;currentUser=result.user;$('#password-dialog').close();$('#password-form').reset();notify('新密码已保存');showRecovery(result.recoveryCode);await load();}catch(err){error.textContent=err.message;}finally{button.disabled=false;}});
$('#logout-button').onclick=async()=>{try{await api('logout',{method:'POST',body:{}});logoutUI();}catch(e){$('#settings-error').textContent=e.message;}};
const materials = setupMaterials({api, notify, nowDate, openDialog, account: () => currentUser?.id});
window.addEventListener('online',()=>{if(!$('#app-view').hidden&&!mustChange)load();});
document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='visible'&&!$('#app-view').hidden&&!mustChange&&!document.querySelector('dialog[open]'))load();});
try{const session=await api('session');if(session.authenticated){currentUser=session.user;await enter(session.mustChange);}else logoutUI();}catch(e){logoutUI();$('#login-error').textContent='暂时无法连接服务器，请检查网络后刷新。';}
