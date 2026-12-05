import {
  nativeUploadPort, androidVersion, supportsFolderUpload, requiresAndroidUpload, nativeRequest, fileURL, isImage, option, fileSizeLabel, capacityLabel
} from './materials-native.js';
export { nativeRequest };

const supportsMixedUpload = Boolean(androidVersion && (+androidVersion[1]>1
  || (+androidVersion[1]===1 && (+androidVersion[2]>13 || (+androidVersion[2]===13 && +androidVersion[3]>=4)))));

export function setupMaterials({api, notify, nowDate, openDialog, showTask, showTaskDraft, showLibrary, account}) {
  const $ = id => document.getElementById(id);
  const library = $('materials-workspace');
  const dialog = $('material-dialog');
  const form = $('material-form');
  const projectFilter = $('material-project-filter');
  const yearFilter = $('material-year');
  const monthFilter = $('material-month');
  const overview = $('material-overview');
  const taskSelect = $('material-task');
  const picker = $('material-files');
  const folderButton = $('material-folder-pick');
  const folderSkipped = $('material-folder-skipped');
  const folderList = $('material-folder-groups');
  let folderPreview, folderRequest;
  const selectionFiles = () => supportsMixedUpload
    ? [...(folderPreview?.files??[]),...picker.files] : folderPreview?.files??[...picker.files];
  const driveEntry = $('material-drive-entry');
  const driveURL = $('material-drive-url');
  const clearFiles = $('material-clear-files');
  const representative = $('material-cover');
  const error = form.querySelector('.form-error');
  const detailsDialog = $('material-detail-dialog');
  const previewDialog = $('material-preview-dialog');
  const annualDialog = $('annual-dialog');
  let record, currentDetail, loadedQuery, annualPoll, annualRevision = 0;
  let page = 1, revision = 0, editorRevision = 0, viewingOverview = false;

  let currentView = null;
  const savedViews = new Map();

  function setFilters(query) {
    preferredYears([],query.get('year') || nowDate().slice(0,4));
    monthFilter.value=query.get('month') || '';
    const project=query.get('project') || '';
    if (project && ![...projectFilter.options].some(entry=>entry.value===project)) {
      projectFilter.append(option(project,project));
    }
    projectFilter.value=project;
    $('material-type').value=query.get('type') || '';
    $('material-search').value=query.get('q') || '';
    $('material-pending').checked=query.get('pending')==='1';
  }

  function expand(button, panel, open) {
    $(button).setAttribute('aria-expanded',String(open));
    $(panel).hidden=!open;
  }

  function setView(view) {
    if (view!==currentView) {
      if (currentView) savedViews.set(currentView,{query:filters(),overview:viewingOverview});
      currentView=view;
      if (view) {
        const saved=savedViews.get(view);
        setFilters(saved?.query ?? new URLSearchParams());
        viewOverview(saved?.overview ?? view==='review',false);
        expand('material-filter-toggle','material-filter-fields',false);
        $('material-review-actions').open=false;
      }
    }
    const reviewing=view==='review';
    library.hidden=!view;
    $('materials-title').textContent=reviewing?'回顾':'资料';
    $('material-add').hidden=reviewing;
    $('material-inbox-open').hidden=reviewing;
    $('material-review-controls').hidden=!reviewing;
    $('material-recent').hidden=reviewing;
    clearTimeout(backgroundTimer);
    clearTimeout(deviceTimer);
    deviceRevision++;
    if (!reviewing) resetFeishuAuthorization();
    updateUploadCenter();
    if (!view) { revision++; return; }
    refresh();
    if (!reviewing) {
      renderResumeButton();
      void refreshInboxBadge();
      void refreshBackground();
      void refreshDeviceUpload();
      return;
    }
    void refreshBase();
    const user=account();
    api('materials/upload-limits').then(info=>{
      if(account()!==user||currentView!=='review')return;
      const capacity=$('material-capacity-status');
      capacity.hidden=info.storage!=='feishu';
      capacity.textContent=capacity.hidden?'':capacityLabel(info);
    }).catch(()=>{});
  }

  let baseRequest = 0;
  async function refreshBase() {
    const cursor = ++baseRequest;
    const year = yearFilter.value || nowDate().slice(0,4);
    const owner = account();
    try {
      const result = await api('materials/base/status?'+new URLSearchParams({year}));
      if (baseRequest!==cursor || owner!==account() || library.hidden) return;
      $('material-base-sync').hidden = !result.enabled;
      $('material-base-bind').hidden = !result.canAuthorize || result.bound;
      $('material-base-open').hidden = !result.bound || !result.baseAvailable;
      $('material-base-revoke').hidden = !result.bound;
      const status = $('material-base-status');
      status.hidden = !result.enabled;
      const sync = result.sync;
      if (!sync) {
        status.textContent = '尚未同步 '+year+' 年资料。';
        return;
      }
      const when = new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',dateStyle:'short',timeStyle:'short'}).format(new Date(sync.at));
      const report = sync.report ?? {};
      if (sync.state==='failed') {
        status.textContent = year+' 年 · '+when+' 同步失败。'+(report.message??'')+'可再次点击同步重试。';
      } else {
        const dashboard = report.dashboard?.state;
        const dashboardText = dashboard==='ready'?'，汇报图表已更新':dashboard==='permission'?'，飞书仪表盘权限待开通':dashboard==='retry'?'，汇报图表待重试':'';
        const reader = report.readerPending?'。只读访问授权待确认':'';
        status.textContent = year+' 年 · '+when+' 已同步 '+report.records+' 条'+dashboardText+reader+'。';
      }
    } catch {}
  }

  $('material-base-sync').onclick=async()=>{
    const button = $('material-base-sync');
    const owner = account();
    button.disabled = true;
    try {
      const result = await api('materials/sync-base',{method:'POST',body:{year:yearFilter.value}});
      if (account()===owner) notify('已同步 '+result.records+' 条资料'+(result.removed?'，标记移除 '+result.removed+' 条':''));
    } catch(error) {
      if (account()===owner) notify(error.message);
    } finally {
      button.disabled = false;
      if (account()===owner) void refreshBase();
    }
  };

  const authorizationPanel = $('material-base-authorization');
  const verification = $('material-feishu-verify');
  const verificationStatus = $('material-feishu-result');
  let verifyTimer;
  function resetFeishuAuthorization() {
    clearTimeout(verifyTimer);
    authorizationPanel.hidden = true;
    verification.removeAttribute('href');
    $('material-feishu-code').textContent = '';
    verificationStatus.textContent = '';
  }
  $('material-base-bind').onclick = async () => {
    const button = $('material-base-bind');
    const owner = account();
    button.disabled = true;
    try {
      const grant = await api('materials/base/authorize',{method:'POST',body:{}});
      if (owner!==account() || library.hidden) return;
      verification.href = grant.url;
      if (/PalmWork\//.test(navigator.userAgent)) verification.removeAttribute('target');
      $('material-feishu-code').textContent = grant.userCode;
      verificationStatus.textContent = '等待飞书确认';
      authorizationPanel.hidden = false;
      clearTimeout(verifyTimer);
      verifyTimer = setTimeout(checkFeishuAuthorization,5500);
    } catch (error) { if (owner===account()) notify(error.message); }
    finally { button.disabled = false; }
  };

  async function checkFeishuAuthorization() {
    clearTimeout(verifyTimer);
    if (authorizationPanel.hidden || library.hidden) return;
    const owner = account();
    const button = $('material-feishu-check');
    if (button.disabled) return;
    button.disabled = true;
    try {
      const {state,retryAfter} = await api('materials/base/authorize/check',{method:'POST',body:{}});
      if (owner!==account() || authorizationPanel.hidden || library.hidden) return;
      if (state==='pending') {
        verificationStatus.textContent = '等待飞书确认';
        verifyTimer = setTimeout(checkFeishuAuthorization,Math.max(5000,retryAfter??5000));
      } else {
        resetFeishuAuthorization();
        if (state==='bound'||state==='reader-pending') {
          notify(state==='bound'?'已绑定飞书账号':'已绑定飞书账号，请再同步一次完成看板读取授权');
          void refreshBase();
        } else notify('授权已结束，可重新发起');
      }
    } catch (error) {
      if (owner===account() && !authorizationPanel.hidden) verificationStatus.textContent = error.message;
    } finally { button.disabled = false; }
  }
  $('material-feishu-check').onclick = checkFeishuAuthorization;

  $('material-base-revoke').onclick = async () => {
    if (!confirm('撤销当前飞书账号对汇报看板的只读权限？')) return;
    const button = $('material-base-revoke');
    button.disabled = true;
    try {
      await api('materials/base/revoke',{method:'POST',body:{}});
      notify('飞书只读授权已撤销');
      void refreshBase();
    } catch (error) { notify(error.message); }
    finally { button.disabled = false; }
  };

  function filters() {
    return new URLSearchParams({
      year: yearFilter.value || nowDate().slice(0, 4), month: monthFilter.value, project: projectFilter.value,
      type: $('material-type').value, q: $('material-search').value.trim(), pending: $('material-pending').checked ? '1' : '',
    });
  }
  function preferredYears(extra, selected) {
    const current = Number(nowDate().slice(0, 4));
    const choices = [current + 1, current, current - 1, current - 2, ...extra.map(Number), Number(selected)];
    yearFilter.replaceChildren(...[...new Set(choices)].filter(Number.isFinite).sort((a, b) => b - a).map(year => option(year + ' 年', year)));
    yearFilter.value = selected;
  }
  function node(tag, text = '', className = '') {
    const element = document.createElement(tag);
    element.textContent = text;
    if (className) element.className = className;
    return element;
  }
  const storageName = storage => storage === 'feishu' ? '飞书' : '本地';
  const storageTag = storage => node('span', storageName(storage), 'storage-tag' + (storage === 'feishu' ? ' storage-cloud' : ''));
  function originalBackup(item) {
    const backup=item.backup??{
      feishu:item.files.filter(file=>file.storage==='feishu').length,
      local:item.files.filter(file=>file.storage==='local').length,pending:0,paused:0
    };
    const facts=[];
    if (backup.feishu) facts.push(backup.feishu+' 份已存飞书');
    if (backup.local) facts.push(backup.local+' 份仅存服务器');
    if (backup.pending>backup.paused) facts.push((backup.pending-backup.paused)+' 份正在保存');
    if (backup.paused) facts.push(backup.paused+' 份待重试');
    if (item.links?.sources) facts.push(item.links.sources+' 项飞书关联');
    const label=backup.pending>backup.paused?'保存中':backup.paused?'待补传':
      backup.local?(backup.feishu?'部分已存飞书':'仅存服务器'):
      backup.feishu?'已存飞书':item.links?.sources?'飞书关联':'无原件';
    const tone=backup.pending||backup.local?' pending-backup':backup.feishu?' location-cloud':'';
    return {label,tone,detail:facts.join(' · ')||'尚无附件'};
  }
  const organizationLabel=project=>project?'已归项目 · '+project:'待整理 · 未归项目';

  function fileIcon(file) {
    const ext = (file?.ext || file?.name?.match(/\.[^.]+$/)?.[0] || '').slice(1).toLowerCase();
    return node('span', ext ? ext.toUpperCase() : '资料', 'material-type type-' + ext.replace(/[^a-z0-9]/g, ''));
  }

  function renderRecord(item) {
    const button = node('button', '', 'material-record');
    button.type = 'button';
    const cover = item.files.find(file => file.id === item.representative && file.preview) ?? item.files.find(file=>file.ext==='.pdf');
    const main = node('span', '', 'material-record-main');
    if (cover) {
      const image = node('img', '', 'material-cover');
      image.src = fileURL(cover.id, '?thumbnail=1');
      image.alt = '';
      image.loading = 'lazy';
      image.addEventListener('error', () => image.replaceWith(fileIcon(cover)), {once: true});
      main.append(image);
    } else main.append(fileIcon(item.files[0]));
    const summary = node('span', '', 'material-record-body');
    summary.append(node('strong', item.title));
    const meta = node('span',item.files.length+' 份上传附件'+(item.links?.sources?' · 飞书关联 '+item.links.files+' 份':''),'material-meta');
    if (item.task_id) meta.append(' · 已关联事项');
    meta.append(node('span',' · '+item.occurred,'material-compact-meta'));
    summary.append(node('span',organizationLabel(item.project),'material-organize-state material-compact-meta'));
    summary.append(meta);
    const hit=item.textMatches?.[0];
    if (hit) summary.append(node('span',matchLocation(hit)+' · '+hit.excerpt,'material-text-match'));
    main.append(summary);
    const backup=originalBackup(item);
    const badge=node('span',backup.label,'material-location-cell'+backup.tone);
    badge.setAttribute('aria-label','原件备份 · '+backup.detail);
    badge.title=backup.detail;
    button.append(main, node('span', item.project || '待整理', 'material-project-cell'),
      node('span', item.occurred, 'material-date-cell'),
      badge,
      node('span', '›', 'material-open-cell'));
    button.lastElementChild.setAttribute('aria-hidden', 'true');
    button.onclick = () => showDetails(item);
    return button;
  }

  function matchLocation(hit) {
    if (hit.origin==='speech') return hit.name+' · '+speechTime(hit.start);
    if (!hit.section) return hit.name;
    return hit.name+(hit.ext==='.pptx'?' · 第 '+hit.section+' 张幻灯片':' · 第 '+hit.section+' 页');
  }

  function downloadLink(file, text = '下载原件') {
    const link = node('a', text, 'quiet outline');
    link.href = fileURL(file.id);
    link.download = file.name;
    return link;
  }

  const categories = [['photos','照片'],['video','视频'],['audio','音频'],['documents','文档']];
  function fileCategory(file) {
    if (file.category) return file.category;
    const name = file.name.toLowerCase();
    if (/\.(jpe?g|png|webp|gif|heic|heif)$/.test(name)) return 'photos';
    if (/\.(mp4|m4v|mov|webm)$/.test(name)) return 'video';
    if (/\.(mp3|m4a|aac|wav|ogg|opus|flac|amr)$/.test(name)) return 'audio';
    return 'documents';
  }
  function groupedRows(target, files, render) {
    const rows = [];
    for (const [key,label] of categories) {
      const group = files.map((file,index)=>({file,index})).filter(item=>fileCategory(item.file)===key);
      if (!group.length) continue;
      rows.push(node('li',label+' · '+group.length,'attachment-group-label'));
      for (const {file,index} of group) rows.push(render(file,index));
    }
    target.replaceChildren(...rows);
  }

  function attachmentRow(file) {
    const row = node('li', '', 'attachment-row');
    const information = node('span', '', 'attachment-info');
    information.append(node('strong', file.name), node('small', fileSizeLabel(file)), storageTag(file.storage));
    if (file.folder) information.append(node('small',file.folder));
    row.append(fileIcon(file), information);
    return row;
  }

  function photoGallery(files) {
    const gallery=node('div','','photo-gallery');
    for(const file of files){
      const button=node('button','','photo-thumb');
      button.type='button';
      button.setAttribute('aria-label','预览 '+file.name);
      const image=node('img');
      image.alt=file.title||file.name;
      image.loading='lazy';
      image.addEventListener('error',()=>image.replaceWith(fileIcon(file)),{once:true});
      image.src=fileURL(file.id,'?thumbnail=1');
      button.append(image);
      button.onclick=()=>showPreview(file);
      gallery.append(button);
    }
    return gallery;
  }

  function showPreview(file) {
    const body = $('material-preview-body');
    const source = fileURL(file.id,'?preview=1');
    const office = ['.docx','.pptx'].includes(file.ext);
    const name = node('p',file.name,'file-preview-name');
    const media = node(office?'section':file.audio?'audio':file.video?'video':'img','','material-original');
    if (file.audio || file.video) {
      media.controls = true;
      media.preload = 'metadata';
      if (file.video) media.playsInline = true;
      media.setAttribute('aria-label',file.name);
      const details = node('p','','muted small');
      media.addEventListener('loadedmetadata',()=>{
        if (Number.isFinite(media.duration)) details.textContent = durationLabel(media.duration);
      },{once:true});
      body.replaceChildren(name,details,media,downloadLink(file));
      if (file.audio) api('materials/files/'+encodeURIComponent(file.id)+'/metadata').then(({duration})=>{
        if (duration && !details.textContent) details.textContent = durationLabel(duration);
      }).catch(()=>{});
    } else {
      body.replaceChildren(name,media,downloadLink(file));
    }
    if (office) {
      media.classList.add('material-excerpt');
      media.textContent = '正在读取预览…';
      api('materials/files/'+encodeURIComponent(file.id)+'/metadata').then(({lines})=>{
        media.replaceChildren(...(lines.length ? lines.map(line=>node('p',line))
          : [node('p','此文件没有可提取的文字，可下载原件。','muted')]));
      }).catch(err=>{media.textContent=err.message;});
    } else {
      if (!file.audio && !file.video) media.alt = file.ext==='.pdf'?'PDF 首页 · '+file.name:file.name;
      media.addEventListener('error', () => media.replaceWith(node('p',file.audio||file.video?'暂时无法播放，请下载原件。':'暂时无法预览，请下载原件。','error')),{once:true});
      media.src = file.ext==='.pdf'?fileURL(file.id,'?thumbnail=1'):source;
    }
    openDialog('#material-preview-dialog');
  }

  const speechDialog=$('material-transcript-dialog');
  const speechAudio=$('material-transcript-audio');
  const speechStatus=$('material-transcript-status');
  const speechStart=$('material-transcript-start');
  const speechLines=$('material-transcript-lines');
  let speechTimer;
  let speechRevision=0;
  let speechFetch;
  let speechBlob;
  function speechTime(ms) {
    const seconds=Math.floor(ms/1000);
    return String(Math.floor(seconds/60)).padStart(2,'0')+':'+String(seconds%60).padStart(2,'0');
  }
  function clearSpeech() {
    speechRevision++;
    clearTimeout(speechTimer);
    speechStatus.textContent='';
    speechLines.replaceChildren();
    $('material-transcript-name').textContent='';
    speechAudio.onloadedmetadata=null;
    speechAudio.pause();
    speechFetch?.abort();
    speechFetch=null;
    if (speechBlob) URL.revokeObjectURL(speechBlob);
    speechBlob=null;
    speechAudio.removeAttribute('src');
    speechAudio.load();
    speechStart.hidden=true;
    speechStart.disabled=false;
  }
  speechDialog.addEventListener('close',clearSpeech);

  function showTranscript(file,startAt=null) {
    clearSpeech();
    const request=speechRevision;
    const owner=account();
    const alive=()=>request===speechRevision&&owner===account()&&speechDialog.open;
    const route='materials/files/'+encodeURIComponent(file.id)+'/transcript';
    $('material-transcript-name').textContent=file.name;
    const audioSource=fileURL(file.id,'?preview=1');
    if (startAt===null||file.storage!=='feishu') speechAudio.src=audioSource;
    speechStatus.textContent='正在查看转写状态…';
    openDialog('#material-transcript-dialog');
    let jump=0;
    let loadingAudio;
    const seekAudio=async (ms,play=false)=>{
      const cycle=++jump;
      try {
        if (file.storage==='feishu'&&!speechBlob) {
          speechFetch ??= new AbortController();
          loadingAudio ??= fetch(audioSource,{signal:speechFetch.signal}).then(async response=>{
            if (!response.ok) throw Error('暂时无法读取飞书录音。');
            const blob=await response.blob();
            if (alive()) speechBlob=URL.createObjectURL(blob);
          }).finally(()=>{loadingAudio=null;});
          await loadingAudio;
        }
        if (!alive()||cycle!==jump) return;
        const apply=()=>{
          if (!alive()||cycle!==jump) return;
          speechAudio.currentTime=ms/1000;
          if (play) speechAudio.play().catch(()=>{});
        };
        if (speechBlob&&speechAudio.src!==speechBlob) speechAudio.src=speechBlob;
        if (speechAudio.readyState) apply();
        else speechAudio.onloadedmetadata=apply;
      } catch (error) {
        if (alive()&&cycle===jump) speechStatus.textContent=error.message;
      }
    };
    if (startAt!==null) void seekAudio(startAt);

    async function load(method='GET') {
      try {
        const result=await api(route,method==='POST'?{method,body:{}}:undefined);
        if (!alive()) return;
        const active=['queued','running'].includes(result.state);
        speechStart.hidden=!result.available||active||result.state==='done';
        speechStart.textContent=result.state==='failed'?'重试转写':'开始转写';
        const any=result.segments.length>0;
        const finished=any?'点时间可播放对应片段。':'没有识别到清晰的人声。';
        speechStatus.textContent=result.state==='done'?(result.truncated?'已转写前 30 分钟。':'')+finished
          :result.state==='running'?'正在转写。可以关闭窗口，稍后回来查看。'
          :result.state==='queued'?'已排队。可以关闭窗口，稍后回来查看。'
          :result.state==='failed'?'本次转写未完成，可以重试。'
          :result.available?'在本机生成可搜索的文字，最长转写前 30 分钟。':'转写服务暂不可用。';
        if (result.state==='done') speechLines.replaceChildren(...result.segments.map(segment=>{
          const row=node('div','','material-speech-line');
          const seek=node('button',speechTime(segment.start),'quiet outline');
          seek.type='button';
          seek.setAttribute('aria-label','播放 '+speechTime(segment.start)+' 的录音');
          seek.onclick=()=>seekAudio(segment.start,true);
          row.append(seek,node('p',segment.text));
          return row;
        }));
        if (active) speechTimer=setTimeout(load,2800);
      } catch (error) {
        if (alive()) speechStatus.textContent=error.message;
      }
    }
    speechStart.onclick=async ()=>{
      speechStart.disabled=true;
      try {await load('POST');}
      finally {if (alive()) speechStart.disabled=false;}
    };
    void load();
  }

  function durationLabel(seconds) {
    const duration = Math.round(seconds);
    return '时长 '+Math.floor(duration/60)+' 分 '+duration%60+' 秒';
  }

  function renderDriveLinks(item, owner) {
    const section = node('section','','dialog-section linked-drive');
    section.setAttribute('aria-label','飞书原件');
    const route = 'materials/record/'+encodeURIComponent(item.id)+'/drive-links';
    const auth = 'materials/drive-links/authorization';
    const alive = () => currentDetail===item&&account()===owner&&detailsDialog.open;
    const status = node('p','','muted small');
    status.setAttribute('role','status');
    const error = node('p','','error');
    error.setAttribute('role','alert');
    const form = node('form','','drive-link-entry');
    const label = node('label','飞书文件或文件夹链接');
    const field = node('input');
    field.type = 'url';
    field.required = true;
    field.maxLength = 2048;
    field.placeholder = '粘贴飞书链接';
    label.append(field);
    const add = node('button','关联到这条资料','quiet outline');
    add.type = 'submit';
    form.append(label,add);
    const controls = node('div','','button-row');
    const authorize = node('button','授权读取飞书清单','quiet outline');
    const disconnect = node('button','结束本次读取授权','quiet');
    authorize.type = disconnect.type = 'button';
    authorize.hidden = disconnect.hidden = true;
    controls.append(authorize,disconnect);
    const authBox = node('div','','overview-panel');
    authBox.hidden = true;
    const links = node('div','','drive-links-list');
    section.append(node('h3','飞书原件'),form,status,error,controls,authBox,links);

    function outbound(text,url) {
      const anchor = node('a',text,'quiet outline');
      anchor.href = url;
      if (!/PalmWork\//.test(navigator.userAgent)) anchor.target = '_blank';
      anchor.rel = 'noopener noreferrer';
      return anchor;
    }
    function time(value) {
      return new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',dateStyle:'short',timeStyle:'short'}).format(new Date(value));
    }
    function applyAuthorization(enabled,authorized,expiresAt) {
      authorize.hidden = !enabled||authorized;
      disconnect.hidden = !authorized;
      status.textContent = authorized?'仅本次会话可读取飞书清单，授权有效至 '+time(expiresAt)+'。'
        :enabled?'关联后可授权核对清单。飞书仍控制原件可见范围。':'可保存私有链接，清单读取暂不可用。';
    }
    async function updateAuthorization() {
      try {
        const result = await api(auth);
        if (alive()) applyAuthorization(result.enabled,result.authorized,result.expiresAt);
      } catch (err) { if (alive()) error.textContent=err.message; }
    }
    async function checkAuthorization() {
      if (!alive()||authBox.hidden) return;
      try {
        const result = await api(auth+'/check',{method:'POST',body:{}});
        if (!alive()) return;
        if (result.state==='pending') {
          setTimeout(checkAuthorization,Math.max(5000,result.retryAfter??5000));
        } else {
          authBox.hidden = true;
          if (result.state==='authorized') {
            applyAuthorization(true,true,result.expiresAt);
            notify('已授权。点「核对文件清单」读取目录。');
          } else {
            error.textContent = result.state==='no-scope'?'飞书应用尚未开放云盘清单权限。已保存的链接可以直接打开。':'授权已结束，可重新发起。';
          }
        }
      } catch (err) { if (alive()) error.textContent=err.message; }
    }
    authorize.onclick = async () => {
      authorize.disabled = true;
      error.textContent = '';
      try {
        const grant = await api(auth,{method:'POST',body:{}});
        if (!alive()) return;
        authBox.replaceChildren(node('p','在飞书授权页核对设备码 '+grant.userCode+'，确认后返回。'),
          outbound('前往飞书授权',grant.url));
        authBox.hidden = false;
        setTimeout(checkAuthorization,5500);
      } catch (err) { if (alive()) error.textContent=err.message; }
      finally {authorize.disabled=false;}
    };
    disconnect.onclick = async () => {
      try {
        await api(auth+'/disconnect',{method:'POST',body:{}});
        if (!alive()) return;
        authBox.hidden = true;
        void updateAuthorization();
      } catch (err) { if (alive()) error.textContent=err.message; }
    };

    function fileRow(file) {
      const row = node('li','','attachment-row');
      const text = node('span','','attachment-info');
      text.append(node('strong',file.path+file.name));
      if (!file.available) text.append(node('small','上次核对已移除'));
      row.append(fileIcon(file),text,outbound('去飞书查看',file.url));
      return row;
    }
    function showLink(source) {
      const card = node('article','','overview-panel drive-link-card');
      const heading = node('h4',source.label);
      const description = source.counts
        ? '上次核对 '+time(source.checkedAt)+' · '+source.counts.total+' 份 · 新增 '+source.counts.added+' · 移除 '+source.counts.removed+' · 变更 '+source.counts.changed
        : '已登记链接，待核对文件清单';
      card.append(heading,node('p',description,'muted small'));
      if (source.counts) card.append(node('p',categories.map(([key,name])=>name+' '+source.counts[key]).join(' · '),'muted small'));
      const action = node('div','','button-row');
      const check = node('button','核对文件清单','quiet outline');
      const remove = node('button','移除关联','quiet danger');
      check.type = remove.type = 'button';
      action.append(outbound(source.type==='folder'?'去飞书打开目录':'去飞书打开',''+source.url),check,remove);
      card.append(action);
      check.onclick = async () => {
        check.disabled = true;
        check.textContent = '正在核对…';
        error.textContent = '';
        try {
          const {link} = await api(route+'/'+source.id+'/check',{method:'POST',body:{}});
          if (alive()) {
            card.replaceWith(showLink(link));
            if (!library.hidden) refresh();
          }
        } catch (err) {
          if (alive()) {
            error.textContent=err.message;
            void updateAuthorization();
          }
        } finally {check.disabled=false;check.textContent='核对文件清单';}
      };
      remove.onclick = async () => {
        if (!confirm('移除这条飞书关联？飞书里的原件会保留。')) return;
        try {
          await api(route+'/'+source.id+'/remove',{method:'POST',body:{}});
          if (alive()) {
            card.remove();
            if (!library.hidden) refresh();
          }
        } catch (err) { if (alive()) error.textContent=err.message; }
      };

      if (source.files.length) {
        const details = node('details');
        details.append(node('summary','查看文件清单'));
        const list = node('ul','','material-file-list');
        list.append(...source.files.map(fileRow));
        details.append(list);
        if (source.hasMore) {
          let offset = source.files.length;
          const more = node('button','加载更多','quiet outline');
          more.type = 'button';
          more.onclick = async () => {
            more.disabled = true;
            try {
              const result = await api(route+'/'+source.id+'?'+new URLSearchParams({offset,checkedAt:source.checkedAt}));
              if (!alive()) return;
              list.append(...result.files.map(fileRow));
              offset = result.next;
              more.hidden = offset==null;
            } catch (err) { if (alive()) error.textContent=err.message; }
            finally {more.disabled=false;}
          };
          details.append(more);
        }
        card.append(details);
      }
      if (source.history?.length>1) {
        const history = node('details');
        history.append(node('summary','最近核对记录'));
        for (const entry of source.history) {
          history.append(node('p',time(entry.at)+' · '+entry.total+' 份 · 新增 '+entry.added+' · 移除 '+entry.removed+' · 变更 '+entry.changed,'muted small'));
          for (const [key,label] of [['added','新增'],['removed','移除'],['changed','变更']]) {
            const names=entry.changes?.[key]??[];
            if (!names.length) continue;
            const tail=entry[key]>names.length?' 等 '+entry[key]+' 份':'';
            history.append(node('p',label+' · '+names.join('、')+tail,'muted small'));
          }
        }
        card.append(history);
      }
      return card;
    }
    async function loadLinks() {
      try {
        const result = await api(route);
        if (alive()) links.replaceChildren(...result.links.map(showLink));
      } catch (err) { if (alive()) error.textContent=err.message;}
    }
    form.onsubmit = async event => {
      event.preventDefault();
      error.textContent = '';
      add.disabled = true;
      try {
        await api(route,{method:'POST',body:{url:field.value}});
        if (!alive()) return;
        field.value = '';
        await loadLinks();
        if (!library.hidden) refresh();
      } catch (err) { if (alive()) error.textContent=err.message; }
      finally {add.disabled=false;}
    };
    void loadLinks();
    void updateAuthorization();
    return section;
  }

  const recognitionExts=new Set(['.jpg','.jpeg','.png','.webp','.gif','.pdf','.docx','.pptx','.txt','.csv']);
  const recognitionDialog=$('recognition-dialog');
  let recognitionTimer, recognitionRevision=0;
  function inferredActions(text,fallback,date) {
    const result=[];
    const keys=new Set();
    const action=/^(?:请|需(?:要)?|待|应|安排|联系|确认|提交|整理|准备|完成|检查|检查并|复核|跟进|落实|核对|更新|收集|发送|编写|验收|补充|协调|制定|发布|召开|排查|处理|修复|记录|检查)/u;
    const bullet=/^(?:[-–—•●▪□☐]|[0-9]{1,2}[、.)）．]|[一二三四五六七八九十]{1,3}[、.]|[（(][0-9一二三四五六七八九十]{1,3}[）)])/u;
    for (const line of text.split(/[\n；;]/u)) {
      const raw=line.trim();
      if (!raw || !bullet.test(raw)&&!action.test(raw)) continue;
      const evidence=raw.replace(bullet,'').trim();
      if (evidence.length<3||keys.has(evidence)) continue;
      keys.add(evidence);
      let due=date;
      const match=evidence.match(/(?:(\d{4})年)?(\d{1,2})月(\d{1,2})日/u);
      const iso=evidence.match(/\b\d{4}-\d{2}-\d{2}\b/u)?.[0];
      if (match||iso) {
        const candidate=iso||(match[1]||date.slice(0,4))+'-'+match[2].padStart(2,'0')+'-'+match[3].padStart(2,'0');
        const stamp=new Date(candidate+'T12:00:00Z');
        if (Number.isFinite(stamp.getTime())&&stamp.toISOString().slice(0,10)===candidate) due=candidate;
      }
      result.push({identity:evidence,title:evidence.slice(0,200),notes:evidence.slice(0,3000),date:due});
      if (result.length===20) break;
    }
    return result.length?result:[{identity:'whole-manuscript',title:fallback.slice(0,200),notes:text.slice(0,3000),date}];
  }

  function sketchRecognitionTasks(drafts,route,valid) {
    const region=$('recognition-items');
    const form=$('recognition-batch');
    const message=$('recognition-result');
    const rendered=drafts.map(draft=>{
      const box=node('div','','manuscript-item');
      const checkLabel=node('label','','check-label');
      const check=node('input');
      check.type='checkbox';
      check.checked=true;
      checkLabel.append(check,document.createTextNode('纳入待办'));
      const fields=node('div','','form-row');
      const field=(caption,element)=>{
        const label=node('label',caption);
        label.append(element);
        return label;
      };
      const title=node('input');
      title.maxLength=200;
      title.value=draft.title;
      const date=node('input');
      date.type='date';
      date.value=draft.date;
      const notes=node('textarea');
      notes.rows=2;
      notes.maxLength=3000;
      notes.value=draft.notes;
      fields.append(field('事项名称',title),field('计划日期',date));
      box.append(checkLabel,fields,field('备注',notes));
      return {box,check,title,date,notes,identity:draft.identity};
    });
    region.replaceChildren(...rendered.map(item=>item.box));
    form.hidden=false;
    $('recognition-batch-title').focus();
    message.textContent='已拆出 '+drafts.length+' 条候选待办，请检查主题和日期。';
    form.onsubmit=async event=>{
      event.preventDefault();
      const items=rendered.filter(item=>item.check.checked);
      if (!items.length||items.some(item=>!item.title.value.trim()||!item.date.value)) {
        message.textContent='请选择要保存的待办，并补齐名称和日期。';
        return;
      }
      const button=$('recognition-save-batch');
      button.disabled=true;
      try {
        const body=await Promise.all(items.map(async item=>{
          const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(item.identity));
          const key=Array.from(new Uint8Array(digest),byte=>byte.toString(16).padStart(2,'0')).join('');
          return {key,title:item.title.value,notes:item.notes.value,date:item.date.value};
        }));
        const {saved}=await api(route+'/tasks',{method:'POST',body:{items:body}});
        if (!valid()) return;
        const count=saved.filter(item=>!item.duplicate).length;
        form.hidden=true;
        notify(count?'已新增 '+count+' 条待办':'这些待办已保存');
        message.textContent=count?'已新增 '+count+' 条待办，可到工作清单查看。':'这些待办已保存。';
      } catch(error) {
        if (valid()) message.textContent=error.message;
      } finally { button.disabled=false; }
    };
  }

  function clearRecognition() {
    clearTimeout(recognitionTimer);
    recognitionRevision++;
    $('recognition-fields').hidden=true;
    $('recognition-title').value='';
    $('recognition-text').value='';
    $('recognition-limit').textContent='';
    $('recognition-document').removeAttribute('href');
    $('recognition-document').hidden=true;
    $('recognition-image').removeAttribute('src');
    $('recognition-original-download').removeAttribute('href');
    $('recognition-original-size').onclick=null;
    $('recognition-word').onclick=null;
    $('recognition-split').onclick=null;
    $('recognition-result').textContent='';
    $('recognition-batch').hidden=true;
    $('recognition-batch').onsubmit=null;
    $('recognition-items').replaceChildren();
    $('recognition-task').onclick=null;
  }
  recognitionDialog.addEventListener('close',()=>{
    if (!recognitionDialog.open) clearRecognition();
  });

  function openRecognition(id) {
    clearRecognition();
    const request=recognitionRevision;
    const owner=account();
    const status=$('recognition-status');
    const route='materials/files/'+encodeURIComponent(id)+'/recognition';
    status.textContent='正在读取文字稿…';
    openDialog('#recognition-dialog');
    const current=()=>request===recognitionRevision&&recognitionDialog.open&&owner===account();
    async function getRecognition() {
      try {
        const result=await api(route);
        if (!current()) return;
        if (result.state==='processing') {
          status.textContent='服务器正在识别。可稍后回到这个附件查看。';
          recognitionTimer=setTimeout(getRecognition,2500);
          return;
        }
        if (result.state==='waiting') {
          status.textContent='原件暂时未能读取，服务器会自动重试。';
          return;
        }
        if (result.state!=='ready') {
          status.textContent='这份附件暂未识别到文字。手写稿可试着拍正、对焦，再上传清晰照片。';
          return;
        }
        status.textContent=result.name;
        $('recognition-title').value=result.title;
        $('recognition-text').value=result.text;
        $('recognition-limit').textContent='可编辑后生成事项草稿。扫描 PDF 每份最多识别前 60 页中的 6 个无文字页。';
        const image=$('recognition-image');
        const showImage=['.jpg','.jpeg','.png','.webp','.gif'].includes(result.ext);
        image.hidden=!showImage&&result.ext!=='.pdf';
        if (!image.hidden) image.src=fileURL(id,'?thumbnail=1');
        $('recognition-original').open=!image.hidden;
        $('recognition-original-download').href=fileURL(id);
        const sizeButton=$('recognition-original-size');
        sizeButton.hidden=!showImage;
        sizeButton.textContent='查看原图';
        sizeButton.onclick=()=>{
          const full=sizeButton.textContent==='查看原图';
          image.src=fileURL(id,full?'?preview=1':'?thumbnail=1');
          sizeButton.textContent=full?'返回缩略图':'查看原图';
        };
        const feedback=$('recognition-result');
        $('recognition-split').onclick=()=>{
          const text=$('recognition-text').value.trim(), title=$('recognition-title').value.trim();
          if (!text||!title) { feedback.textContent='请先填写主题和正文'; return; }
          sketchRecognitionTasks(inferredActions(text,title,result.occurred),route,current);
        };
        $('recognition-word').onclick=async event=>{
          const button=event.currentTarget;
          const title=$('recognition-title').value.trim(),text=$('recognition-text').value;
          button.disabled=true;
          feedback.textContent='正在准备校对稿…';
          try {
            const {id:word}=await api(route+'/document',{method:'POST',body:{title,text}});
            if (!current()) return;
            const download=$('recognition-document');
            download.href='api/'+route+'/document?'+new URLSearchParams({draft:word});
            download.download='校对稿_'+title+'.docx';
            download.hidden=false;
            feedback.textContent='校对稿已生成。';
            download.click();
          } catch (error) {
            if (current()) feedback.textContent=error.message;
          } finally { button.disabled=false; }
        };
        $('recognition-fields').hidden=false;
        $('recognition-task').onclick=()=>{
          const title=$('recognition-title').value.trim();
          const notes=$('recognition-text').value;
          if (!title) { $('recognition-title').focus(); return; }
          recognitionDialog.close();
          showTaskDraft({route,title,notes,date:result.occurred});
        };
      } catch(error) {
        if (current()) status.textContent=error.message;
      }
    }
    void getRecognition();
  }

  function showDetails(item, task = null) {
    currentDetail = item;
    const owner = account();
    const body = $('material-detail-body');
    const metadata = node('dl', '', 'field-summary');
    metadata.append(node('dt','工作发生日期'),node('dd',item.occurred),
      node('dt','整理状态'),node('dd',organizationLabel(item.project)),
      node('dt','原件备份'),node('dd',originalBackup(item).detail));
    if (item.task_id) {
      const link = node('button', '查看关联事项', 'quiet text-action');
      link.type = 'button';
      const target = node('dd');
      target.append(link);
      metadata.append(node('dt', '关联事项'), target);
      const resolveTask = task ? Promise.resolve(task) : api('v1/tasks/' + item.task_id).then(result => result.task);
      resolveTask.then(t => {
        if (currentDetail !== item || account() !== owner) return;
        link.textContent = t.title;
        link.onclick = () => { detailsDialog.close(); showTask(t); };
      }).catch(() => { link.replaceWith(node('span', '暂时无法读取关联事项', 'muted')); });
    }
    const attachments = node('ul', '', 'material-file-list');
    groupedRows(attachments,item.files,file=>{
      const row = attachmentRow(file);
      const actions = node('span', '', 'file-actions');
      if (file.preview||file.audio||file.video||['.pdf','.docx','.pptx'].includes(file.ext)) {
        const preview = node('button',file.audio||file.video?'播放':file.ext==='.pdf'?'看封面':['.docx','.pptx'].includes(file.ext)?'看文字':'预览','quiet');
        preview.type = 'button';
        preview.onclick = () => showPreview(file);
        actions.append(preview);
      }
      if(file.ext==='.pdf'&&!/PalmWork\//.test(navigator.userAgent)){
        const pdf=node('a','预览 PDF','quiet outline');
        pdf.href=fileURL(file.id,'?preview=1');
        pdf.target='_blank';
        pdf.rel='noopener';
        actions.append(pdf);
      }
      if (file.audio) {
        const transcript=node('button','转写录音','quiet');
        transcript.type='button';
        transcript.onclick=()=>showTranscript(file);
        actions.append(transcript);
      }
      if (recognitionExts.has(file.ext)) {
        const recognize=node('button','查看文字稿','quiet outline');
        recognize.type='button';
        recognize.onclick=()=>{detailsDialog.close();openRecognition(file.id);};
        actions.append(recognize);
      }
      actions.append(downloadLink(file, file.preview ? '下载' : '下载原件'));
      row.append(actions);
      return row;
    });
    body.replaceChildren(node('h3', item.title, 'detail-title'), metadata,
      node('p', item.outcome || '暂无成果说明', 'detail-notes'));
    if (item.textMatches?.length) {
      const matches=node('section','','dialog-section');
      matches.append(node('h3','附件正文命中'));
      for (const hit of item.textMatches) {
        const file=item.files.find(file=>file.id===hit.id);
        if (!file) continue;
        const row=node('article','','material-text-result');
        row.append(node('strong',matchLocation(hit)));
        if (hit.origin==='ocr') row.append(node('small',' · 识图文字','muted'));
        row.append(node('p',hit.excerpt));
        if (hit.ext==='.pdf'&&!/PalmWork\//.test(navigator.userAgent)) {
          const link=node('a','打开命中页','quiet outline');
          link.href=fileURL(hit.id,'?preview=1')+'#page='+hit.section;
          link.target='_blank';
          link.rel='noopener';
          row.append(link);
        } else if (hit.origin==='speech') {
          const seek=node('button','跳到录音','quiet outline');
          seek.type='button';
          seek.onclick=()=>showTranscript(file,hit.start);
          row.append(seek);
        } else if (file.preview) {
          const preview=node('button','查看图片','quiet outline');
          preview.type='button';
          preview.onclick=()=>showPreview(file);
          row.append(preview);
        } else row.append(downloadLink(file));
        matches.append(row);
      }
      body.append(matches);
    }
    const packageButton = $('material-package-download');
    const packageStatus = $('material-package-status');
    const showPackageStatus = message => {
      packageStatus.textContent = message;
      packageStatus.hidden = !message;
    };
    packageButton.disabled = Boolean(item.backup?.pending);
    showPackageStatus(packageButton.disabled ? '等附件备份完成后即可打包。' : '');
    packageButton.onclick = async () => {
      packageButton.disabled = true;
      showPackageStatus('正在提交打包任务…');
      const active = () => currentDetail===item && account()===owner && detailsDialog.open;
      try {
        await api('materials/export-jobs',{method:'POST',body:{recordId:item.id}});
        if (!active()) return;
        detailsDialog.close();
        openAnnual(null);
        $('annual-status').textContent = '已提交打包任务，生成后可保存 ZIP。';
      } catch (error) {
        if (active()) showPackageStatus(error.message);
      } finally {
        if (active()) packageButton.disabled = false;
      }
    };
    body.append(node('h3','附件'));
    const pictures=item.files.filter(file=>file.preview).slice(0,12);
    if(pictures.length>1)body.append(photoGallery(pictures));
    body.append(item.files.length ? attachments : node('p', '暂无上传附件', 'muted'),renderDriveLinks(item,owner));
    $('material-edit').onclick = () => { detailsDialog.close(); openEditor(item, task); };
    openDialog('#material-detail-dialog');
  }

  function resetAnnual() {
    clearTimeout(annualPoll);
    annualRevision++;
    $('annual-jobs').replaceChildren();
    $('annual-error').textContent = '';
    $('annual-status').textContent = '';
    $('annual-generate').disabled = false;
  }

  function openAnnual(query) {
    resetAnnual();
    $('annual-title').textContent = query ? '导出年度资料包' : '导出任务';
    const scope = $('annual-scope');
    const button = $('annual-generate');
    const format = $('annual-package-format');
    format.hidden = !query;
    $('annual-scope-help').hidden = !query;
    $('annual-light').checked = true;
    button.hidden = !query;
    $('annual-scope').hidden = !query;
    if (query) {
      const values = [
        ['年份', query.get('year') + ' 年'],
        ['月份', query.get('month') ? Number(query.get('month'))+' 月' : '全年'],
        ['项目', query.get('project') || '全部项目'],
        ['关键词', query.get('q') || '不限'],
        ['附件类型', $('material-type').selectedOptions[0].textContent],
        ['资料范围', query.get('pending') === '1' ? '只看待整理' : '全部符合条件的资料']
      ];
      scope.replaceChildren(...values.flatMap(([label,value])=>[node('dt',label),node('dd',value)]));
      button.onclick = async () => {
        const request = annualRevision;
        button.disabled = true;
        $('annual-error').textContent = '';
        try {
          await api('materials/export-jobs',{method:'POST',body:{...Object.fromEntries(query),format:$('annual-full').checked?'full':'light'}});
          if (request !== annualRevision || !annualDialog.open) return;
          $('annual-status').textContent = '已提交，可关闭窗口，稍后在「导出任务」查看。';
          await refreshAnnual(request);
        } catch (error) {
          if (request === annualRevision) $('annual-error').textContent = error.message;
        } finally {
          if (request === annualRevision) button.disabled = false;
        }
      };
    }
    openDialog('#annual-dialog');
    void refreshAnnual(annualRevision);
  }

  async function refreshAnnual(request) {
    clearTimeout(annualPoll);
    try {
      const {jobs} = await api('materials/export-jobs?includeRecords=1');
      if (request !== annualRevision || !annualDialog.open) return;
      const state = {queued:'排队中',running:'生成中',ready:'已完成',failed:'生成失败'};
      const rows = jobs.map(job => {
        const row = node('li','','attachment-row');
        const text = node('span','','attachment-info');
        const label = new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'}).format(job.createdAt);
        const name = job.format==='record' ? job.title+' · 资料包'
          : job.year+(job.format==='light'?' 年轻量包':' 年原件包');
        text.append(node('strong',name+' · '+label),
          node('small',job.error || state[job.state] + (job.state==='running' && job.total ? ' · '+job.processed+'/'+job.total+' 份附件' : '')));
        row.append(text);
        if (job.state==='ready') {
          const link = node('a',job.format==='record'?'保存资料 ZIP':'保存年度 ZIP','quiet outline');
          link.href = 'api/materials/export-jobs/'+encodeURIComponent(job.id)+'/download?'+new URLSearchParams({account:account()});
          link.download = job.format==='record' ? job.title+'.zip'
            : job.year+(job.format==='light'?'年度工作资料轻量包.zip':'年度工作资料包.zip');
          row.append(link);
        }
        return row;
      });
      $('annual-jobs').replaceChildren(...(rows.length ? rows : [node('li','暂无导出任务','muted')]));
      if (jobs.some(job=>['queued','running'].includes(job.state))) annualPoll = setTimeout(()=>refreshAnnual(request),1200);
    } catch (error) {
      if (request !== annualRevision || !annualDialog.open) return;
      $('annual-error').textContent = error.message;
      annualPoll = setTimeout(()=>refreshAnnual(request),5000);
    }
  }
  $('material-export').onclick = () => { if (loadedQuery) openAnnual(new URLSearchParams(loadedQuery)); };
  $('material-export-jobs').onclick = () => openAnnual(null);
  annualDialog.addEventListener('close', resetAnnual);
  detailsDialog.addEventListener('close', () => { currentDetail = null; });
  previewDialog.addEventListener('close', () => $('material-preview-body').replaceChildren());

  const reviewDialog = $('material-review-dialog');
  const reviewText = $('material-review-text');
  const reviewCopy = $('material-review-copy');
  const reviewStatus = $('material-review-status');
  const reviewEvidence = $('material-review-evidence');
  const reviewSources = $('material-review-sources');
  let reviewRevision=0;
  function reviewScope(query) {
    const period=query.get('year')+' 年'+(query.get('month')?' '+Number(query.get('month'))+' 月':'');
    const project=query.get('pending')==='1'?'待整理':query.get('project')||'全部项目';
    const type={photos:'照片',video:'视频',audio:'音频',documents:'文档'}[query.get('type')];
    return [period,project,type,query.get('q')&&'搜索「'+query.get('q')+'」'].filter(Boolean).join(' · ');
  }

  $('material-review-open').onclick=async ()=>{
    if (!loadedQuery) return;
    const owner=account();
    const request=++reviewRevision;
    const query=new URLSearchParams(loadedQuery);
    const scope=reviewScope(query);
    $('material-review-scope').textContent=scope;
    reviewText.value='';
    reviewCopy.disabled=true;
    reviewEvidence.hidden=true;
    reviewEvidence.open=false;
    reviewSources.replaceChildren();
    reviewStatus.textContent='正在整理资料…';
    openDialog('#material-review-dialog');
    try {
      const {rows}=await api('materials/review?'+query);
      if (request!==reviewRevision||owner!==account()||!reviewDialog.open) return;
      const lines = [scope+' 工作回顾','共 '+rows.length+' 条资料'];
      let project;
      for (const [index,row] of rows.entries()) {
        if (row.project!==project) {
          project=row.project;
          lines.push('',project||'待整理');
        }
        lines.push(row.occurred+'  '+row.title+' ['+(index+1)+']');
        if (row.outcome) lines.push(row.outcome);
      }
      const citations=rows.map((row,index)=>{
        const source=new URL(location.href);
        source.search='';
        source.hash='';
        source.searchParams.set('material',row.id);
        return '['+(index+1)+'] '+row.title+' '+source.href;
      });
      if (rows.length) {
        lines.push('', '资料出处');
        for (const [index,row] of rows.entries()) {
          lines.push(citations[index]);
          for (const evidence of row.evidence) lines.push('  '+matchLocation(evidence));
        }
      }
      reviewText.value=lines.join('\n');
      $('material-review-evidence-label').textContent='查看 '+rows.length+' 条资料出处';
      reviewEvidence.hidden=!rows.length;
      reviewEvidence.ontoggle=()=>{
        if (!reviewEvidence.open||reviewSources.childElementCount) return;
        const sourceButton=(label,row,hit)=>{
          const button=node('button',label,'quiet outline');
          button.type='button';
          button.onclick=async()=>{
            try {
              const {record}=await api('materials/record/'+encodeURIComponent(row.id));
              if (request!==reviewRevision||owner!==account()||!reviewDialog.open) return;
              const file=record.files.find(file=>file.id===hit?.id);
              if (file?.audio) showTranscript(file,hit.start);
              else if (file) showDetails({...record,textMatches:[hit]});
              else showDetails(record);
            } catch(error) {
              if (request===reviewRevision&&owner===account()&&reviewDialog.open) reviewStatus.textContent=error.message;
            }
          };
          return button;
        };
        for (const row of rows) {
          const item=node('li','','material-review-source');
          item.append(sourceButton(row.title,row));
          for (const hit of row.evidence) {
            const clip=node('div','','material-review-clip');
            clip.append(sourceButton(matchLocation(hit),row,hit),node('p',hit.excerpt));
            item.append(clip);
          }
          reviewSources.append(item);
        }
      };
      reviewStatus.textContent=rows.length?'':'当前筛选没有资料。';
      reviewCopy.disabled=!rows.length;
    } catch (error) {
      if (request===reviewRevision&&owner===account()&&reviewDialog.open) reviewStatus.textContent=error.message;
    }
  };

  reviewCopy.onclick=async ()=>{
    const request=reviewRevision;
    const owner=account();
    try {
      await navigator.clipboard.writeText(reviewText.value);
      if (request===reviewRevision&&owner===account()&&reviewDialog.open) reviewStatus.textContent='已复制提纲';
    } catch {
      if (request!==reviewRevision||owner!==account()||!reviewDialog.open) return;
      reviewText.select();
      reviewStatus.textContent='提纲已选中，可以手动复制。';
    }
  };
  function clearReview() {
    reviewRevision++;
    reviewStatus.textContent='';
    reviewText.value='';
    reviewCopy.disabled=true;
    reviewEvidence.ontoggle=null;
    reviewEvidence.open=false;
    reviewSources.replaceChildren();
  }
  reviewDialog.addEventListener('close',clearReview);

  function viewOverview(active,reload=true){
    viewingOverview=active;
    overview.hidden=!active;
    $('material-results').hidden=active;
    $('material-overview-tab').setAttribute('aria-pressed',String(active));
    $('material-list-tab').setAttribute('aria-pressed',String(!active));
    page=1;
    if(reload&&!library.hidden)refresh();
  }

  function renderOverview(data) {
    const stats=node('dl','','overview-stats');
    for (const [label,value,filter] of [['资料',data.totals.records,''],['项目',data.totals.projects,null],
      ['照片',data.files.photos,'photos'],['视频',data.files.video??0,'video'],['音频',data.files.audio,'audio'],['文档',data.files.documents,'documents']]) {
      const cell = node('div');
      const count = node('dd');
      if (filter !== null) {
        const entry = node('button',String(value),'overview-stat-action');
        entry.type = 'button';
        entry.disabled = !value;
        entry.setAttribute('aria-label',label+'，'+value+'，查看明细');
        entry.onclick = () => {
          $('material-type').value = filter;
          viewOverview(false);
        };
        count.append(entry);
      } else {
        const entry=node('button',String(value),'overview-stat-action');
        entry.type='button';
        entry.disabled=!value;
        entry.setAttribute('aria-label','项目，'+value+'，查看项目分布');
        entry.onclick=()=>$('material-project-overview').focus();
        count.append(entry);
      }
      cell.append(node('dt',label),count);
      stats.append(cell);
    }
    const pendingCount = data.totals.pending ?? 0;
    const pendingBar = node('button', '', 'overview-pending-bar' + (pendingCount ? '' : ' is-clear'));
    pendingBar.type = 'button';
    pendingBar.disabled = !pendingCount;
    pendingBar.setAttribute('aria-label', '待整理，' + pendingCount + '，查看明细');
    pendingBar.append(
      node('span', pendingCount ? '待整理资料（尚未归入项目）' : '所有资料均已归入项目'),
      node('strong', pendingCount ? pendingCount + ' 条 · 去整理 ›' : '0 条')
    );
    pendingBar.onclick = () => {
      $('material-type').value = '';
      projectFilter.value = '';
      $('material-pending').checked = true;
      viewOverview(false);
    };
    const summary=node('div',data.files.feishu+' 份飞书托管附件 · '+(data.files.total-data.files.feishu)+' 份本地附件'+(data.linkedFiles?' · 飞书关联清单 '+data.linkedFiles+' 份':''),'overview-origin');
    const panels=node('div','','overview-panels');
    const months=node('section','','overview-panel');
    const monthList=node('div','','month-overview');
    const counts=new Map(data.months.map(item=>[item.month,item.count]));
    const peak=Math.max(1,...counts.values());
    for(let index=1;index<=12;index++){
      const key=String(index).padStart(2,'0');
      const count=counts.get(key)||0;
      const button=node('button','','overview-month');
      button.type='button';
      button.setAttribute('aria-label',index+' 月，'+count+' 条资料');
      button.append(node('strong',String(count)));
      const bar=node('meter');
      bar.min=0;bar.max=peak;bar.value=count;
      bar.setAttribute('aria-hidden','true');
      button.append(bar,node('span',index+' 月'));
      button.onclick=()=>{monthFilter.value=key;viewOverview(false);};
      monthList.append(button);
    }
    months.append(node('h2','月度资料'),monthList);
    const projects=node('section','','overview-panel');
    const projectsTitle=node('h2','项目分布');
    projectsTitle.id='material-project-overview';
    projectsTitle.tabIndex=-1;
    projects.append(projectsTitle);
    for(const item of data.projects){
      const button=node('button','','overview-project');
      button.type='button';
      button.append(node('span',item.project||'待整理'),node('strong',String(item.count)));
      button.onclick=()=>{
        projectFilter.value=item.project;
        $('material-pending').checked=!item.project;
        viewOverview(false);
      };
      projects.append(button);
    }
    if(!data.projects.length)projects.append(node('p','暂无资料','muted'));
    panels.append(months,projects);
    overview.replaceChildren(stats,pendingBar,summary,panels);
    if(data.photos.length) {
      const gallery=node('section','','overview-panel');
      gallery.append(node('h2','最近照片'),photoGallery(data.photos));
      overview.append(gallery);
    }
  }

  $('material-overview-tab').onclick=()=>viewOverview(true);
  $('material-list-tab').onclick=()=>viewOverview(false);

  async function refresh() {
    const request = ++revision;
    const query = filters();
    $('materials-error').textContent = '';
    $('material-export').hidden = true;
    $('material-columns').hidden = true;
    $('material-review-open').hidden = true;
    $('material-review-title').textContent=currentView==='review'?reviewScope(query):'资料明细';
    const filterCount=['month','project','type'].filter(key=>query.get(key)).length + Number(query.get('year')!==nowDate().slice(0,4));
    $('material-filter-toggle').textContent=filterCount?'筛选 · '+filterCount:'筛选';
    loadedQuery = null;
    $('material-count').textContent = '正在读取资料…';
    $('material-list').replaceChildren();
    if(viewingOverview)overview.replaceChildren(node('p','正在统计年度资料…','muted'));
    $('material-pages').hidden = true;
    try {
      const response = await api('materials?' + new URLSearchParams([...query, ['page', page]]));
      if (revision !== request || library.hidden) return;
      if (!response.records.length && page > 1) { page--; return refresh(); }
      preferredYears(response.years, query.get('year'));
      projectFilter.replaceChildren(option('所有项目', ''), ...response.projects.map(project => option(project, project)));
      projectFilter.value = response.projects.includes(query.get('project')) ? query.get('project') : '';
      $('material-projects').replaceChildren(...response.projects.map(project => option(project, project)));
      $('material-count').textContent = '共 ' + response.total + ' 条资料';
      if(viewingOverview){
        try{
          const data=await api('materials/overview?'+query);
          if(revision!==request||library.hidden)return;
          renderOverview(data);
        }catch(err){
          if(revision!==request||library.hidden)return;
          if(err.status===404){viewOverview(false);return;}
          overview.replaceChildren(node('p',err.message,'error'));
        }
      }
      if (!response.total) {
        $('material-list').append(node('div', '这里还没有资料。可新增一条，或切换筛选条件。', 'material-empty'));
        return;
      }
      $('material-list').append(...response.records.map(renderRecord));
      loadedQuery = query;
      $('material-columns').hidden = false;
      $('material-review-open').hidden = currentView!=='review';
      $('material-export').hidden = false;
      const last = Math.ceil(response.total / 50);
      $('material-pages').hidden = viewingOverview || last < 2;
      $('material-page').textContent = page + ' / ' + last;
      $('material-prev').disabled = page === 1;
      $('material-next').disabled = page === last;
    } catch (err) {
      if (revision !== request) return;
      $('material-count').textContent = '';
      $('materials-error').textContent = err.message;
    }
  }
  function selectCover() {
    const prior = representative.value || record?.representative;
    const choices = [option('自动选择', '')];
    for (const file of record?.files ?? []) if (file.preview) choices.push(option(file.name, file.id));
    selectionFiles().forEach((file, index) => {
      if (isImage(file)) choices.push(option(file.folder ? file.folder+'/'+file.name : file.name, 'new:' + index));
    });
    representative.replaceChildren(...choices);
    representative.value = choices.some(choice => choice.value === prior) ? prior : '';
    $('material-cover-field').hidden = choices.length === 1;
  }
  function showFiles() {
    const list = $('material-existing');
    groupedRows(list,record?.files??[],file=>{
      const item = attachmentRow(file);
      const download = downloadLink(file, '下载');
      const remove = node('button', '移除', 'quiet danger');
      remove.type = 'button';
      remove.onclick = async () => {
        const note = file.storage === 'feishu' ? '飞书原件会保留。' : '';
        if (!confirm('移除附件「' + file.name + '」？' + note)) return;
        const previous = record;
        remove.disabled = true;
        try {
          const data = await api('materials/' + previous.id + '/files/' + file.id + '/remove', {method: 'POST', body: {version: previous.version}});
          if (record !== previous || !dialog.open) return;
          record = data.record;
          showFiles();
          if (!library.hidden) refresh();
        } catch (err) { error.textContent = err.message; }
        finally { remove.disabled = false; }
      };
      const actions = node('span', '', 'file-actions');
      actions.append(download);
      if (!record?.backup?.pending) actions.append(remove);
      item.append(actions);
      return item;
    });
    selectCover();
  }
  let uploadAttempt;
  const defaultLimits={maxFileBytes:25*1024**2,maxBatchFiles:10,maxBatchBytes:75*1024**2,maxRecordFiles:30};
  let limits=defaultLimits;
  function uploadLimitHint() {
    const single = limits.maxFileBytes === 25 * 1024 ** 2 ? '25 MiB' : limits.maxFileBytes / 1_000_000 + ' MB';
    return (limits.canResume?(nativeUploadPort?'Android 支持后台传输，传完后服务器继续保存到飞书。':'文件传到工作簿后，会在后台保存到飞书。'):'可一次选择多份附件，系统自动分批上传。')+'单份最多 ' + single + '，每条资料最多 ' + limits.maxRecordFiles + ' 份。';
  }

  function splitFiles(files) {
    const batches = [];
    let start = 0;
    let bytes = 0;
    for (const [index, file] of files.entries()) {
      if (index - start === limits.maxBatchFiles || bytes + file.size > limits.maxBatchBytes) {
        batches.push({start, end: index});
        start = index;
        bytes = 0;
      }
      bytes += file.size;
    }
    batches.push({start, end: files.length});
    return batches.map(batch => ({...batch, key: globalThis.crypto?.randomUUID?.()}));
  }

  function selectionFeedback() {
    const picked = selectionFiles();
    const summary = $('material-picked-summary');
    const count = picked.length;
    clearFiles.hidden = resumeMode || !count;
    summary.hidden = count===0;
    if (!count) {
      summary.textContent = '';
      return 0;
    }
    const photoCount = picked.filter(file=>fileCategory(file)==='photos').length;
    const selection = photoCount===count?'已选 '+count+' 张照片':'已选 '+count+' 份附件';
    const next = resumeMode ? '点「继续上传」接着传。'
      : $('material-title').value.trim() ? '点「开始上传」提交。' : '填写事项标题后，点「开始上传」。';
    const breakdown = folderPreview ? categories.map(([key,label])=>{
      const count=picked.filter(file=>fileCategory(file)===key).length;
      return count ? label+' '+count : '';
    }).filter(Boolean).join('、') : '';
    const folders = folderPreview?.groups.length;
    const prefix = folders ? '已选 '+folders+' 个文件夹 · '+breakdown+' · ' : '';
    summary.textContent = prefix+selection+' · '+next;
    return count;
  }

  function showSelection(state = '待上传') {
    const selected = $('material-selected');
    const attempt = uploadAttempt;
    const saved = attempt?.saved ?? 0;
    const active = attempt?.batches[attempt.next];
    groupedRows(selected,selectionFiles(),(file,index)=>{
      const status = index < saved ? '已保存' : index < (active?.end ?? 0) ? state : '待上传';
      const shape = status === '待重试' ? ' storage-retry' : ['已保存', '上传中'].includes(status) ? ' storage-cloud' : '';
      const row = node('li', '', 'attachment-row');
      const information = node('span', '', 'attachment-info');
      information.append(node('strong', file.name), node('small', fileSizeLabel(file)));
      if (file.folder) information.append(node('small',file.folder));
      row.append(fileIcon(file), information, node('span', status, 'storage-tag' + shape));
      return row;
    });
  }

  let resumeMode = false;
  const draftKey = owner => 'palm-work-transfer-v1:' + owner;
  const transferStatus = $('material-transfer-status');
  const discard = $('material-discard-transfer');
  const saveButton = $('material-save');

  function readDraft(owner = account()) {
    try { return owner ? JSON.parse(localStorage.getItem(draftKey(owner))) : null; }
    catch { return null; }
  }

  function writeDraft(owner, draft) {
    if (draft) localStorage.setItem(draftKey(owner), JSON.stringify(draft));
    else localStorage.removeItem(draftKey(owner));
    renderResumeButton();
  }

  function renderResumeButton() {
    const draft = readDraft();
    const resume = $('material-resume');
    resume.hidden = !draft;
    if (draft) resume.textContent = '继续上次上传 · ' + stagedCount(draft) + '/' + draft.files.length;
  }

  const stagedCount = draft => draft.files.filter((file,index)=>index<draft.next||file.staged).length;

  async function uploadProbe(route,options) {
    const controller=new AbortController();
    const timer=setTimeout(()=>controller.abort(),6500);
    try {return await api(route,{...options,signal:controller.signal});}
    catch (error) {
      if (controller.signal.aborted) throw Error('暂时连不上工作簿服务器，已传的分片可以保留。');
      throw error;
    } finally {clearTimeout(timer);}
  }

  async function stagedOnServer(draft) {
    const {files}=await uploadProbe('materials/transfers/status',{
      method:'POST',body:{ids:draft.files.slice(draft.next).map(file=>file.id)}
    });
    const states=new Map(files.map(file=>[file.id,file]));
    for (const file of draft.files.slice(draft.next)) {
      const confirmed=states.get(file.id);
      file.staged=Boolean(confirmed?.received);
      file.reused=Boolean(confirmed?.reused);
      file.offset=confirmed?.offset??0;
    }
    return states;
  }

  function renderDraft(draft, destination = $('material-selected')) {
    groupedRows(destination,draft.files,(file,index)=>{
      const row = node('li','','attachment-row');
      const info = node('span','','attachment-info');
      info.append(node('strong',file.name),node('small',fileSizeLabel(file)));
      if (file.folder) info.append(node('small',file.folder));
      const status = index<draft.next?'已保存':file.reused?'复用飞书原件':file.staged?'已传至工作簿':file.offset?'已传 '+Math.floor(file.offset/file.size*100)+'%':'待上传';
      row.append(fileIcon(file),info,node('span',status,'storage-tag'));
      return row;
    });
  }

  const transferPanel = $('material-transfer-progress');
  const transferMeter = $('material-transfer-meter');
  function reportTransfer(message,percent) {
    const newlyVisible = transferPanel.hidden;
    transferPanel.hidden = false;
    if (newlyVisible) transferPanel.scrollIntoView({block:'nearest'});
    transferStatus.textContent = message;
    if (typeof percent === 'number') transferMeter.value = percent;
    else transferMeter.removeAttribute('value');
  }
  const transfers = $('material-uploads');
  const deviceUpload = $('material-device-upload');
  const minimize = $('material-transfer-minimize');
  let deviceTimer;
  let deviceRevision=0;
  const updateUploadCenter = () => {
    const draft=readDraft();
    transfers.hidden=currentView!=='materials'||(!draft&&deviceUpload.hidden&&background.hidden);
    $('material-upload-toggle').textContent=draft
      ? '上传中心 · '+stagedCount(draft)+'/'+draft.files.length
      : background.hidden?'上传中心':'上传中心 · 飞书备份';
  };

  minimize.onclick = () => {
    const inInbox=readDraft()?.metadata.inbox;
    dialog.close();
    showLibrary();
    if (inInbox) openInbox();
    else expand('material-upload-toggle','material-upload-content',true);
  };
  $('material-device-details').ontoggle = event => {
    if (event.currentTarget.open) void refreshDeviceUpload();
  };

  async function refreshDeviceUpload() {
    clearTimeout(deviceTimer);
    const request=++deviceRevision;
    const owner=account();
    const draft=readDraft(owner);
    deviceUpload.hidden=!draft||currentView!=='materials';
    updateUploadCenter();
    if (deviceUpload.hidden) return;
    const displayKey=draft.files[0]?.id;
    const isNew=deviceUpload.dataset.batch!==displayKey;
    deviceUpload.dataset.batch=displayKey;
    $('material-device-label').textContent=draft.metadata.title;
    $('material-device-organization').textContent=organizationLabel(draft.metadata.project);
    const sameBatch=()=>request===deviceRevision&&owner===account()&&!library.hidden&&readDraft(owner)?.queueId===draft.queueId;
    const status=$('material-device-status');
    const meter=$('material-device-meter');
    const rows=$('material-device-files');
    const render=(message)=>{
      const count=stagedCount(draft);
      const summary=count+'/'+draft.files.length+' 份已收齐。'+message;
      if (status.textContent!==summary) status.textContent=summary;
      meter.max=draft.files.reduce((total,file)=>total+file.size,0)||1;
      meter.value=draft.files.reduce((total,file,index)=>total+(index<draft.next||file.staged?file.size:Math.min(file.size,file.offset??0)),0);
      if ($('material-device-details').open) renderDraft(draft,rows);
    };
    if (isNew) render('正在核对进度。');
    try {
      const queued=draft.queueId&&!dialog.open&&await uploadProbe('materials/transfer-queue/'+draft.queueId)
        .then(result=>result.job).catch(error=>{if(error.status!==404) throw error; return null;});
      if (!sameBatch()) return;
      if (queued) {
        localStorage.setItem(backgroundKey(owner),queued.id);
        writeDraft(owner,null);
        deviceUpload.hidden=true;
        updateUploadCenter();
        void refreshBackground();
        return;
      }
      await stagedOnServer(draft);
      if (!sameBatch()) return;
      const native=draft.nativeActive ? await nativeRequest('status',{id:draft.queueId,owner}).catch(()=>null) : null;
      if (!sameBatch()) return;
      const current=native?.info?.id===draft.queueId?native.info:null;
      render(current?.state==='running'&&native.busy
        ? (current.message+'。')
        : current?.state==='queued' ? '服务器正在接手保存。'
        : current?.state==='failed' ? current.message : '可点「继续上次上传」。');
    } catch (error) {
      if (sameBatch()) render('暂时无法核对服务器进度，稍后自动刷新。');
    } finally {
      if (sameBatch()) deviceTimer=setTimeout(refreshDeviceUpload,4000);
    }
  }

  const background = $('material-background');
  const backgroundKey = owner => 'palm-work-background:'+owner;
  let backgroundTimer;
  function savedBackground(owner = account()) {
    try { return owner ? localStorage.getItem(backgroundKey(owner)) : null; }
    catch { return null; }
  }
  async function refreshBackground() {
    clearTimeout(backgroundTimer);
    const owner = account();
    const id = savedBackground(owner);
    if (!id || currentView!=='materials') {
      background.hidden = true;
      updateUploadCenter();
      return;
    }
    try {
      const {job} = await api('materials/transfer-queue/'+encodeURIComponent(id));
      if (owner!==account() || currentView!=='materials' || savedBackground(owner)!==id) return;
      background.hidden = false;
      updateUploadCenter();
      $('material-background-stage').textContent=job.state==='done'?'本批已存入飞书':
        job.state==='failed'?'飞书备份待重试':'保存到飞书';
      $('material-background-label').textContent=job.title??'';
      $('material-background-organization').textContent=organizationLabel(job.project);
      if (job.recordId&&job.recordId!==background.dataset.record) {
        background.dataset.record=job.recordId;
        if (!dialog.open) void refresh();
      }
      const text = $('material-background-status');
      const meter = $('material-background-progress');
      const retry = $('material-background-retry');
      const open = $('material-background-open');
      const close = $('material-background-close');
      const settled = ['done','failed'].includes(job.state);
      retry.hidden = job.state!=='failed';
      open.hidden = !job.recordId;
      open.textContent=job.state==='done'?'查看已保存资料':'查看资料';
      close.hidden = job.state!=='done';
      meter.max = job.total;
      meter.value = job.processed;
      const count = job.processed+'/'+job.total+' 份';
      text.textContent = job.state==='done'?'保存完成 · '+count+(job.skipped?' · 已跳过 '+job.skipped+' 份重复文件':'')+
          (job.reused?' · '+job.reused+' 份复用已有原件，免传':'')
        :job.state==='failed'?'后台保存暂停 · '+count+'。'+job.error:'后台保存到飞书 · '+count+(job.current?' · '+job.current:'')+'。现在可离开应用。';
      retry.onclick = async () => {
        retry.disabled = true;
        try { await api('materials/transfer-queue/'+encodeURIComponent(id),{method:'POST',body:{}}); }
        catch (err) { notify(err.message); }
        finally {retry.disabled=false;void refreshBackground();}
      };
      open.onclick = async () => {
        try {
          const {record}=await api('materials/record/'+encodeURIComponent(job.recordId));
          if (owner===account()&&savedBackground(owner)===id) showDetails(record);
        } catch(error) { if (owner===account()) notify(error.message); }
      };
      close.onclick = () => {localStorage.removeItem(backgroundKey(owner));background.hidden=true;updateUploadCenter();};
      if (!settled) backgroundTimer = setTimeout(refreshBackground,1600);
      else if (job.state==='done' && background.dataset.finished!==id) {
        background.dataset.finished = id;
        if (!dialog.open) refresh();
      }
    } catch (err) {
      if (owner!==account() || currentView!=='materials') return;
      if (err.status===404) {
        localStorage.removeItem(backgroundKey(owner));
        background.hidden = true;
        updateUploadCenter();
      } else backgroundTimer = setTimeout(refreshBackground,5000);
    }
  }

  function setResumeControls(busy) {
    for (const control of form.elements) {
      control.disabled = busy || (resumeMode && ![saveButton,picker,folderButton,discard].includes(control)
        && !folderList.contains(control) && !control.hasAttribute('data-close'));
    }
    discard.hidden = !resumeMode;
    refreshFolderButton();
  }

  function refreshFolderButton() {
    const draft = resumeMode ? readDraft() : null;
    folderButton.hidden = !supportsFolderUpload || !nativeUploadPort || Boolean(record?.backup?.pending)
      || (resumeMode ? !draft?.files.some(file=>file.folder) : !limits.canResume);
  }

  async function fingerprint(file) {
    const digest = await crypto.subtle.digest('SHA-256',await file.arrayBuffer());
    return [...new Uint8Array(digest)].map(byte=>byte.toString(16).padStart(2,'0')).join('');
  }

  $('material-resume').onclick = async () => {
    const owner = account();
    const draft = readDraft(owner);
    if (!draft) return;
    try {
      const request = editorRevision;
      const item = draft.recordId ? (await api('materials/record/'+encodeURIComponent(draft.recordId))).record : null;
      if (owner !== account() || request !== editorRevision || dialog.open) return;
      openEditor(item);
      resumeMode = true;
      if (draft.metadata.inbox) {
        $('material-organization').hidden=true;
        $('material-quick').hidden=true;
      }
      $('material-title').value = draft.metadata.title;
      $('material-date').value = draft.metadata.occurred;
      $('material-project').value = draft.metadata.project;
      $('material-outcome').value = draft.metadata.outcome;
      driveURL.value = draft.metadata.drive_url ?? '';
      driveEntry.open = Boolean(driveURL.value);
      clearFiles.hidden = true;
      if (draft.metadata.task_id && taskSelect.value !== draft.metadata.task_id) {
        taskSelect.append(option('已关联工作事项',draft.metadata.task_id));
        taskSelect.value = draft.metadata.task_id;
      }
      $('material-dialog-title').textContent = '继续上次上传';
      reportTransfer('正在核对服务器已收到的附件…');
      saveButton.textContent = '继续上传';
      renderDraft(draft);
      setResumeControls(false);
      const editor=editorRevision;
      try {
        await stagedOnServer(draft);
        if (owner!==account()||editor!==editorRevision||!dialog.open||saveButton.disabled) return;
        renderDraft(draft);
        const stage='服务器已收齐 '+stagedCount(draft)+'/'+draft.files.length+' 份。';
        const roots=draft.folders?.map(folder=>folder.name).join('、');
        reportTransfer(stage+' 点「继续上传」；如果需要重选，'+(roots?'请按原顺序选择：'+roots+'。':'工作簿会提示你。'));
      } catch (err) {
        if (owner===account()&&editor===editorRevision&&dialog.open&&!saveButton.disabled) reportTransfer(err.message);
      }
    } catch (error) {
      if (account()===owner) notify(error.message);
    }
  };

  discard.onclick = async () => {
    const owner = account();
    const draft = readDraft(owner);
    if (!draft || !confirm('结束这次上传？已经保存的附件会留在资料库。')) return;
    const request = editorRevision;
    setResumeControls(true);
    try {
      if (draft.nativeActive) {
        const native=await nativeRequest('status',{id:draft.queueId,owner});
        if (native?.info?.id===draft.queueId&&native.busy) throw Error('Android 仍在传输这批文件，请等传输停止后再结束。');
        if (native?.info?.id===draft.queueId&&native.info.state==='queued') throw Error('这批已进入飞书保存队列，请返回上传中心查看。');
      }
      const state=await stagedOnServer(draft);
      for (const file of state.values()) {
        if (file.expired) continue;
        await api('materials/transfers/'+file.id,{method:'DELETE',body:{}}).catch(error=>{
          if (![404,410].includes(error.status)) throw error;
        });
      }
      if (draft.queueId) await nativeRequest('forget',{id:draft.queueId,owner}).catch(()=>{});
      writeDraft(owner,null);
      if (editorRevision===request && dialog.open) dialog.close();
      if (!library.hidden) {refresh();void refreshDeviceUpload();}
    } catch (err) {
      if (editorRevision===request) error.textContent = err.message;
    } finally {
      if (editorRevision===request) setResumeControls(false);
    }
  };

  async function handToAndroid(draft,owner,files,editor) {
    const selection=matchesTransferFiles(files,draft.files);
    if (!nativeUploadPort && requiresAndroidUpload) {
      reportTransfer('正在连接 Android 后台上传服务…');
      for (let step=0;step<12&&!nativeUploadPort;step++) {
        await new Promise(resolve=>setTimeout(resolve,450));
        if (account()!==owner||editor!==editorRevision) return null;
      }
      if (!nativeUploadPort) throw Error('Android 后台服务未连接。保持工作簿在前台，再点「继续上传」。');
    }
    if (!nativeUploadPort) return null;
    const identity={id:draft.queueId,owner};
    let state=await nativeRequest('status',identity);
    const matches=()=>state?.info?.id===draft.queueId;
    if (matches()&&state.info.state==='queued') {
      return (await uploadProbe('materials/transfer-queue/'+draft.queueId)).job;
    }
    if (state?.busy&&!matches()) throw Error('已有附件在 Android 后台上传，请稍后再试。');
    if (!state?.busy) {
      if (!state?.canResume&&!selection) return null;
      draft.nativeActive=true;
      draft.nativeStaged=true;
      writeDraft(owner,draft);
      const folderPickIds=selection?folderPreview?.groups.map(group=>group.id):undefined;
      const looseFileCount=folderPickIds && supportsMixedUpload ? picker.files.length : undefined;
      const result=await nativeRequest('start',{draft:{...draft,owner,folderPickIds,looseFileCount},usePicked:selection});
      if (!result?.accepted) {
        draft.nativeActive=false;
        writeDraft(owner,draft);
        if (requiresAndroidUpload) {
          const reasons={
            foreground:'请保持工作簿在前台，再点「继续上传」。',
            busy:'Android 正在结束上一批上传，请稍后点「继续上传」。',
            'selection-size':'系统无法一次启动这么多附件。可结束本批，再分几批添加到同一条资料。',
            'service-permission':'Android 拒绝启动上传服务。已传进度保留，请返回应用后点「继续上传」。',
            selection:'Android 暂时无法读取这批附件，请重新选择原文件后续传。'
          };
          throw Error(reasons[result?.reason]??'Android 后台服务启动失败。请重新打开工作簿并继续上传。');
        }
        return null;
      }
      reportTransfer('正在启动 Android 后台上传服务…');
      await new Promise(resolve=>setTimeout(resolve,300));
      state=await nativeRequest('status',identity);
    }
    while (account()===owner&&editor===editorRevision) {
      if (matches()&&state.info.state==='queued') {
        return (await uploadProbe('materials/transfer-queue/'+draft.queueId)).job;
      }
      if (matches()&&state.info.state==='failed') {
        draft.nativeActive=false;
        writeDraft(owner,draft);
        throw Error(state.info.message);
      }
      if (!state?.busy) {
        draft.nativeActive=false;
        writeDraft(owner,draft);
        if (requiresAndroidUpload) throw Error('Android 后台服务已停止，已传进度保留。点「继续上传」恢复。');
        return null;
      }
      const percent=matches()&&state.info.percent>=0?state.info.percent:undefined;
      const uploading=matches()&&state.info.message!=='正在启动后台上传';
      reportTransfer(uploading?state.info.message+'。可以切到其他应用。':'正在启动 Android 后台上传服务…',percent);
      minimize.hidden=!uploading;
      minimize.disabled=!uploading;
      saveButton.textContent='后台上传中…';
      await new Promise(resolve=>setTimeout(resolve,900));
      state=await nativeRequest('status',identity);
    }
    return null;
  }

  async function submitTransfer(owner, metadata, files) {
    const request = editorRevision;
    let draft = readDraft(owner);
    if (draft && !resumeMode) {
      error.textContent = '有一批附件尚未完成。可从年度资料库点「继续上次上传」。';
      return;
    }
    const fresh=!draft;
    try {
      if (fresh) {
        draft = {
          metadata, next:0, recordId:record?.id ?? null, version:record?.version,
          files:files.map(file=>({id:crypto.randomUUID(),name:file.name,size:file.size,lastModified:file.lastModified,folder:file.folder}))
        };
        if (folderPreview) draft.folders=folderPreview.groups.map(group=>({name:group.name,alias:group.alias}));
        writeDraft(owner,draft);
        resumeMode = true;
      }
      setResumeControls(true);
      draft.queueId ??= crypto.randomUUID();
      writeDraft(owner,draft);
      reportTransfer('正在准备附件上传');
      const queueRoute = 'materials/transfer-queue/'+draft.queueId;
      let queued = await uploadProbe(queueRoute).then(result=>result.job).catch(err=>{
        if (err.status===404) return null;
        throw err;
      });
      const confirmed=queued||fresh?new Map():await stagedOnServer(draft);
      if (account()!==owner||request!==editorRevision) return;
      if (!fresh&&!queued) {
        renderDraft(draft);
        const count=stagedCount(draft);
        reportTransfer('已核对服务器进度 · '+count+'/'+draft.files.length+' 份已收齐');
        writeDraft(owner,draft);
      }
      if (!queued&&!draft.files.slice(draft.next).every(file=>confirmed.get(file.id)?.received)) {
        queued=await handToAndroid(draft,owner,files,request);
      }
      if (account()!==owner||request!==editorRevision) return;
      if (!queued && draft.files.slice(draft.next).some(file=>file.folder&&!confirmed.get(file.id)?.received)) {
        throw Error('请用「选择本地文件夹」按原顺序选回这批目录，再点「继续上传」。');
      }
      for (let index=draft.next; !queued && index<draft.files.length; index++) {
        if (account()!==owner || request!==editorRevision) return;
        const entry = draft.files[index];
        const route = 'materials/transfers/'+entry.id;
        let transfer=confirmed.get(entry.id);
        if (transfer?.expired) throw Error('「'+entry.name+'」的暂存已过期，请结束旧批次后重新提交。');
        if (!transfer?.received) {
          const matching = files.filter(file=>file.name===entry.name && file.size===entry.size);
          const file = matching.find(file=>file.lastModified===entry.lastModified) ?? (matching.length===1 ? matching[0] : null);
          if (!file) throw new Error('已收到 '+stagedCount(draft)+'/'+draft.files.length+' 份。本设备未能恢复未传完的原件，请先重新选择原文件「'+entry.name+'」。');
          reportTransfer('正在校验第 '+(index+1)+'/'+draft.files.length+' 份 · '+entry.name+' · 请保持工作簿在前台');
          const signature = await fingerprint(file);
          if (account()!==owner || request!==editorRevision) return;
          if (entry.signature && signature!==entry.signature) throw new Error('「'+entry.name+'」的内容与上次上传不一致。');
          if (!entry.signature && file.lastModified!==entry.lastModified) throw new Error('「'+entry.name+'」已变化，请选择原文件。');
          if (!transfer || (draft.nativeStaged&&!entry.signature)) {
            entry.signature = signature;
            writeDraft(owner,draft);
            ({transfer} = await api(route,{method:'POST',body:{name:entry.name,size:entry.size,signature,folder:entry.folder}}));
          }
          entry.reused=Boolean(transfer.reused);
          let offset = transfer.offset;
          let lastPercent = -1;
          const update = (bytes = offset) => {
            const percent = Math.floor(bytes/entry.size*100);
            if (percent===lastPercent || request!==editorRevision) return;
            lastPercent = percent;
            reportTransfer('第 '+(index+1)+'/'+draft.files.length+' 份 · '+entry.name+' · '+percent+'% · 请保持工作簿在前台',percent);
            saveButton.textContent = '正在传输 · '+(index+1)+'/'+draft.files.length;
          };
          if (entry.reused) reportTransfer('已找到同一原件，无需重复传输 · '+entry.name,100);
          else update();
          while (offset < entry.size) {
            const end = Math.min(offset+transfer.chunkBytes,entry.size);
            const result = await api(route,{method:'PATCH',body:file.slice(offset,end),progress:sent=>update(Math.min(offset+sent,end)),
              headers:{'Content-Type':'application/offset+octet-stream','Upload-Offset':String(offset)}});
            if (account()!==owner || request!==editorRevision) return;
            offset = result.transfer.offset;
            entry.offset = offset;
            update();
          }
        }
        entry.staged = true;
        writeDraft(owner,draft);
        renderDraft(draft);
      }
      reportTransfer('文件已传到工作簿，正在提交后台保存',100);
      if (!queued) ({job:queued} = await api(queueRoute,{method:'POST',body:{
        ids:draft.files.slice(draft.next).map(file=>file.id),first:draft.next,
        record_id:draft.recordId,version:draft.version,metadata:draft.metadata
      }}));
      if (account()!==owner || request!==editorRevision) return;
      localStorage.setItem(backgroundKey(owner),queued.id);
      writeDraft(owner,null);
      dialog.close();
      showLibrary();
      if (draft.metadata.inbox) openInbox();
      notify('已交给服务器。可离开应用，稍后查看保存进度。');
    } catch (err) {
      if (request!==editorRevision || !dialog.open) return;
      error.textContent = err.message;
      if (draft) reportTransfer('服务器已收齐 '+stagedCount(draft)+'/'+draft.files.length+' 份，可从原进度续传。');
      saveButton.textContent = resumeMode ? '继续上传' : '保存资料';
      if (draft) renderDraft(draft);
    } finally {
      if (request===editorRevision) {
        minimize.hidden=true;
        setResumeControls(false);
      }
    }
  }

  const inboxDialog=$('material-inbox-dialog');
  let inboxPage=1, inboxTimer, inboxRevision=0, inboxSignature='';
  const inboxSelected=new Map();
  let inboxPageItems=[];
  let quickCapture=false, shareDraft=null, promptedShare=null, shareRevision=0;
  const androidInbox=Boolean(androidVersion && (+androidVersion[1]>1||+androidVersion[1]===1&&+androidVersion[2]>=12));

  function inboxBadge(total) {
    $('material-inbox-open').textContent=total?'资料收件箱 · '+total:'资料收件箱';
  }

  async function refreshInboxBadge() {
    const owner=account();
    try {
      const {total}=await api('materials/inbox?summary=1');
      if (owner===account()) inboxBadge(total);
    } catch {}
  }

  function updateInboxSelection() {
    const count=inboxSelected.size;
    $('inbox-bulk').hidden=!count;
    $('inbox-selected').textContent='已选 '+count+' 条';
    $('inbox-task-field').hidden=count!==1;
    const all=$('inbox-select-all');
    all.checked=count>0&&count===inboxPageItems.length;
    all.indeterminate=count>0&&count<inboxPageItems.length;
    if (count!==1) $('inbox-task').value='';
  }

  function showInboxDetails(id) {
    const owner=account();
    api('materials/record/'+encodeURIComponent(id)).then(({record:item})=>{
      if (owner!==account()||!inboxDialog.open) return;
      inboxDialog.close();
      showDetails(item);
    }).catch(error=>{if (account()===owner&&inboxDialog.open) $('inbox-status').textContent=error.message;});
  }

  function inboxRecordStatus(item) {
    if (item.backup.paused) return '飞书备份待重试';
    if (item.backup.pending) return '正在存入飞书';
    if (item.files.cloud) return '已存入飞书';
    if (item.files.count) return '已存入工作簿';
    if (item.links) return '已登记飞书链接';
    return '已收件';
  }

  function renderInbox(data,draft) {
    const {total,records,jobs,projects}=data;
    inboxBadge(total);
    const status=$('inbox-status');
    status.textContent=total?'共 '+total+' 条待整理资料':draft||jobs.length?'上传批次在下方显示':'收件箱暂时没有待整理资料';
    const projectsList=$('inbox-projects');
    projectsList.replaceChildren(...projects.map(project=>option(project,project)));
    const rows=$('inbox-list');
    const transfers=$('inbox-transfers');
    inboxPageItems=records;
    $('inbox-select-all-field').hidden=records.length<2;
    const present=new Set(records.map(item=>item.id));
    for (const id of inboxSelected.keys()) if (!present.has(id)) inboxSelected.delete(id);
    const controls=(caption,fn)=>{
      const button=node('button',caption,'quiet outline');
      button.type='button';
      button.onclick=()=>fn(button);
      return button;
    };
    transfers.replaceChildren();
    if (draft) {
      const entry=node('div');
      entry.append(node('strong',draft.metadata.title),node('p',
        '待上传 · 已收齐 '+stagedCount(draft)+' / '+draft.files.length+' 份','muted small'),
        controls('查看上传进度',()=>{
          inboxDialog.close();
          if (!library.hidden) {
            expand('material-upload-toggle','material-upload-content',true);
            $('material-uploads').scrollIntoView({block:'nearest'});
          }
        }));
      transfers.append(entry);
    }
    function retry(job,button) {
      button.disabled=true;
      return api('materials/transfer-queue/'+encodeURIComponent(job.id),{method:'POST',body:{}})
        .then(()=>refreshInbox()).catch(error=>{$('inbox-status').textContent=error.message;})
        .finally(()=>{button.disabled=false;});
    }
    for (const job of jobs.filter(item=>!present.has(item.record_id))) {
      const entry=node('div');
      entry.append(node('strong',job.title),
        node('p',(job.state==='failed'?'飞书备份待重试':'正在存入飞书')+' · '+job.processed+' / '+job.total+' 份','muted small'));
      if (job.state==='failed') {
        if (job.error) entry.append(node('p',job.error,'small muted'));
        entry.append(controls('重试备份',button=>retry(job,button)));
      }
      transfers.append(entry);
    }
    rows.replaceChildren();
    for (const item of records) {
      const row=node('div','','inbox-row');
      const checkbox=node('input');
      checkbox.type='checkbox';
      checkbox.id='inbox-select-'+item.id;
      checkbox.checked=inboxSelected.has(item.id);
      checkbox.onchange=()=>{
        if (checkbox.checked) inboxSelected.set(item.id,item.tag);
        else inboxSelected.delete(item.id);
        updateInboxSelection();
      };
      const label=node('label');
      label.htmlFor=checkbox.id;
      label.append(node('strong',item.title),node('span',
        item.occurred+' · '+inboxRecordStatus(item)+(item.files.count?' · '+item.files.count+' 份附件':''),'muted small'));
      const failed=jobs.find(job=>job.record_id===item.id&&job.state==='failed');
      const actions=node('div','','button-row');
      actions.append(controls('查看',()=>showInboxDetails(item.id)));
      if (failed) actions.append(controls('重试',button=>retry(failed,button)));
      row.append(checkbox,label,actions);
      rows.append(row);
    }
    $('inbox-pages').hidden=total<=30;
    $('inbox-prev').disabled=inboxPage===1;
    $('inbox-next').disabled=inboxPage*30>=total;
    updateInboxSelection();
  }

  async function refreshInbox() {
    clearTimeout(inboxTimer);
    const owner=account();
    const cursor=++inboxRevision;
    try {
      const data=await api('materials/inbox?'+new URLSearchParams({page:inboxPage}));
      if (cursor!==inboxRevision||owner!==account()||!inboxDialog.open) return;
      if (inboxPage>1&&!data.records.length) {
        inboxPage=Math.max(1,Math.ceil(data.total/30));
        return refreshInbox();
      }
      const rawDraft=readDraft(owner);
      const draft=rawDraft?.metadata.inbox?rawDraft:null;
      const signature=JSON.stringify([data,draft&&[draft.queueId,stagedCount(draft)]]);
      if (inboxSignature!==signature) {
        inboxSignature=signature;
        renderInbox(data,draft);
      }
    } catch(error) {
      if (cursor===inboxRevision&&inboxDialog.open) $('inbox-status').textContent=error.message;
    } finally {
      if (cursor===inboxRevision&&inboxDialog.open) inboxTimer=setTimeout(refreshInbox,4000);
    }
  }

  function openInbox() {
    if (inboxDialog.open) {void refreshInbox();return;}
    inboxPage=1;
    inboxSignature='';
    inboxSelected.clear();
    inboxPageItems=[];
    $('inbox-select-all-field').hidden=true;
    $('inbox-organize').reset();
    $('inbox-list').replaceChildren();
    $('inbox-transfers').replaceChildren();
    $('inbox-status').textContent='正在读取收件箱…';
    $('inbox-pages').hidden=true;
    updateInboxSelection();
    openDialog('#material-inbox-dialog');
    const owner=account();
    void refreshInbox();
    if (androidInbox) void checkShare();
    api('v1/tasks?status=all').then(({tasks})=>{
      if (owner!==account()||!inboxDialog.open) return;
      $('inbox-task').replaceChildren(option('暂不关联',''),...tasks.map(task=>option(task.planned_date+' · '+task.title,task.id)));
    }).catch(()=>{});
  }

  $('inbox-select-all').onchange=event=>{
    inboxSelected.clear();
    if (event.currentTarget.checked) for (const item of inboxPageItems) inboxSelected.set(item.id,item.tag);
    for (const box of $('inbox-list').querySelectorAll('input[type=checkbox]')) box.checked=event.currentTarget.checked;
    updateInboxSelection();
  };
  $('material-inbox-open').onclick=openInbox;
  $('inbox-add').onclick=()=>{
    inboxDialog.close();
    openEditor(null,null,{inbox:true});
  };
  for (const [key,offset] of [['inbox-prev',-1],['inbox-next',1]]) {
    $(key).onclick=()=>{inboxSelected.clear();updateInboxSelection();inboxPage+=offset;void refreshInbox();};
  }
  inboxDialog.addEventListener('close',()=>{
    if (inboxDialog.open) return;
    clearTimeout(inboxTimer);
    inboxRevision++;
    inboxSelected.clear();
    $('inbox-list').replaceChildren();
    $('inbox-transfers').replaceChildren();
    $('inbox-task').replaceChildren(option('暂不关联',''));
  });
  $('inbox-organize').onsubmit=async event=>{
    event.preventDefault();
    const owner=account();
    const button=$('inbox-save');
    button.disabled=true;
    try {
      const items=[...inboxSelected].map(([id,tag])=>({id,tag}));
      const {organized}=await api('materials/inbox/organize',{method:'POST',body:{
        items,project:$('inbox-project').value,occurred:$('inbox-date').value,
        task_id:items.length===1?$('inbox-task').value:''
      }});
      if (owner!==account()||!inboxDialog.open) return;
      inboxSelected.clear();
      updateInboxSelection();
      notify('已归入项目 · '+organized+' 条资料');
      void refreshInbox();
      void refresh();
    } catch(error) {
      if (owner===account()&&inboxDialog.open) $('inbox-status').textContent=error.message;
    } finally {button.disabled=false;}
  };

  function findSharedDrive(text) {
    for (const part of text.split(/\s+/u)) {
      let url;
      try {url=new URL(part);}catch {continue;}
      if (url.protocol==='https:'&&/(^|\.)feishu\.cn$/i.test(url.hostname)&&
        /^\/(?:drive\/)?(?:folder|file|doc|docx|sheets|sheet|base|slides|mindnote)\/[a-zA-Z0-9_-]{8,128}\/?$/.test(url.pathname)) return part;
    }
    return '';
  }

  async function checkShare(force=false) {
    const owner=account();
    if (!androidInbox||!owner) return false;
    const cursor=++shareRevision;
    try {
      const {share}=await nativeRequest('inbox-share',{operation:'status',owner})??{};
      if (cursor!==shareRevision||owner!==account()) return false;
      $('inbox-share-pending').hidden=!share;
      if (!share||share.id===shareDraft?.id) return false;
      if (force&&inboxDialog.open) inboxDialog.close();
      if (document.querySelector('dialog[open]')) {
        if (force||promptedShare!==share.id) {
          promptedShare=share.id;
          notify('有来自其他应用的资料待接收',()=>checkShare(true),'查看分享');
        }
        return true;
      }
      showLibrary();
      openEditor(null,null,{inbox:true,share});
      return true;
    } catch {return false;}
  }

  function configureSharedEditor(share) {
    const owner=account();
    const request=editorRevision;
    const status=$('material-share-summary');
    const attach=$('material-share-attach');
    const discardShare=$('material-share-discard');
    status.hidden=!share;
    attach.hidden=!share?.count;
    discardShare.hidden=!share;
    $('material-file-pick').hidden=Boolean(share?.count);
    if (!share) return;
    const link=findSharedDrive(share.text);
    $('material-quick-note').value=share.text===link?'':share.text.slice(0,4000);
    if (link) {
      driveURL.value=link;
      driveEntry.open=true;
    }
    $('material-title').value=link?'飞书资料':share.text.split(/\r?\n/)[0].slice(0,160)||'新收资料';
    status.textContent=share.count?'待接收 '+share.count+' 份分享附件':'已收到分享内容，确认后收进收件箱。';
    discardShare.onclick=async()=>{
      if (account()!==owner||editorRevision!==request) return;
      await nativeRequest('inbox-share',{operation:'clear',id:share.id,owner}).catch(()=>{});
      if (account()===owner&&editorRevision===request&&dialog.open) {
        dialog.close();
        openInbox();
      }
    };
    if (share.count) {
      attach.disabled=true;
      attach.onclick=()=>picker.click();
      nativeRequest('inbox-share',{operation:'arm',id:share.id,owner}).then(state=>{
        if (editorRevision!==request||account()!==owner||!dialog.open) return;
        attach.disabled=!state?.armed;
        if (!state?.armed) status.textContent='分享附件暂时无法读取。可返回原应用重新分享。';
      }).catch(()=>{
        if (editorRevision===request&&account()===owner) status.textContent='暂无法连接 Android 分享入口。';
      });
    }
  }

  $('inbox-share-pending').onclick=()=>checkShare(true);
  window.addEventListener('palm-work-incoming-share',()=>checkShare());
  window.addEventListener('palm-work-native-ready',()=>{
    refreshFolderButton();
    checkShare();
  });

  function finishSave(savedRecord, skipped = 0) {
    uploadAttempt = null;
    if (savedRecord.inbox&&shareDraft) void nativeRequest('inbox-share',{operation:'clear',id:shareDraft.id,owner:account()}).catch(()=>{});
    dialog.close();
    if (savedRecord.inbox) {
      openInbox();
      notify('已收进资料收件箱');
      return;
    }
    notify((savedRecord.files.some(file=>file.storage==='feishu')?'资料已保存，飞书附件可下载':'资料已保存到服务器')+(skipped?'，已跳过 '+skipped+' 份重复文件':''));
    if (!library.hidden) {
      preferredYears([...yearFilter.options].map(entry=>entry.value),savedRecord.occurred.slice(0,4));
      projectFilter.value = '';
      monthFilter.value = '';
      $('material-type').value = '';
      $('material-search').value = '';
      $('material-pending').checked = false;
      page = 1;
      refresh();
    }
  }

  function openEditor(item = null, task = null, options = {}) {
    clearFolderGroups();
    folderRequest=null;
    folderButton.hidden=true;
    quickCapture=Boolean(options.inbox||item?.inbox);
    shareDraft=options.share??null;
    uploadAttempt = null;
    resumeMode = false;
    discard.hidden = true;
    transferStatus.textContent = '';
    transferPanel.hidden = true;
    minimize.hidden = true;
    $('material-upload-target').textContent = '';
    $('material-save').textContent = quickCapture?'收进资料收件箱':'保存资料';
    limits = defaultLimits;
    $('material-upload-limit').textContent = uploadLimitHint();
    const request = ++editorRevision;
    const owner = account();
    record = item;
    form.reset();
    driveEntry.open = false;
    error.textContent = '';
    $('material-dialog-title').textContent = item ? '编辑资料' : quickCapture?'收资料':'新增资料';
    $('material-title-label').textContent=quickCapture?'资料标题':'事项标题';
    $('material-title').value = item?.title ?? task?.title?.slice(0, 160) ?? (quickCapture?'新收资料':'');
    $('material-quick').hidden=!quickCapture;
    $('material-organization').hidden=quickCapture;
    $('material-quick-note').value=item?.outcome??'';
    configureSharedEditor(shareDraft);
    $('material-date').value = item?.occurred ?? (task?.completed_at
      ? new Intl.DateTimeFormat('en-CA', {timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit'}).format(new Date(task.completed_at))
      : nowDate());
    $('material-project').value = item?.project ?? '';
    $('material-outcome').value = item?.outcome ?? '';
    const savingOriginals=Boolean(item?.backup?.pending);
    $('material-delete').hidden = !item||savingOriginals;
    picker.disabled=savingOriginals;
    const selected = item?.task_id ?? task?.id ?? '';
    taskSelect.replaceChildren(option('暂不关联', ''));
    if (selected) taskSelect.append(option(task?.title ?? '已关联工作事项', selected));
    taskSelect.value = selected;
    showFiles();
    showSelection();
    selectionFeedback();
    openDialog('#material-dialog');
    api('materials/upload-limits').then(result => {
      if (request !== editorRevision || account() !== owner || !dialog.open) return;
      limits={...defaultLimits,...result};
      refreshFolderButton();
      const target = $('material-upload-target');
      if (savingOriginals) {
        target.textContent='原件正在备份。现在可以整理项目、成果说明和已保存的照片。';
        $('material-upload-limit').textContent='本批备份完成后可继续添加附件。';
        return;
      }
      target.textContent = result.storage === 'feishu' ? '新增原件保存到本账号的飞书私有目录。' : '新增原件将保存在工作簿服务器。';
      if (result.storage === 'feishu') target.append(' '+capacityLabel(result));
      $('material-upload-limit').textContent = uploadLimitHint();
    }).catch(err => {
      if (err.status === 404 && request === editorRevision && account() === owner && dialog.open) {
        $('material-upload-target').textContent = '新增原件将保存在工作簿服务器。';
      }
    });
    api('v1/tasks?status=all').then(({tasks}) => {
      if (request !== editorRevision || account() !== owner || !dialog.open) return;
      const retained = taskSelect.value;
      taskSelect.replaceChildren(option('暂不关联', ''), ...tasks.map(task => option(task.planned_date + ' · ' + task.title, task.id)));
      taskSelect.value = retained;
    }).catch(err => { if (request === editorRevision && dialog.open) error.textContent = err.message; });
  }

  form.onsubmit = async event => {
    event.preventDefault();
    error.textContent = '';
    const request = editorRevision;
    const files = selectionFiles();
    if (folderPreview && !limits.canResume && !resumeMode) {
      error.textContent='当前账号未启用后台上传，请改用单文件多选。';
      return;
    }
    const link = driveURL.value.trim();
    const inbox=quickCapture;
    const note=inbox?$('material-quick-note').value.trim():$('material-outcome').value.trim();
    if (!resumeMode&&inbox&&shareDraft?.count&&!files.length) {
      error.textContent='请先接收分享附件，再收进收件箱。';
      return;
    }
    if (!resumeMode&&inbox) {
      const enabled=new Set(picker.accept.toLowerCase().split(','));
      const invalid=files.find(file=>!enabled.has(file.name.slice(file.name.lastIndexOf('.')).toLowerCase()));
      if (invalid) {
        error.textContent='「'+invalid.name+'」格式暂不支持。可清空附件后重新选择，或先存到飞书再登记链接。';
        return;
      }
    }
    if (!resumeMode&&inbox&&!record&&!files.length&&!link&&!note) {
      error.textContent='请至少选择附件、填写说明或粘贴飞书链接。';
      return;
    }
    if (inbox&&files.length&&limits===defaultLimits) {
      try {limits={...defaultLimits,...await api('materials/upload-limits')};}
      catch (issue) {if (request===editorRevision) error.textContent=issue.message;return;}
      if (request!==editorRevision||!dialog.open) return;
    }
    if (!resumeMode && link) {
      let url;
      try {url = new URL(link);} catch {}
      if (!url || url.protocol!=='https:' || !/(^|\.)feishu\.cn$/i.test(url.hostname) || url.username || url.password || url.port ||
          !/^\/(?:drive\/)?(?:folder|file|doc|docx|sheets|sheet|base|slides|mindnote)\/[a-zA-Z0-9_-]{8,128}\/?$/.test(url.pathname)) {
        driveEntry.open = true;
        error.textContent = '请粘贴飞书云盘文件、文件夹或在线文档的原始链接。';
        driveURL.focus();
        return;
      }
    }
    const metadata = {
      title: $('material-title').value.trim(), occurred: $('material-date').value,
      project: inbox?'':$('material-project').value.trim(), outcome: note,
      task_id: inbox?'':taskSelect.value, representative: representative.value, ...(link?{drive_url:link}:{}), ...(inbox?{inbox:true}:{})
    };
    if (resumeMode) return submitTransfer(account(),metadata,files);
    const canResume=limits.canResume && globalThis.crypto?.subtle && globalThis.crypto?.randomUUID;
    const maxFileBytes = canResume ? limits.maxFileBytes : Math.min(limits.maxFileBytes,limits.maxBatchBytes);
    const invalid = files.find(file=>!file.size || file.size>maxFileBytes);
    if (invalid) {
      if (invalid.size) driveEntry.open = true;
      error.textContent = invalid.size
        ? '「'+invalid.name+'」有 '+fileSizeLabel(invalid)+'，超过单份上传上限。可点「清空已选文件」，先存到飞书，再关联原件链接。'
        : '「'+invalid.name+'」是空文件，请重新选择。';
      return;
    }
    if (canResume && files.length) {
      if ((record?.files.length ?? 0) + files.length > limits.maxRecordFiles) {
        error.textContent = '每条资料最多 '+limits.maxRecordFiles+' 份附件。';
        return;
      }
      return submitTransfer(account(),metadata,files);
    }
    const signature = JSON.stringify([metadata, files.map(file => [file.name, file.size, file.lastModified])]);
    if (uploadAttempt?.signature !== signature) {
      if (files.length && (record?.files.length ?? 0) + files.length > limits.maxRecordFiles) {
        error.textContent = '每条资料最多 '+limits.maxRecordFiles+' 份附件。';
        return;
      }
      uploadAttempt = {signature, batches: splitFiles(files), next: 0, saved: 0, skipped:0};
    }
    const attempt = uploadAttempt;
    const button = $('material-save');
    const controls = [...form.elements].filter(element => element.type !== 'hidden');
    const coverIndex = metadata.representative.startsWith('new:') ? Number(metadata.representative.slice(4)) : null;
    for (const control of controls) control.disabled = true;
    try {
      while (attempt.next < attempt.batches.length) {
        const {start, end, key} = attempt.batches[attempt.next];
        const cover = coverIndex === null ? metadata.representative
          : coverIndex >= start && coverIndex < end ? 'new:' + (coverIndex - start) : '';
        const body = new FormData();
        body.append('metadata', JSON.stringify({...metadata,representative:cover,version:record?.version,
          ...(files.length?{}:{organization_tag:record?.organizationTag})}));
        for (const file of files.slice(start, end)) body.append('files', file);
        button.textContent = files.length ? '上传中 · ' + attempt.saved + '/' + files.length : '保存中…';
        showSelection('上传中');
        const reportBatch = percent=>reportTransfer('正在发送第 '+(attempt.next+1)+'/'+attempt.batches.length+' 批，已处理 '+attempt.saved+'/'+files.length+' 份',percent);
        if (files.length) reportBatch(0);
        const headers = key ? {'Idempotency-Key': key} : {};
        const data = await api('materials/' + (record ? record.id + '/' : '') + 'upload', {method:'POST',body,headers,progress:files.length?(sent,total)=>reportBatch(Math.floor(sent/total*100)):undefined});
        if (request !== editorRevision || !dialog.open) return;
        record = data.record;
        attempt.saved = end;
        attempt.skipped += data.duplicates?.length??0;
        attempt.next++;
      }
      finishSave(record,attempt.skipped);
      if (link&&!inbox) showDetails(record);
    } catch (err) {
      if (request !== editorRevision || !dialog.open) return;
      const retry = files.length && (!err.status || err.status === 429 || err.status >= 500);
      error.textContent = err.message;
      if (attempt.saved) error.textContent += '。已保存 ' + attempt.saved + '/' + files.length + ' 份附件。';
      if (retry) error.textContent += ' 继续上传时会从当前批次重试。';
      if (attempt.saved && !retry) error.textContent += ' 可关闭窗口，从资料库重新打开后补传。';
      showSelection(retry ? '待重试' : '待上传');
      button.textContent = retry ? '继续上传' : '保存资料';
    } finally {
      const locked = Boolean(dialog.open && request === editorRevision && uploadAttempt?.saved);
      for (const control of controls) {
        control.disabled = locked && control !== button && !control.hasAttribute('data-close');
      }
    }
  };

  $('material-delete').onclick = async () => {
    if (!record || !confirm('删除这条资料？关联事项及已保存的飞书原件会保留。')) return;
    const previous = record;
    $('material-delete').disabled = true;
    try {
      await api('materials/' + previous.id + '/delete', {method: 'POST', body: {version: previous.version}});
      if (record !== previous) return;
      dialog.close();
      notify('资料已删除');
      if (!library.hidden) refresh();
    } catch (err) { error.textContent = err.message; }
    finally { $('material-delete').disabled = false; }
  };
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    if (shareDraft) void nativeRequest('inbox-share',{operation:'disarm',id:shareDraft.id,owner:account()}).catch(()=>{});
    shareDraft=null;
    folderRequest=null;
    clearFolderGroups();
    quickCapture=false;
    editorRevision++;
    if ((uploadAttempt?.saved || resumeMode) && !library.hidden) refresh();
    resumeMode = false;
    renderResumeButton();
    uploadAttempt = null;
    record = null;
    for (const control of form.elements) control.disabled = false;
    form.reset();
    $('material-existing').replaceChildren();
    $('material-selected').replaceChildren();
    selectionFeedback();
  });
  dialog.addEventListener('cancel', event => {
    if ($('material-save').disabled) event.preventDefault();
  });
  clearFiles.onclick = () => {
    picker.value = '';
    clearFolderGroups();
    renderSelectionChange();
  };
  function renderSelectionChange() {
    error.textContent = '';
    const files=selectionFiles();
    if (quickCapture&&files.length&&$('material-title').value==='新收资料') {
      $('material-title').value=(folderPreview?.name??files[0].name.replace(/\.[^.]+$/,'')).slice(0,160)||'新收资料';
    }
    if (shareDraft&&picker.files.length) {
      $('material-share-attach').hidden=true;
      $('material-file-pick').hidden=false;
      $('material-share-summary').textContent='已接收 '+picker.files.length+' 份分享附件。';
      $('inbox-share-pending').hidden=true;
      shareDraft={...shareDraft,count:0};
    }
    const count = selectionFeedback();
    if (resumeMode) {
      if (folderPreview) showSelection('待续传');
      return;
    }
    uploadAttempt = null;
    selectCover();
    showSelection();
    saveButton.textContent = count ? '开始上传 · '+count+' 份' : quickCapture?'收进资料收件箱':'保存资料';
  }
  picker.onchange = () => {
    if (!supportsMixedUpload) clearFolderGroups();
    renderSelectionChange();
  };
  function matchesTransferFiles(files, expected) {
    return files.length===expected.length && files.every((file,index)=>{
      const original=expected[index];
      return file.name===original.name && file.size===original.size && file.folder===original.folder;
    });
  }
  function clearFolderGroups() {
    folderPreview=null;
    renderFolderGroups();
  }
  function setFolderGroups(groups) {
    folderPreview=groups.length ? {
      name:groups[0].alias,groups,files:groups.flatMap(group=>group.files)
    } : null;
    renderFolderGroups();
  }
  function renderFolderGroups() {
    const groups=folderPreview?.groups??[];
    folderList.hidden=!groups.length;
    folderButton.textContent=groups.length?'再选一个文件夹':'选择本地文件夹';
    const rows=groups.map(group=>{
      const title=node('span',group.alias+' · '+group.files.length+' 份','attachment-info');
      const remove=node('button','移除','quiet danger');
      remove.type='button';
      remove.setAttribute('aria-label','移除文件夹 '+group.alias);
      remove.onclick=()=>{
        if (folderRequest) return;
        const kept=resumeMode ? groups.slice(0,groups.indexOf(group)) : groups.filter(item=>item.id!==group.id);
        setFolderGroups(kept);
        renderSelectionChange();
        const draft=resumeMode&&!folderPreview ? readDraft() : null;
        if (draft) renderDraft(draft);
      };
      const row=node('li','','attachment-row');
      row.append(title,remove);
      return row;
    });
    folderList.replaceChildren(...rows);
    showFolderSkipped(groups);
  }
  function showFolderSkipped(groups) {
    const count=groups.reduce((total,group)=>total+group.skippedCount,0);
    folderSkipped.hidden=!count;
    if (!count) return;
    const labels=groups.flatMap(group=>group.skipped).slice(0,20);
    if (count>labels.length) labels.push('另有 '+(count-labels.length)+' 份文件无法上传');
    folderSkipped.querySelector('summary').textContent='有 '+count+' 份文件无法上传';
    folderSkipped.querySelector('ul').replaceChildren(...labels.map(label=>node('li',label)));
  }
  folderButton.onclick=async()=>{
    if (folderRequest) return;
    const id=crypto.randomUUID(), owner=account(), editor=editorRevision;
    const total=resumeMode ? readDraft()?.files.filter(file=>file.folder).length ?? 0
      : limits.maxRecordFiles-(record?.files.length??0)-(supportsMixedUpload?picker.files.length:0);
    const remaining=total-(folderPreview?.files.length??0);
    if (remaining<=0) {
      error.textContent=resumeMode?'已经选完这批文件，可以继续上传。':'这条资料已经达到附件上限。';
      return;
    }
    folderRequest={id,owner,editor};
    folderButton.disabled=true;
    folderButton.textContent='等待选择或扫描文件夹…';
    picker.disabled=true;
    saveButton.disabled=true;
    error.textContent='';
    try {
      const result=await nativeRequest('pick-folder',{
        id,accept:picker.accept,maxFiles:remaining,maxBytes:limits.maxFileBytes,
        keep:folderPreview?.groups.map(group=>group.id)??[]
      });
      if (!result?.opened) throw Error('手机无法打开文件夹选择器。可用「选择照片、视频、音频或文档」多选。');
    } catch (issue) {
      finishFolderSelection({id,error:issue.message});
    }
  };
  function finishFolderSelection(result) {
    if (!folderRequest||result.id!==folderRequest.id||folderRequest.editor!==editorRevision||
        folderRequest.owner!==account()||!dialog.open) return;
    folderRequest=null;
    folderButton.disabled=false;
    folderButton.textContent=folderPreview?'再选一个文件夹':'选择本地文件夹';
    picker.disabled=false;
    saveButton.disabled=false;
    if (result.error) {error.textContent=result.error;return;}
    if (!result.files) return;
    const groups=folderPreview?.groups??[];
    if (!result.files.length) {
      showFolderSkipped([...groups,result]);
      error.textContent='这个文件夹里没有可上传的文件。';
      return;
    }
    let alias=result.name;
    for (let index=2;groups.some(group=>group.alias===alias);index++) alias=result.name+' ('+index+')';
    const draft=resumeMode ? readDraft() : null;
    const expectedFolder=draft?.folders?.[groups.length];
    if (expectedFolder?.name===result.name) alias=expectedFolder.alias;
    const files=result.files.map(file=>({...file,folder:alias+file.folder.slice(result.name.length)}));
    if (files.some(file=>file.folder.length>400)) {
      error.textContent='这个文件夹的相对路径过长，请直接选择它的子文件夹。';
      return;
    }
    if (resumeMode) {
      const offset=folderPreview?.files.length??0;
      if (!draft || !matchesTransferFiles(files,draft.files.slice(offset,offset+files.length))) {
        error.textContent='目录内容或顺序和原批次不一致。请按原顺序重选文件夹。';
        return;
      }
    }
    if (!supportsMixedUpload) picker.value='';
    setFolderGroups([...groups,{...result,alias,files}]);
    if (!$('material-title').value.trim()) $('material-title').value=result.name.slice(0,160);
    renderSelectionChange();
  }
  window.addEventListener('palm-work-folder-ready',async()=>{
    const id=folderRequest?.id;
    if (!id) return;
    try {
      const response=await nativeRequest('folder-result',{id});
      finishFolderSelection(response?.selection??{id,error:'暂时无法读取扫描结果，请重新选择文件夹。'});
    } catch (issue) {finishFolderSelection({id,error:issue.message});}
  });
  $('material-title').addEventListener('input',selectionFeedback);
  $('material-add').onclick = () => openEditor();
  for (const [button,panel] of [['material-filter-toggle','material-filter-fields'],['material-upload-toggle','material-upload-content']]) {
    $(button).onclick=()=>expand(button,panel,$(panel).hidden);
  }
  $('material-recent').onclick=()=>{
    setFilters(new URLSearchParams());
    expand('material-filter-toggle','material-filter-fields',false);
    viewOverview(false);
  };
  $('material-filters').onsubmit = event => {
    event.preventDefault();
    if ($('material-search').value.trim()) viewOverview(false);
    else { page=1;refresh(); }
  };
  monthFilter.append(...Array.from({length:12},(_,i)=>option(i+1+' 月',String(i+1).padStart(2,'0'))));
  yearFilter.onchange = () => { projectFilter.value = ''; monthFilter.value=''; page = 1; refresh(); if(currentView==='review')void refreshBase(); };
  monthFilter.onchange = () => {page=1;refresh();};
  projectFilter.onchange = $('material-type').onchange = $('material-pending').onchange = () => { page = 1; refresh(); };
  $('material-prev').onclick = () => { page--; refresh(); };
  $('material-next').onclick = () => { page++; refresh(); };
  preferredYears([], nowDate().slice(0, 4));
  return {
    setView,checkShare,
    async openLink(id) {
      const {record}=await api('materials/record/'+encodeURIComponent(id));
      showDetails(record);
    },
    async openTask(task) {
      if (task.source==='ocr'&&task.external_id) {
        $('detail-dialog').close();
        openRecognition(task.external_id.split(':',1)[0]);
        return;
      }
      const {record} = await api('materials/task/' + task.id);
      if (!$('detail-dialog').open || $('detail-dialog').dataset.taskId !== task.id) return;
      $('detail-dialog').close();
      if (record) showDetails(record, task);
      else openEditor(null, task);
    },
    reset() {
      const owner=account();
      if (androidInbox&&owner) void nativeRequest('inbox-share',{operation:'logout',owner}).catch(()=>{});
      shareRevision++;
      promptedShare=null;
      $('inbox-share-pending').hidden=true;
      inboxBadge(0);
      if (inboxDialog.open) inboxDialog.close();
      setView(null);
      savedViews.clear();
      expand('material-upload-toggle','material-upload-content',false);
      editorRevision++;
      record = null;
      page = 1;
      $('material-list').replaceChildren();
      $('material-existing').replaceChildren();
      $('material-count').textContent = '';
      $('materials-error').textContent = '';
      $('material-export').hidden = true;
      baseRequest++;
      for (const id of ['material-base-sync','material-base-status','material-base-bind','material-base-open','material-base-revoke']) $(id).hidden=true;
      $('material-resume').hidden = true;
      background.hidden = true;
      deviceUpload.hidden = true;
      delete deviceUpload.dataset.batch;
      clearTimeout(deviceTimer);
      deviceRevision++;
      $('material-device-files').replaceChildren();
      $('material-device-details').open=false;
      updateUploadCenter();
      $('material-capacity-status').hidden = true;
      $('material-capacity-status').textContent = '';
      loadedQuery = null;
      monthFilter.value='';
      $('material-type').value='';
      viewOverview(true);
      overview.replaceChildren();
      resetAnnual();
      clearReview();
      clearRecognition();
      clearSpeech();
      currentDetail = null;
      $('material-detail-body').replaceChildren();
      $('material-preview-body').replaceChildren();
      $('material-search').value = '';
      $('material-pending').checked = false;
      $('material-projects').replaceChildren();
      taskSelect.replaceChildren(option('暂不关联', ''));
      projectFilter.replaceChildren(option('所有项目', ''));
      form.reset();
      preferredYears([], nowDate().slice(0, 4));
    }
  };
}
