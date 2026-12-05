import { setupMaterials, nativeRequest } from './materials.js?v=1.13.4';
const $=s=>document.querySelector(s);
const androidVersion = navigator.userAgent.match(/\bPalmWork\/([0-9.]+)/)?.[1];
const [androidMajor,androidMinor]=(androidVersion??'').split('.').map(Number);
const androidNoticeSupported=androidMajor>1||androidMajor===1&&androidMinor>=11;
if (androidVersion) {
  document.documentElement.classList.add('android-shell');
  $('.version-caption').textContent = '掌心工作簿 ' + androidVersion + ' · 日期按北京时间';
  fetch('api/health',{cache:'no-store'}).then(r=>r.ok?r.json():null).then(info=>{
    if(info?.version && info.version!==androidVersion){
      $('.version-caption').textContent='掌心工作簿 '+androidVersion+'（服务器 '+info.version+'，可在右上角菜单切换「在线加载最新版」）· 日期按北京时间';
    }
  }).catch(()=>{});
}
const escape=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const nowDate=()=>new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
let taskDraft=null;
let selected=nowDate(),kind='todo',archive=false,tasks=[],upcoming=[],editing=null,requestId=0,mustChange=false,toastTimer,downloadUrl,authEpoch=0,currentUser=null;
function notify(message, followup, label='查看归档'){
  const toast=$('#toast'), action=$('#toast-action');
  $('#toast-message').textContent=message;
  action.hidden=!followup;
  action.textContent=label;
  action.onclick=followup?()=>{toast.hidden=true;followup();}:null;
  toast.hidden=false;
  clearTimeout(toastTimer);
  toastTimer=setTimeout(()=>{toast.hidden=true;action.onclick=null;},followup?7500:4000);
}
function sendWithProgress(route,method,headers,body,progress) {
  return new Promise((resolve,reject)=>{
    const request = new XMLHttpRequest();
    request.open(method,route);
    for (const [name,value] of Object.entries(headers)) request.setRequestHeader(name,value);
    request.responseType = 'json';
    request.timeout = 180000;
    request.upload.onprogress = event => {if(event.lengthComputable)progress(event.loaded,event.total);};
    request.onload = () => resolve({status:request.status,ok:request.status>=200&&request.status<300,
      headers:{get:name=>request.getResponseHeader(name)},json:async()=>request.response??{}});
    request.onerror = request.ontimeout = request.onabort = () => reject(Error('传输中断，请重试'));
    request.send(body);
  });
}
async function api(route,{method='GET',body,raw=false,headers={},signal,progress}={}){
  const epoch=authEpoch;
  const multipart = body instanceof FormData;
  const binary = body instanceof Blob;
  const wireBody = multipart||binary?body:body?JSON.stringify(body):undefined;
  const wireHeaders = {...(body&&!multipart&&!binary?{'Content-Type':'application/json'}:{}),...headers};
  const response = progress ? await sendWithProgress('api/'+route,method,wireHeaders,wireBody,progress)
    : await fetch('api/'+route,{method,headers:wireHeaders,body:wireBody,cache:'no-store',signal});
  const data=raw&&response.ok?null:await response.json().catch(()=>({error:'网络请求失败，请稍后重试'}));
  if(epoch!==authEpoch)throw Error('账号已切换，请重新操作');
  if(response.ok&&currentUser&&!['login','register','recover','session'].includes(route)&&response.headers.get('X-Palm-User')!==currentUser.id){logoutUI();throw Error('账号已在其他页面切换，请重新登录');}
  if(!response.ok){if(response.status===401&&!['login','register','recover'].includes(route)){logoutUI();}throw Object.assign(Error(data.error??'网络请求失败，请稍后重试'),{status:response.status});}
  return raw?response:data;
}
function logoutUI(){
  if (currentUser&&androidNoticeSupported) void nativeRequest('partner-notice',{operation:'logout'}).catch(()=>{});
  materials.reset();
  clearPartnerState();
  clearWorkReport();
  resetPartnerHome();
  taskDraft=null;
  authEpoch++;requestId++;currentUser=null;mustChange=false;tasks=[];upcoming=[];editing=null;archive=false;kind='todo';selected=nowDate();
  $('#task-list').replaceChildren();$('#upcoming-list').replaceChildren();$('#sidebar-display').textContent='';$('#detail-body').replaceChildren();$('#app-view').hidden=true;$('#login-view').hidden=false;
  for(const d of document.querySelectorAll('dialog'))d.close();
  for(const button of document.querySelectorAll('[data-password]')){$('#'+button.dataset.password).type='password';button.textContent='显示';button.setAttribute('aria-label','显示密码');}
  for(const id of ['#task-form','#password-form','#register-form','#recover-form'])$(id).reset();
  $('#archive-search').value='';archivePeriod='month';archiveAnchor=nowDate();$('#toast-action').onclick=null;
  $('#integration-token').value='';$('#saved-recovery-code').value='';$('#token-panel').hidden=true;$('#login-password').value='';$('#account-name').textContent='';$('#account-username').textContent='';
  if(downloadUrl)URL.revokeObjectURL(downloadUrl);downloadUrl=null;$('#download-link').hidden=true;$('#toast').hidden=true;authMode('login');
}
const openDialogs=[];
function openDialog(id){
  const d=$(id);
  d.querySelector('.form-error')?.replaceChildren();
  if(!d.open){
    d.showModal();
    openDialogs.push(d);
    try{history.pushState({palmDialog:id},'');}catch{}
  }
}
for(const d of document.querySelectorAll('dialog')){
  d.addEventListener('close',()=>{
    const idx=openDialogs.lastIndexOf(d);
    if(idx!==-1)openDialogs.splice(idx,1);
  });
}
window.addEventListener('popstate',()=>{
  const top=openDialogs.pop();
  if(top?.open)top.close();
});
document.querySelectorAll('[data-close]').forEach(b=>b.addEventListener('click',()=>b.closest('dialog').close()));
let archivePeriod='month', archiveAnchor=nowDate();
const monthStart=()=>nowDate().slice(0,7)+'-01';
$('#archive-from').value=monthStart();$('#archive-to').value=nowDate();$('#export-from').value=monthStart();$('#export-to').value=nowDate();
const dayOffset=(date,days)=>new Date(new Date(date+'T12:00:00Z').getTime()+days*86400000).toISOString().slice(0,10);

function showWorkspace(view, focus=false){
  const workView=view==='work'||view==='archive';
  const materialView=view==='materials'||view==='review';
  if(archive&&view!=='archive'){tasks=[];upcoming=[];}
  archive=view==='archive';
  $('#work-workspace').hidden=!workView;
  $('#work-board').dataset.archive=String(archive);
  $('#work-home-switch').hidden=archive;
  $('#partner-home').hidden=archive;
  if (view==='work') setWorkPerspective('mine');
  $('#account-workspace').hidden=view!=='account';
  $('#archive-button').hidden=archive;
  $('#archive-export-button').hidden=!archive;
  materials.setView(materialView?view:null);
  for(const [id,name] of [['nav-work','work'],['nav-materials','materials'],['nav-review','review'],['settings-button','account']]){
    const button=$('#'+id);
    if(name===(workView?'work':view))button.setAttribute('aria-current','page');
    else button.removeAttribute('aria-current');
  }
  const headingId=workView?'day-title':materialView?'materials-title':'account-title';
  $('#skip-content').href='#'+headingId;
  if(workView){render();load();}
  else requestId++;
  if(view==='work'||!lastPartnerNotice) void refreshPartnerHome();
  if(focus){window.scrollTo(0,0);$('#'+headingId).focus();}
}

function renderContext(){
  if(archive)return;
  const weekDays=$('#week-days');
  if(weekDays.dataset.selected!==selected){
    const weekday=new Date(selected+'T12:00:00Z').getUTCDay();
    const monday=dayOffset(selected,-((weekday+6)%7));
    weekDays.innerHTML=Array.from({length:7},(_,index)=>{
      const date=dayOffset(monday,index);
      return `<div><span>${'一二三四五六日'[index]}</span><button type="button" data-week-date="${date}" aria-label="${date}" aria-pressed="${date===selected}">${Number(date.slice(-2))}</button></div>`;
    }).join('');
    weekDays.dataset.selected=selected;
  }
  const shortDate=new Intl.DateTimeFormat('zh-CN',{timeZone:'UTC',month:'short',day:'numeric'});
  $('#upcoming-list').innerHTML=upcoming.map(t=>`<button type="button" data-upcoming="${escape(t.id)}"><span>${shortDate.format(new Date(t.planned_date+'T12:00:00Z'))}</span><strong>${escape(t.title)}</strong></button>`).join('');
  $('#upcoming-panel').hidden=upcoming.length===0;
  $('#work-context').hidden=upcoming.length===0;
  $('#work-grid').classList.toggle('without-context', !upcoming.length);
}

function archiveMonth(date, amount=0){
  const value=new Date(date.slice(0,7)+'-01T12:00:00Z');
  value.setUTCMonth(value.getUTCMonth()+amount);
  return value.toISOString().slice(0,10);
}
const beijingDate=value=>new Intl.DateTimeFormat('en-CA',{year:'numeric',month:'2-digit',day:'2-digit',timeZone:'Asia/Shanghai'}).format(new Date(value));
const shortArchiveDate=date=>Number(date.slice(5,7))+' 月 '+Number(date.slice(8))+' 日';

function updateArchiveControls(){
  const custom=archivePeriod==='custom';
  $('#archive-range').hidden=!custom;
  for(const button of ['previous','next','current'])$('#archive-'+button).hidden=custom;
  for(const period of ['week','month','custom'])$('#archive-'+period).setAttribute('aria-pressed',String(period===archivePeriod));
  if(custom){$('#archive-period-label').textContent='';return;}
  const monday=dayOffset(archiveAnchor,-((new Date(archiveAnchor+'T12:00:00Z').getUTCDay()+6)%7));
  const from=archivePeriod==='week'?monday:archiveMonth(archiveAnchor);
  const to=archivePeriod==='week'?dayOffset(monday,6):dayOffset(archiveMonth(archiveAnchor,1),-1);
  $('#archive-from').value=from;
  $('#archive-to').value=to;
  $('#archive-period-label').textContent=archivePeriod==='week'
    ? shortArchiveDate(from)+' 至 '+shortArchiveDate(to)
    : Number(from.slice(0,4))+' 年 '+Number(from.slice(5,7))+' 月';
}

function openRecentArchive(archivedAt){
  archiveAnchor=beijingDate(archivedAt);
  if(archivePeriod==='custom')archivePeriod='month';
  $('#archive-search').value='';
  tasks=[];
  showWorkspace('archive',true);
}

function heading(){
  const d=new Date(selected+'T12:00:00+08:00');
  const dayName=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',weekday:'long'}).format(d);
  $('#day-number').textContent=selected.slice(-2);
  $('#day-month').textContent=selected.slice(0,4)+' 年 '+Number(selected.slice(5,7))+' 月';
  $('#date-caption').textContent=dayName+(selected===nowDate()?' · 今天':'');
  $('#day-title').textContent=archive?'工作归档':selected===nowDate()?'今天的工作':'这一天的工作';
  $('#date-controls').hidden=archive;$('#tabs').hidden=archive;$('#archive-controls').hidden=!archive;
  const quickForm=$('#quick-add-form');if(quickForm)quickForm.hidden=archive||kind!=='todo';
  if(archive)updateArchiveControls();
  $('#work-context').hidden=archive||upcoming.length===0;
  $('#work-grid').classList.toggle('without-context', archive||!upcoming.length);
  $('#back-today').hidden=!archive;$('#new-task').hidden=archive;
  $('#list-caption').textContent=archive?'按归档日期查找已完成的事项。':'';
  $('#list-caption').hidden=!archive;
  $('#today-button').hidden=selected===nowDate();
}

function taskRow(t){
  const overdue=!archive&&t.planned_date<nowDate()&&t.kind==='todo';
  const completeLabel=t.kind==='report'?'已汇报并归档':t.needs_report?'完成，转待汇报':'完成并归档';
  const checkbox=archive?`<span class="archived-check" aria-hidden="true">✓</span>`:`<button class="task-check" data-action="complete" aria-label="${t.kind==='todo'?'完成':'已汇报'}：${escape(t.title)}"><span aria-hidden="true">✓</span><span>${completeLabel}</span></button>`;
  return `<article class="task-row" data-id="${escape(t.id)}">${checkbox}<div class="task-main"><button class="task-title" data-action="detail">${escape(t.title)}</button><div class="task-meta">${t.priority==='high'?'<span class="priority">重要</span>':''}${archive||t.planned_date!==selected?`<span>${archive?'计划 ':''}${escape(t.planned_date)}</span>`:''}${overdue?'<span class="overdue">逾期</span>':''}${archive?`<span>${t.kind==='todo'?'待办已完成':'已汇报'}</span>`:''}${t.report_to?`<span>汇报给 ${escape(t.report_to)}</span>`:''}${t.kind==='todo'&&t.needs_report?'<span>完成后待汇报</span>':''}</div></div><button class="quiet task-more" data-action="${archive?'restore':'edit'}" aria-label="${archive?'恢复':'编辑'}：${escape(t.title)}">${archive?'恢复':'编辑'}</button></article>`;
}
function render(){
  heading();renderContext();
  $('#todo-count').textContent=tasks.filter(t=>t.kind==='todo').length;$('#report-count').textContent=tasks.filter(t=>t.kind==='report').length;
  for(const tab of document.querySelectorAll('[data-kind]'))tab.setAttribute('aria-selected',String(tab.dataset.kind===kind));
  const items=archive?tasks:tasks.filter(t=>t.kind===kind);
  function group(title,rows){
    return rows.length?`<section class="task-group"><h3>${title}<small>${rows.length} 项</small></h3>${rows.map(taskRow).join('')}</section>`:'';
  }
  if(!items.length){
    $('#task-list').innerHTML=`<div class="empty"><strong>${archive?'这段时间还没有归档':kind==='todo'?'没有待办事项':'暂无待汇报事项'}</strong><p>${archive?'换个日期范围查看。':kind==='todo'?'点「新增事项」，记下接下来要做的事。':'需要汇报的工作完成后会出现在这里。'}</p></div>`;
    return;
  }
  const byDay=new Map();
  if(archive)for(const task of items){
    const date=task.archived_at?beijingDate(task.archived_at):task.planned_date;
    if(!byDay.has(date))byDay.set(date,[]);
    byDay.get(date).push(task);
  }
  $('#task-list').innerHTML=archive?[...byDay].map(([date,rows])=>group(shortArchiveDate(date)+'归档',rows)).join(''):kind==='report'?group('待汇报事项',items):
    group(selected===nowDate()?'今天到期':'当天到期',items.filter(t=>t.planned_date===selected))+
    group('此前未完成',items.filter(t=>t.planned_date<selected));
}

async function load(){
  if($('#work-workspace').hidden)return;
  heading();const id=++requestId;$('#load-error').hidden=true;
  const query=new URLSearchParams(archive?{status:'archived',basis:'archived',from:$('#archive-from').value,to:$('#archive-to').value,q:$('#archive-search').value}:{status:'active',date:selected});
  if(!archive){
    const future=new URLSearchParams({status:'active',from:dayOffset(selected,1),to:dayOffset(selected,14)});
    api('v1/tasks?'+future).then(data=>{
      if(id!==requestId)return;
      upcoming=data.tasks.filter(t=>t.kind==='todo').sort((a,b)=>a.planned_date.localeCompare(b.planned_date)).slice(0,3);
      renderContext();
    }).catch(()=>{});
  }
  try{const data=await api('v1/tasks?'+query);if(id!==requestId)return;tasks=data.tasks;render();$('#sync-caption').textContent='已更新 · '+new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',hour:'2-digit',minute:'2-digit'}).format(new Date());}
  catch(e){if(id!==requestId)return;$('#load-error').textContent=e.message+'。当前列表可能不是最新，请点击刷新。';$('#load-error').hidden=false;$('#sync-caption').textContent='更新失败';}
}
const workbookAuthorization=new URLSearchParams(location.search).get('oauth');
function continueWorkbookAuthorization() {
  if (mustChange||!currentUser||$('#recovery-dialog').open||
      !workbookAuthorization||!(/^[A-Za-z0-9_-]{43}$/).test(workbookAuthorization)) return false;
  location.replace('api/v1/oauth/consent?'+new URLSearchParams({request:workbookAuthorization}));
  return true;
}

async function enter(change=false){mustChange=change;$('#login-view').hidden=true;$('#app-view').hidden=false;const name=currentUser?.displayName||currentUser?.username||'个人账号';$('#sidebar-display').textContent=name;$('#sidebar-initial').textContent=[...name][0];if(mustChange){showPassword(true);return;}
  if (continueWorkbookAuthorization()) return;
  const address=new URLSearchParams(location.search);
  const ref=address.get('material');
  const taskRef=address.get('task');
  const shared=address.get('partner_source');
  if(ref&&/^[a-f0-9-]{36}$/.test(ref)){
    showWorkspace('materials');
    try{await materials.openLink(ref);}catch(err){notify(err.message);}
  } else {
    showWorkspace('work');
    const notice=address.get('partner_notice');
    if (/^[a-f0-9-]{36}$/.test(taskRef??'')) {
      try { const result=await api('v1/tasks/'+taskRef); details(result.task); } catch(error) {notify(error.message);}
    } else if (/^[a-f0-9-]{36}:(?:task|material):[a-f0-9-]{36}$/.test(shared??'')) {
      const [partner,source,id]=shared.split(':');
      partnerHomeChoice=partner;
      openPartnerHome();
      void openSharedItem('work-partners/'+partner+'/source/'+source+'/'+id);
    } else if (notice==='requests') managePartners();
    else if (/^[a-f0-9-]{36}:[1-9]\d{0,15}$/.test(notice??'')) {
      const [partner,event]=notice.split(':');
      partnerHomeChoice=partner;
      openPartnerHome();
      void openPartnerUpdate(partner,event);
    }
    if (notice) {
      const cleaned=new URL(location.href);
      cleaned.searchParams.delete('partner_notice');
      history.replaceState(null,'',cleaned);
    }
  }
  void syncAndroidNotice();
  void materials.checkShare();
}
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
  $('#auth-caption').textContent = mode==='login'&&workbookAuthorization?'登录后继续授权给掌心助理。':caption;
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
  continueWorkbookAuthorization();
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
  authEpoch++;currentUser=result.user;$('#login-password').value='';selected=nowDate();archive=false;kind='todo';tasks=[];render();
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
function selectDay(day){
  if(!day)return;
  selected=day;tasks=[];upcoming=[];render();load();
}
$('#previous-day').onclick=()=>selectDay(dayOffset(selected,-1));
$('#next-day').onclick=()=>selectDay(dayOffset(selected,1));
$('#open-date-picker').onclick=()=>{
  $('#selected-date').value=selected;
  openDialog('#work-date-dialog');
};
$('#work-date-form').onsubmit=event=>{
  event.preventDefault();
  const day=$('#selected-date').value;
  $('#work-date-dialog').close();
  selectDay(day);
};
function goToday(){
  const wasArchived=archive;
  selected=nowDate();tasks=[];upcoming=[];
  showWorkspace('work',wasArchived);
}
$('#today-button').onclick=goToday;$('#back-today').onclick=goToday;$('#refresh-button').onclick=load;
$('#week-days').onclick=e=>{
  const day=e.target.closest('[data-week-date]');
  if(day){
    selectDay(day.dataset.weekDate);
    $('#week-days [aria-pressed="true"]').focus({preventScroll:true});
  }
};
$('#upcoming-list').onclick=e=>{
  const button=e.target.closest('[data-upcoming]');
  const task=upcoming.find(t=>t.id===button?.dataset.upcoming);
  if(task)details(task);
};
document.querySelectorAll('[data-kind]').forEach(tab=>tab.onclick=()=>{kind=tab.dataset.kind;render();});
$('#nav-work').onclick=()=>{if(archive){tasks=[];upcoming=[];}showWorkspace('work',true);};
$('#archive-button').onclick=()=>{
  if(!archive){tasks=[];upcoming=[];archivePeriod='month';archiveAnchor=nowDate();$('#archive-search').value='';}
  showWorkspace('archive',true);
};
$('#nav-materials').onclick=()=>showWorkspace('materials',true);
$('#nav-review').onclick=()=>showWorkspace('review',true);
for(const period of ['week','month','custom'])$('#archive-'+period).onclick=()=>{
  archivePeriod=period;updateArchiveControls();load();
};
function shiftArchive(amount){
  archiveAnchor=archivePeriod==='week'?dayOffset(archiveAnchor,amount*7):archiveMonth(archiveAnchor,amount);
  load();
}
$('#archive-previous').onclick=()=>shiftArchive(-1);
$('#archive-next').onclick=()=>shiftArchive(1);
$('#archive-current').onclick=()=>{archiveAnchor=nowDate();load();};
$('#archive-filter-form').onsubmit=e=>{e.preventDefault();load();};
function editTask(task=null){
  taskDraft=null;
  $('#task-ocr-note').hidden=true;
  editing=task;$('#task-form').reset();$('#task-form-title').textContent=task?'编辑事项':'新增事项';$('#task-title').value=task?.title??'';$('#task-date').value=task?.planned_date??selected;$('#task-kind').value=task?.kind??kind;$('#task-kind').disabled=!!task;$('#task-priority').value=task?.priority??'normal';$('#task-needs-report').checked=!!task?.needs_report;$('#task-report-to').value=task?.report_to??'';$('#task-notes').value=task?.notes??'';$('#report-check').hidden=$('#task-kind').value==='report';openDialog('#task-dialog');
}
function openTaskDraft(draft) {
  editTask();
  taskDraft=draft;
  $('#task-form-title').textContent='核对文字稿事项';
  $('#task-kind').value='todo';
  $('#report-check').hidden=false;
  $('#task-title').value=draft.title;
  $('#task-date').value=draft.date;
  $('#task-notes').value=draft.notes.slice(0,10000);
  const hint=$('#task-ocr-note');
  hint.textContent=draft.notes.length>10000
    ? '备注保留前 10000 字。可在事项详情打开附件文字稿查看全文。'
    : '确认主题、日期和备注后保存。事项详情可打开原附件的识别稿。';
  hint.hidden=false;
}
$('#task-kind').onchange=()=>$('#report-check').hidden=$('#task-kind').value==='report';$('#new-task').onclick=()=>editTask();
document.querySelectorAll('[data-quick-date]').forEach(btn=>btn.addEventListener('click',()=>{
  const base=nowDate();
  const mode=btn.dataset.quickDate;
  if(mode==='today')$('#task-date').value=base;
  else if(mode==='tomorrow')$('#task-date').value=dayOffset(base,1);
  else if(mode==='next-monday'){
    const wd=new Date(base+'T12:00:00Z').getUTCDay();
    $('#task-date').value=dayOffset(base,wd===0?1:8-wd);
  }
}));
$('#quick-add-form')?.addEventListener('submit',async e=>{
  e.preventDefault();
  const input=$('#quick-add-title'), title=input.value.trim();
  if(!title){input.focus();return;}
  const btn=e.submitter;if(btn)btn.disabled=true;
  try{
    await api('v1/tasks',{method:'POST',body:{title,planned_date:selected,kind:'todo',priority:'normal',needs_report:false,report_to:'',notes:''}});
    input.value='';
    notify('已添加到待办');
    await load();
    input.focus();
  }catch(err){notify(err.message);}
  finally{if(btn)btn.disabled=false;}
});
$('#task-form').addEventListener('submit',async e=>{
  e.preventDefault();const button=e.submitter;button.disabled=true;const error=$('#task-form .form-error');error.textContent='';
  const body={title:$('#task-title').value,planned_date:$('#task-date').value,priority:$('#task-priority').value,notes:$('#task-notes').value,report_to:$('#task-report-to').value,needs_report:$('#task-kind').value==='todo'&&$('#task-needs-report').checked};
  const draft=taskDraft;
  try {
    const result=editing
      ? await api('v1/tasks/'+editing.id,{method:'PATCH',body:{...body,version:editing.version}})
      : await api(draft?draft.route+'/task':'v1/tasks',{method:'POST',body:{...body,kind:$('#task-kind').value}});
    $('#task-dialog').close();
    notify(result.duplicate?'这份文字稿已生成事项':'事项已保存');
    if (draft) {
      selected=result.task.planned_date;
      kind=result.task.kind;
      showWorkspace('work',true);
    } else await load();
  } catch(err) { error.textContent=err.message; }
  finally { button.disabled=false; }
});
async function actionTask(t,action,button){
  if(button)button.disabled=true;
  try{
    const {task}=await api('v1/tasks/'+t.id,{method:'PATCH',body:{version:t.version,action}});
    $('#detail-dialog').close();
    if(action==='delete')notify('待办已删除，关联资料仍在资料库');
    else if(action==='restore')notify('事项已恢复');
    else if(task.status==='archived')notify('事项已归档',()=>actionTask(task,'restore'),'撤销');
    else notify('已完成，转入待汇报');
    await load();
  }
  catch(e){notify(e.message);if(e.message.includes('刷新'))await load();}finally{if(button)button.disabled=false;}
}
function details(t){
  $('#detail-dialog').dataset.taskId = t.id;
  const local=v=>new Date(v).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'});
  $('#detail-body').innerHTML=`<h3 class="detail-title">${escape(t.title)}</h3><p class="detail-meta">${escape(t.planned_date)} · ${t.kind==='todo'?'待办':'待汇报'} · ${t.status==='archived'?'已归档':'未归档'}</p>${t.report_to?`<p>汇报对象：${escape(t.report_to)}</p>`:''}<p class="detail-notes">${escape(t.notes||'暂无备注')}</p><p class="detail-meta">创建：${escape(local(t.created_at))}${t.completed_at?'<br>完成：'+escape(local(t.completed_at)):''}${t.archived_at?'<br>归档：'+escape(local(t.archived_at)):''}</p><div class="detail-actions"><button class="quiet" id="detail-materials">${t.source==='ocr'?'查看原文字稿':'工作资料'}</button><button class="primary" id="detail-primary">${t.status==='archived'?'恢复事项':t.kind==='report'?'已汇报，归档':t.needs_report?'完成，转入待汇报':'完成并归档'}</button>${t.status==='active'?'<button class="quiet" id="detail-edit">编辑事项</button>':''}${t.status==='active'&&t.kind==='todo'?'<button class="quiet danger" id="detail-delete">删除待办</button>':''}</div>`;
  $('#detail-materials').onclick = async event => {
    const button = event.currentTarget;
    button.disabled = true;
    try { await materials.openTask(t); } catch (err) { notify(err.message); }
    finally { button.disabled = false; }
  };
  const deleteButton=$('#detail-delete');
  if(deleteButton)deleteButton.onclick=()=>{
    if(confirm('删除这条待办？它会从清单和导出中移除，已关联的资料会保留。'))actionTask(t,'delete',deleteButton);
  };
  $('#detail-primary').onclick=e=>actionTask(t,t.status==='archived'?'restore':'complete',e.currentTarget);if($('#detail-edit'))$('#detail-edit').onclick=()=>{$('#detail-dialog').close();editTask(t);};openDialog('#detail-dialog');
}
$('#task-list').onclick=e=>{const b=e.target.closest('[data-action]');if(!b)return;const t=tasks.find(t=>t.id===b.closest('[data-id]').dataset.id);if(!t)return;if(b.dataset.action==='detail')details(t);else if(b.dataset.action==='edit')editTask(t);else actionTask(t,b.dataset.action,b);};
function openExport(archived){if(archived){$('#export-from').value=$('#archive-from').value;$('#export-to').value=$('#archive-to').value;$('#export-basis').value='archived';$('#export-status').value='archived';}$('#download-link').hidden=true;openDialog('#export-dialog');}
$('#export-button').onclick=()=>openExport(false);
$('#archive-export-button').onclick=()=>openExport(true);
$('#export-form').addEventListener('submit',async e=>{
  e.preventDefault();const button=e.submitter,error=$('#export-form .form-error');error.textContent='';const from=$('#export-from').value,to=$('#export-to').value;if(from>to){error.textContent='开始日期不能晚于结束日期';return;}button.disabled=true;
  const query=new URLSearchParams({from,to,basis:$('#export-basis').value,status:$('#export-status').value});
  try{
    // Download from a normal authenticated URL so Android's document saver can handle it.
    const epoch=authEpoch;const response=await api('export?'+query,{raw:true});const blob=await response.blob();if(epoch!==authEpoch)throw Error('账号已切换，请重新导出');if(downloadUrl)URL.revokeObjectURL(downloadUrl);downloadUrl=URL.createObjectURL(blob);
    const link=$('#download-link');link.href=/PalmWork\//.test(navigator.userAgent)?'api/export?'+query:downloadUrl;link.download=`工作记录_${from}_${to}.xlsx`;link.hidden=false;link.click();notify('Excel 已生成，可再次点击保存文件');
  }catch(err){error.textContent=err.message;}finally{button.disabled=false;}
});
const partnerDialog=$('#partner-work-dialog');
let partnerView=null, partnerRevision=0;

function clearPartnerState() {
  partnerRevision++;
  partnerView=null;
  $('#partner-links').replaceChildren();
  clearPartnerBoard();
  $('#partner-update-content').replaceChildren();
  $('#partner-notice-settings').hidden=true;
  partnerNoticeEnabled=false;
  $('#partner-status').textContent='';
  $('#partner-code').value='';
  $('#partner-code-panel').hidden=true;
  $('#partner-join').reset();
}

function partnerNode(tag,text,classes='') {
  const element=document.createElement(tag);
  element.textContent=text;
  element.className=classes;
  return element;
}

let partnerHomeChoice=null, partnerHomeSignature='', partnerHomeTimer, partnerHomeRevision=0;
let lastPartnerNotice=null;

function setWorkPerspective(perspective) {
  $('#work-board').dataset.perspective=perspective;
  $('#work-mine-tab').setAttribute('aria-pressed',String(perspective==='mine'));
  $('#work-partner-tab').setAttribute('aria-pressed',String(perspective==='partners'));
  if (!$('#work-workspace').hidden && !archive) {
    $('#skip-content').href=perspective==='partners'?'#partner-home-title':'#day-title';
  }
}

function openPartnerHome() {
  if ($('#work-workspace').hidden || archive) showWorkspace('work');
  setWorkPerspective('partners');
  window.scrollTo(0,0);
  $('#partner-home-title').focus();
  void refreshPartnerHome();
}

function managePartners() {
  $('#settings-button').click();
  $('#partners-title').focus({preventScroll:true});
  $('#partner-account-section').scrollIntoView({block:'start'});
}

function partnerEntry(row) {
  const entry=partnerNode('details','');
  const metadata=row.kind ? [row.date,row.kind==='todo'?'待办':'待汇报',row.status==='archived'?'已归档':'未归档'] : [row.date,row.project||'待整理'];
  entry.append(partnerNode('summary',row.title),partnerNode('p',metadata.join(' · '),'detail-meta'),
    partnerNode('p',row.notes||row.outcome||'暂无说明','detail-notes'));
  return entry;
}

function partnerDisplay(link) {
  return link.display_name||link.username;
}

function renderPartnerHome(data) {
  const {partners,preview,pending}=data;
  const count=partners.reduce((sum,link)=>sum+link.unread,0);
  const badge=$('#work-partner-unread');
  const actionable=count+pending;
  badge.textContent=actionable ? String(Math.min(99,actionable))+(actionable>99?'+':'') : '';
  badge.setAttribute('aria-label',actionable+' 条待查看');
  badge.hidden=!actionable;
  $('#work-nav-unread').hidden=!actionable;
  $('#partner-home-caption').textContent=pending ? pending+' 条申请待确认' : count ? count+' 条未读更新' : partners.length ? '双方共享的工作动态' : '';
  const people=$('#partner-home-people');
  const body=$('#partner-home-content');
  const priorFocus=people.contains(document.activeElement)?document.activeElement.dataset.partner:null;
  people.replaceChildren();
  body.replaceChildren();
  people.hidden=!partners.length;
  if (!preview) {
    body.append(partnerNode('p','绑定后，可在这里查看对方的近期事项、资料和更新。','muted partner-home-empty'));
    return;
  }
  const selected=partners.find(link=>link.id===preview.id);
  const board=partnerNode('button','打开工作看板','quiet outline partner-board-open');
  board.type='button';
  board.onclick=()=>openPartnerWork(selected.id,partnerDisplay(selected));
  body.append(board);
  for (const link of partners) {
    const button=partnerNode('button','','quiet');
    button.type='button';
    button.dataset.partner=link.id;
    button.setAttribute('aria-pressed',String(link.id===preview.id));
    button.append(partnerNode('span',partnerDisplay(link)));
    if (link.unread&&partners.length>1) button.append(partnerNode('span',String(link.unread),'partner-count'));
    button.onclick=()=>{
      partnerHomeChoice=link.id;
      void refreshPartnerHome();
    };
    people.append(button);
    if (priorFocus===link.id) button.focus({preventScroll:true});
  }
  function section(title,action) {
    const region=partnerNode('section','','partner-home-section');
    const header=partnerNode('header','');
    header.append(partnerNode('h3',title));
    if (action) {
      const button=partnerNode('button',action.label,'quiet');
      button.type='button';
      button.onclick=()=>action.run(button);
      header.append(button);
    }
    region.append(header);
    body.append(region);
    return region;
  }
  const recent=section('更新动态',selected.unread ? {label:'全部标为已读',run:async button=>{
    button.disabled=true;
    try {
      await api('work-partners/'+preview.id+'/read',{method:'POST',body:{through:preview.through}});
      await refreshPartnerHome();
    } catch(error) {
      $('#partner-home-error').textContent=error.message;
    } finally { button.disabled=false; }
  }} : null);
  if (preview.updates.length) {
    const events=partnerNode('ul','','partner-home-list');
    const labels={created:'新增',updated:'更新',removed:'删除',archived:'归档',restored:'恢复',report:'转待汇报'};
    const formatting=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'});
    for (const event of preview.updates.slice(0,6)) {
      const row=partnerNode('li','');
      const detail=labels[event.action]+(event.source==='task'?'事项':'资料');
      const link=partnerNode('button',event.title||detail,'quiet partner-event-link');
      link.onclick=()=>openPartnerUpdate(preview.id,event.id);
      row.append(link,partnerNode('p',
        (event.unread?'未读 · ':'')+detail+' · '+formatting.format(event.at),event.unread?'small partner-event-unread':'small muted'));
      events.append(row);
    }
    recent.append(events);
  } else recent.append(partnerNode('p','暂无更新','small muted'));
  for (const [title,type,rows] of [['近期事项','tasks',preview.tasks],['近期资料','materials',preview.materials]]) {
    const region=section(title,{label:'查看明细',run:()=>openPartnerWork(selected.id,partnerDisplay(selected),type)});
    const entries=partnerNode('div','','partner-home-list');
    for (const row of rows) entries.append(partnerEntry(row));
    region.append(rows.length?entries:partnerNode('p','暂无记录','small muted'));
  }
}

const partnerNoticeControl=$('#partner-notice-toggle');
let partnerNoticeEnabled=false;
async function syncAndroidNotice(operation='sync') {
  const owner=currentUser?.id;
  if (!androidNoticeSupported||!owner||mustChange) return;
  const status=$('#partner-notice-status');
  try {
    const state=await nativeRequest('partner-notice',{owner,operation,enabled:!partnerNoticeEnabled});
    if (currentUser?.id!==owner||!state||typeof state.enabled!=='boolean') return;
    partnerNoticeEnabled=state.enabled;
    $('#partner-notice-settings').hidden=false;
    partnerNoticeControl.textContent=state.enabled?'关闭 Android 提醒':'开启 Android 提醒';
    status.textContent=state.scheduled?'手机会在后台定期检查新动态。锁屏和省电策略可能延后提醒。'
      : state.enabled&&!state.permitted?'请在 Android 系统设置中允许掌心工作簿发送通知。'
      : state.enabled?'当前设备暂未安排后台提醒。':'开启后，可在应用不在前台时收到提醒。';
  } catch(error) {
    if (currentUser?.id===owner) status.textContent='暂时无法读取 Android 提醒状态';
  }
}
partnerNoticeControl.onclick=async()=>{
  partnerNoticeControl.disabled=true;
  try { await syncAndroidNotice('toggle'); }
  finally { partnerNoticeControl.disabled=false; }
};
window.addEventListener('palm-work-native-ready',()=>syncAndroidNotice());

let updateRevision=0, displayedSharedPartner=null;
async function openSharedItem(route) {
  const dialog=$('#partner-update-dialog');
  const content=$('#partner-update-content');
  const owner=currentUser?.id;
  const request=++updateRevision;
  displayedSharedPartner=null;
  if (dialog.open) dialog.close();
  content.textContent='正在读取记录…';
  openDialog('#partner-update-dialog');
  try {
    const result=await api(route);
    if (!dialog.open||owner!==currentUser?.id||request!==updateRevision) return;
    if (!result.item) {content.textContent='相关记录已移除。';return;}
    displayedSharedPartner=route.split('/')[1];
    const entry=partnerEntry(result.item);
    entry.open=true;
    content.replaceChildren(entry);
  } catch(error) {
    if (dialog.open&&owner===currentUser?.id&&request===updateRevision) content.textContent=error.message;
  }
}
const openPartnerUpdate=(id,event)=>openSharedItem('work-partners/'+encodeURIComponent(id)+'/updates/'+encodeURIComponent(event));
$('#partner-update-dialog').addEventListener('close',()=>{
  if (!$('#partner-update-dialog').open) {
    displayedSharedPartner=null;
    $('#partner-update-content').replaceChildren();
  }
});

async function refreshPartnerHome() {
  clearTimeout(partnerHomeTimer);
  const owner=currentUser?.id;
  if (!owner||mustChange||document.hidden) return;
  const request=++partnerHomeRevision;
  const current=()=>request===partnerHomeRevision&&owner===currentUser?.id;
  const error=$('#partner-home-error');
  try {
    const query=partnerHomeChoice?'?'+new URLSearchParams({partner:partnerHomeChoice}):'';
    const data=await api('work-partners/home'+query);
    if (!current()) return;
    error.textContent='';
    if (partnerView&&!data.partners.some(link=>link.id===partnerView.id)) partnerDialog.close();
    if (reportContext?.partner&&!data.partners.some(link=>link.id===reportContext.partner)) reportDialog.close();
    if (displayedSharedPartner&&!data.partners.some(link=>link.id===displayedSharedPartner)) $('#partner-update-dialog').close();
    const newest=Math.max(0,...data.partners.filter(link=>!link.muted).map(link=>link.latest));
    if (lastPartnerNotice && (newest>lastPartnerNotice.newest||data.pending>lastPartnerNotice.pending)
      && !document.hidden && $('#toast').hidden && !document.querySelector('dialog[open]')) {
      notify('亲密号有新动态',openPartnerHome,'查看亲密号');
    }
    lastPartnerNotice={newest:Math.max(lastPartnerNotice?.newest??0,newest),pending:data.pending};
    const signature=JSON.stringify(data);
    if (signature!==partnerHomeSignature) {
      partnerHomeSignature=signature;
      renderPartnerHome(data);
    }
  } catch(issue) {
    if (current()) error.textContent=issue.message;
  } finally {
    if (current()&&!document.hidden) partnerHomeTimer=setTimeout(refreshPartnerHome,30000);
  }
}

function resetPartnerHome() {
  clearTimeout(partnerHomeTimer);
  partnerHomeRevision++;
  partnerHomeChoice=null;
  partnerHomeSignature='';
  lastPartnerNotice=null;
  setWorkPerspective('mine');
  $('#partner-home-people').replaceChildren();
  $('#partner-home-content').replaceChildren();
  $('#partner-home-caption').textContent='';
  $('#partner-home-error').textContent='';
  $('#work-nav-unread').hidden=true;
  $('#work-partner-unread').hidden=true;
}

$('#work-mine-tab').onclick=()=>setWorkPerspective('mine');
$('#work-partner-tab').onclick=()=>{setWorkPerspective('partners');void refreshPartnerHome();};
$('#partner-home-settings').onclick=managePartners;

async function refreshPartners() {
  const owner=currentUser?.id;
  try {
    const {links}=await api('work-partners');
    if (currentUser?.id!==owner) return;
    const list=$('#partner-links');
    list.replaceChildren();
    for (const link of links) {
      const caption=link.username ? (link.display_name===link.username?link.username:link.display_name+'（'+link.username+'）') : '已生成邀请码';
      const state=link.accepted_at?'已绑定 · 双向只读':link.outgoing&&link.username?'对方已申请，待你确认':link.outgoing?'等待对方填写邀请码':'等待发起人确认';
      const row=partnerNode('li','');
      const actions=partnerNode('div','','button-row');
      const action=(label,fn)=>{
        const button=partnerNode('button',label,'quiet outline');
        button.type='button';
        button.onclick=()=>fn(button);
        actions.append(button);
      };
      if (link.accepted_at) {
        action('工作看板',()=>openPartnerWork(link.id,caption));
        action(link.muted?'恢复提醒':'静音提醒',button=>partnerAction(button,async()=>{
          await api('work-partners/'+link.id+'/notice-settings',{method:'POST',body:{muted:!link.muted}});
          return link.muted?'已恢复对方的更新提醒':'已静音，更新仍会显示在工作首页';
        }));
      }
      if (!link.accepted_at&&link.outgoing&&link.username) action('确认绑定',button=>{
        if (!confirm('确认与 '+caption+' 绑定并双向共享工作内容？')) return;
        return partnerAction(button,async()=>{
          await api('work-partners/'+link.id+'/approve',{method:'POST',body:{}});
          return '已确认绑定';
        });
      });
      action(link.accepted_at?'解除绑定':'取消',button=>{
        if (link.accepted_at&&!confirm('解除与 '+caption+' 的绑定？双方将无法再通过亲密号查看彼此的工作内容。')) return;
        return partnerAction(button,async()=>{
          await api('work-partners/'+link.id,{method:'DELETE',body:{}});
          if (!link.username) {
            $('#partner-code').value='';
            $('#partner-code-panel').hidden=true;
          }
          return link.accepted_at?'已解除绑定':'已取消';
        });
      });
      row.append(partnerNode('strong',caption),partnerNode('p',state,'detail-meta'),actions);
      list.append(row);
    }
    if (!links.some(link=>!link.username&&link.outgoing)) {
      $('#partner-code').value='';
      $('#partner-code-panel').hidden=true;
    }
  } catch(error) { if (currentUser?.id===owner) $('#partner-status').textContent=error.message; }
}

async function partnerAction(button,fn) {
  const owner=currentUser?.id;
  button.disabled=true;
  try {
    const message=await fn();
    if (currentUser?.id!==owner) return;
    $('#partner-status').textContent=message;
    await refreshPartners();
    void refreshPartnerHome();
  } catch(error) { if (currentUser?.id===owner) $('#partner-status').textContent=error.message; }
  finally { button.disabled=false; }
}

$('#partner-invite').onclick=event=>partnerAction(event.currentTarget,async()=>{
  const {code}=await api('work-partners/invite',{method:'POST',body:{}});
  $('#partner-code').value=code;
  $('#partner-code-panel').hidden=false;
  $('#partner-code').select();
  return '把邀请码交给对方。对方提交申请后，你可以在这里确认。';
});
$('#partner-refresh').onclick=()=>refreshPartners();
$('#partner-join').onsubmit=event=>{
  event.preventDefault();
  if (!confirm('对方确认后，你们将可以互相查看工作事项和资料记录。提交申请？')) return;
  return partnerAction(event.submitter,async()=>{
    await api('work-partners/join',{method:'POST',body:{code:$('#partner-code-input').value}});
    $('#partner-join').reset();
    return '申请已提交，等待对方确认';
  });
};

const boardTypes={todo:'待办',report:'待汇报',archived:'已归档',materials:'资料'};
const boardDate=new Intl.DateTimeFormat('zh-CN',{timeZone:'UTC',month:'numeric',day:'numeric'});

function boardPeriod() {
  const view=partnerView;
  if (view.period==='custom') return [$('#partner-from').value,$('#partner-to').value];
  if (view.period==='month') {
    const first=archiveMonth(view.anchor);
    return [first,dayOffset(archiveMonth(first,1),-1)];
  }
  const weekday=new Date(view.anchor+'T12:00:00Z').getUTCDay();
  const monday=dayOffset(view.anchor,-((weekday+6)%7));
  return [monday,dayOffset(monday,6)];
}

function updateBoardPeriod() {
  const custom=partnerView.period==='custom';
  const [from,to]=boardPeriod();
  $('#partner-custom-dates').hidden=!custom;
  $('#partner-period-step').hidden=custom;
  for (const button of document.querySelectorAll('[data-partner-period]')) {
    button.setAttribute('aria-pressed',String(button.dataset.partnerPeriod===partnerView.period));
  }
  if (!custom) {
    $('#partner-from').value=from;
    $('#partner-to').value=to;
    const caption=day=>boardDate.format(new Date(day+'T12:00:00Z'));
    $('#partner-period-label').textContent=from.slice(0,4)+' 年 '+caption(from)+' – '+caption(to);
  }
  return [from,to];
}

function clearPartnerBoard() {
  $('#partner-board-summary').replaceChildren();
  $('#partner-board-trend').replaceChildren();
  $('#partner-board-projects').replaceChildren();
  $('#partner-work-list').replaceChildren();
  $('#partner-board-search').value='';
  $('#partner-board-filter').textContent='';
  $('#partner-work-status').textContent='';
  $('#partner-all').hidden=true;
  $('#partner-more').hidden=true;
}

function openPartnerWork(id,caption,type='all') {
  partnerView={id,caption,page:0,total:0,query:null,period:'month',anchor:nowDate(),type:type==='tasks'?'all':type,project:null};
  clearPartnerBoard();
  $('#partner-work-title').textContent=caption+'的工作看板';
  openDialog('#partner-work-dialog');
  void loadPartnerWork();
}

function filterPartnerBoard(type,project=null,focus) {
  if (!partnerView) return;
  partnerView.type=type;
  partnerView.project=project;
  void loadPartnerWork(false,focus);
}

function renderBoardSummary(data,view) {
  const metrics=$('#partner-board-summary');
  const projects=$('#partner-board-projects');
  const trend=$('#partner-board-trend');
  const priorFocus=document.activeElement?.dataset.boardMetric;
  metrics.replaceChildren();
  for (const [key,label] of Object.entries(boardTypes)) {
    const button=partnerNode('button','','quiet');
    button.type='button';
    button.dataset.boardMetric=key;
    button.setAttribute('aria-pressed',String(view.type===key&&view.project===null));
    button.onclick=()=>filterPartnerBoard(view.type===key&&view.project===null?'all':key,null,key);
    button.append(partnerNode('span',label),partnerNode('strong',String(data.totals[key])));
    metrics.append(button);
    if (priorFocus===key) button.focus({preventScroll:true});
  }
  projects.replaceChildren();
  for (const {project,count} of data.projects) {
    const row=partnerNode('li','');
    const chip=partnerNode('button','','quiet');
    chip.type='button';
    chip.setAttribute('aria-pressed',String(view.project===project));
    chip.onclick=()=>{
      filterPartnerBoard(view.project===project?'all':'materials',view.project===project?null:project);
      $('#partner-detail-title').scrollIntoView({block:'nearest'});
    };
    chip.append(partnerNode('span',project||'待整理'),partnerNode('strong',String(count)));
    row.append(chip);
    projects.append(row);
  }
  if (!data.projects.length) projects.append(partnerNode('li','此范围内暂无资料','muted small'));
  trend.replaceChildren();
  const max=data.trend.reduce((maximum,item)=>Math.max(maximum,item.archived+item.materials),1);
  for (const item of data.trend) {
    const row=partnerNode('li','');
    const bar=partnerNode('meter','');
    bar.max=max;
    bar.value=item.archived+item.materials;
    bar.setAttribute('aria-hidden','true');
    const caption=data.cadence==='month'?item.label.slice(0,4)+'/'+item.label.slice(5):
      boardDate.format(new Date(item.label+'T12:00:00Z'))+(data.cadence==='week'?'起':'');
    row.append(partnerNode('strong',caption),bar,partnerNode('span','归档 '+item.archived+' · 资料 '+item.materials,'muted small'));
    trend.append(row);
  }
  if (!data.trend.length) trend.append(partnerNode('li','此范围内暂无归档和资料','muted small'));
}

async function loadPartnerWork(more=false,metricFocus) {
  const view=partnerView;
  if (!partnerDialog.open||!view) return;
  const request=++partnerRevision;
  const status=$('#partner-work-status');
  const list=$('#partner-work-list');
  const next=$('#partner-more');
  next.hidden=true;
  if (!more) {
    const [from,to]=updateBoardPeriod();
    const q=$('#partner-board-search').value.trim();
    view.query=new URLSearchParams({from,to,type:view.type,q});
    if (view.project!==null) view.query.set('project',view.project);
    const filters=[boardTypes[view.type],view.project===null?'':view.project||'待整理',q?'关键词 '+q:''].filter(Boolean);
    $('#partner-board-filter').textContent=filters.join(' · ');
    $('#partner-all').hidden=filters.length===0;
    view.page=0;
    list.replaceChildren();
    if (!from||!to||from>to) {
      $('#partner-board-summary').replaceChildren();
      $('#partner-board-trend').replaceChildren();
      $('#partner-board-projects').replaceChildren();
      status.textContent='请选择起止日期，开始日期应不晚于结束日期。';
      return;
    }
  }
  status.textContent='正在读取…';
  try {
    const query=new URLSearchParams([...view.query,['page',view.page+1]]);
    const response=await api('work-partners/'+encodeURIComponent(view.id)+'/dashboard?'+query);
    if (request!==partnerRevision||!partnerDialog.open) return;
    view.page++;
    if (response.totals) {
      view.total=response.total;
      renderBoardSummary(response,view);
    }
    if (metricFocus) $('#partner-board-summary').querySelector('[data-board-metric="'+metricFocus+'"]')?.focus({preventScroll:true});
    for (const row of response.rows) {
      const entry=partnerEntry(row);
      const summary=entry.querySelector('summary');
      const date=boardDate.format(new Date(row.date+'T12:00:00Z'));
      summary.replaceChildren(partnerNode('span',row.title),partnerNode('span',boardTypes[row.item_type]+' · '+date,'small muted'));
      if (row.item_type==='archived') entry.querySelector('.detail-meta').textContent='归档于 '+row.date;
      list.append(entry);
    }
    status.textContent=view.total?'已显示 '+list.children.length+' / '+view.total+' 条':'此日期范围和筛选条件下没有记录';
    next.hidden=!response.hasMore;
  } catch(error) {
    if (request!==partnerRevision||!partnerDialog.open) return;
    if (error.status===404) clearPartnerBoard();
    status.textContent=error.message;
  }
}
for (const button of document.querySelectorAll('[data-partner-period]')) {
  button.onclick=()=>{
    if (!partnerView) return;
    partnerView.period=button.dataset.partnerPeriod;
    void loadPartnerWork();
  };
}
function stepPartnerPeriod(amount) {
  const view=partnerView;
  if (!view||view.period==='custom') return;
  view.anchor=view.period==='week'?dayOffset(view.anchor,amount*7):archiveMonth(view.anchor,amount);
  void loadPartnerWork();
}
$('#partner-previous').onclick=()=>stepPartnerPeriod(-1);
$('#partner-next').onclick=()=>stepPartnerPeriod(1);
$('#partner-all').onclick=()=>{
  $('#partner-board-search').value='';
  filterPartnerBoard('all');
};
$('#partner-work-form').onsubmit=event=>{event.preventDefault();void loadPartnerWork();};
$('#partner-more').onclick=()=>loadPartnerWork(true);
partnerDialog.addEventListener('close',()=>{
  if (partnerDialog.open) return;
  partnerView=null;
  partnerRevision++;
  $('#partner-work-title').textContent='亲密号工作看板';
  clearPartnerBoard();
});

const reportDialog=$('#work-report-dialog');
let reportContext=null, reportRevision=0;

function datesForReport(kind,anchor) {
  if (kind==='month') {
    const first=archiveMonth(anchor);
    return [first,dayOffset(archiveMonth(first,1),-1)];
  }
  const weekday=new Date(anchor+'T12:00:00Z').getUTCDay();
  const monday=dayOffset(anchor,-((weekday+6)%7));
  return [monday,dayOffset(monday,6)];
}

function setReportPeriod(from,to,kind) {
  $('#work-report-from').value=from;
  $('#work-report-to').value=to;
  $('#work-report-kind').value=kind;
}

function clearWorkReport() {
  reportContext=null;
  reportRevision++;
  $('#work-report-text').value='';
  $('#work-report-status').textContent='';
  $('#work-report-copy').disabled=true;
  $('#work-report-scope').textContent='';
  $('#work-report-project').value='';
}

function openWorkReport({partner=null,caption='我的工作',period='month',from,to,project=null}={}) {
  clearWorkReport();
  reportContext={partner,project,caption};
  $('#work-report-scope').textContent=caption+(project===null?'':project?' · '+project:' · 待整理资料');
  $('#work-report-project').value=project??'';
  setReportPeriod(from,to,period==='custom'?'report':period);
  openDialog('#work-report-dialog');
  void generateWorkReport();
}

async function generateWorkReport() {
  const context=reportContext;
  if (!context||!reportDialog.open) return;
  const request=++reportRevision;
  const status=$('#work-report-status');
  const from=$('#work-report-from').value,to=$('#work-report-to').value;
  if (!from||!to||from>to) {status.textContent='请选择有效的起止日期。';return;}
  const query=new URLSearchParams({from,to,kind:$('#work-report-kind').value});
  const chosen=$('#work-report-project').value.trim();
  if (chosen||context.project==='') query.set('project',chosen);
  const route=context.partner?'work-partners/'+encodeURIComponent(context.partner)+'/report':'work-report';
  status.textContent='正在整理周期内的事项和资料…';
  try {
    const result=await api(route+'?'+query);
    if (request!==reportRevision||!reportDialog.open) return;
    $('#work-report-text').value=result.text;
    $('#work-report-copy').disabled=false;
    status.textContent='可编辑正文，复制时会一并保留出处链接。';
  } catch(error) {
    if (request===reportRevision&&reportDialog.open) {
      if (error.status===404) {
        $('#work-report-text').value='';
        $('#work-report-copy').disabled=true;
      }
      status.textContent=error.message;
    }
  }
}

$('#work-report-form').onsubmit=event=>{event.preventDefault();void generateWorkReport();};
for (const kind of ['week','month']) {
  $('#work-report-this-'+kind).onclick=()=>{
    setReportPeriod(...datesForReport(kind,nowDate()),kind);
    void generateWorkReport();
  };
}
$('#work-report-copy').onclick=async()=>{
  const input=$('#work-report-text');
  const request=reportRevision;
  try {
    await navigator.clipboard.writeText(input.value);
    if (request===reportRevision&&reportDialog.open) $('#work-report-status').textContent='汇报已复制。';
  } catch {
    if (request!==reportRevision||!reportDialog.open) return;
    input.focus();
    input.select();
    $('#work-report-status').textContent='已选中正文，可手动复制。';
  }
};
reportDialog.addEventListener('close',()=>{if(!reportDialog.open)clearWorkReport();});
$('#partner-report').onclick=()=>{
  if (!partnerView) return;
  const [from,to]=boardPeriod();
  if (from&&to&&from<=to) openWorkReport({partner:partnerView.id,caption:partnerView.caption,from,to,period:partnerView.period,project:partnerView.project});
};
$('#own-report').onclick=()=>{
  const year=$('#material-year').value||nowDate().slice(0,4);
  const month=$('#material-month').value;
  const project=$('#material-project-filter').value||null;
  if (month||year===nowDate().slice(0,4)) {
    const [from,to]=datesForReport('month',month?year+'-'+month+'-01':nowDate());
    openWorkReport({from,to,project});
  } else openWorkReport({from:year+'-01-01',to:year+'-12-31',period:'custom',project});
};

async function integrationStatus(){
  const {tokens}=await api('integration');
  const labels={read:'事项只读',write:'事项读写',review:'总结只读'};
  $('#integration-status').textContent=tokens.length?'已启用 '+[...new Set(tokens.map(token=>token.client?'掌心助理一键授权':labels[token.scope]))].join('、'):'尚未启用联动令牌';
}
$('#sidebar-account').onclick=()=>$('#settings-button').click();
$('#settings-button').onclick=async()=>{$('#account-name').textContent=currentUser?.displayName??'';$('#account-username').textContent='账号：'+(currentUser?.username??'');$('#settings-error').textContent='';$('#token-panel').hidden=true;$('#integration-token').value='';showWorkspace('account',true);void refreshPartners();void syncAndroidNotice();try{await integrationStatus();}catch(e){$('#settings-error').textContent=e.message;}};
$('#generate-token').onclick=async e=>{if(!confirm('生成新令牌后，同类旧令牌会立即失效。继续吗？'))return;e.currentTarget.disabled=true;try{const r=await api('integration',{method:'POST',body:{scope:$('#integration-scope').value}});$('#integration-token').value=r.token;$('#token-panel').hidden=false;await integrationStatus();}catch(err){$('#settings-error').textContent=err.message;}finally{$('#generate-token').disabled=false;}};
$('#revoke-token').onclick=async()=>{try{await api('integration/revoke',{method:'POST',body:{scope:$('#integration-scope').value}});$('#token-panel').hidden=true;$('#integration-token').value='';await integrationStatus();notify('联动令牌已撤销');}catch(e){$('#settings-error').textContent=e.message;}};
function showPassword(forced=false){$('#password-form').reset();$('#password-heading').textContent=forced?'首次使用，请设置新密码':'修改访问密码';$('#password-close').hidden=forced;openDialog('#password-dialog');}
$('#password-dialog').addEventListener('cancel',e=>{if(mustChange)e.preventDefault();});
$('#change-password').onclick=()=>showPassword();
$('#password-form').addEventListener('submit',async e=>{e.preventDefault();const error=$('#password-form .form-error');error.textContent='';if($('#new-password').value!==$('#confirm-password').value){error.textContent='两次新密码不一致';return;}const button=e.submitter;button.disabled=true;try{const result=await api('password',{method:'POST',body:{current:$('#old-password').value,password:$('#new-password').value}});mustChange=false;currentUser=result.user;$('#password-dialog').close();$('#password-form').reset();notify('新密码已保存');showRecovery(result.recoveryCode);void refreshPartnerHome();await load();}catch(err){error.textContent=err.message;}finally{button.disabled=false;}});
$('#logout-button').onclick=async()=>{try{await api('logout',{method:'POST',body:{}});logoutUI();}catch(e){$('#settings-error').textContent=e.message;}};
const materials = setupMaterials({api, notify, nowDate, openDialog, showTask: details, showTaskDraft: openTaskDraft, showLibrary:()=>showWorkspace('materials',true), account: () => currentUser?.id});
window.addEventListener('online',()=>{if(!$('#app-view').hidden&&!mustChange){load();void refreshPartnerHome();}});
document.addEventListener('visibilitychange',()=>{
  if (document.hidden) {clearTimeout(partnerHomeTimer);return;}
  if ($('#app-view').hidden||mustChange) return;
  if (!document.querySelector('dialog[open]')) load();
  void refreshPartnerHome();
});
try{const session=await api('session');if(session.authenticated){currentUser=session.user;await enter(session.mustChange);}else logoutUI();}catch(e){logoutUI();$('#login-error').textContent='暂时无法连接服务器，请检查网络后刷新。';}
