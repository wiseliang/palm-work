export function setupMaterials({api, notify, nowDate, openDialog, account}) {
  const $ = id => document.getElementById(id);
  const library = $('materials-workspace');
  const dialog = $('material-dialog');
  const form = $('material-form');
  const projectFilter = $('material-project-filter');
  const yearFilter = $('material-year');
  const taskSelect = $('material-task');
  const picker = $('material-files');
  const representative = $('material-cover');
  const error = form.querySelector('.form-error');
  let record, page = 1, revision = 0, editorRevision = 0;

  const fileURL = (id, preview = false) =>
    'api/materials/files/' + encodeURIComponent(id) + (preview ? '?preview=1' : '');
  const isImage = file => /\.(jpe?g|png|webp|gif)$/i.test(file.name);
  const option = (label, value) => new Option(label, value);
  const fileSizeLabel = file => file.size < 1024 ** 2
    ? Math.max(1, Math.round(file.size / 1024)) + ' KB'
    : (file.size / 1024 ** 2).toFixed(1) + ' MB';

  function setView(active) {
    $('work-workspace').hidden = active;
    library.hidden = !active;
    $('archive-button').hidden = active;
    $('export-button').hidden = active;
    $('nav-work').setAttribute('aria-current', active ? 'false' : 'page');
    $('nav-materials').setAttribute('aria-current', active ? 'page' : 'false');
    if (active) refresh();
    else revision++;
  }

  function filters() {
    return new URLSearchParams({
      year: yearFilter.value || nowDate().slice(0, 4), project: projectFilter.value,
      q: $('material-search').value.trim(), pending: $('material-pending').checked ? '1' : '',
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
  function renderRecord(item) {
    const button = node('button', '', 'material-record');
    button.type = 'button';
    const cover = item.files.find(file => file.id === item.representative && file.preview);
    if (cover) {
      const image = node('img', '', 'material-cover');
      image.src = fileURL(cover.id, true);
      image.alt = '';
      image.loading = 'lazy';
      image.addEventListener('error', () => image.remove(), {once: true});
      button.append(image);
    }
    const summary = node('div', '', 'material-record-body');
    summary.append(
      node('span', item.occurred + ' · ' + (item.project || '待整理'), 'material-meta'),
      node('strong', item.title),
    );
    if (item.outcome) summary.append(node('span', item.outcome, 'material-excerpt'));
    const details = [item.files.length + ' 份附件'];
    if (item.task_id) details.push('已关联事项');
    summary.append(node('span', details.join(' · '), 'material-meta'));
    button.append(summary);
    button.onclick = () => openEditor(item);
    return button;
  }
  async function refresh() {
    const request = ++revision;
    const query = filters();
    $('materials-error').textContent = '';
    $('material-export').hidden = true;
    $('material-count').textContent = '正在读取资料…';
    $('material-list').replaceChildren();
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
      if (!response.total) {
        $('material-list').append(node('div', '这里还没有资料。可新增一条，或切换筛选条件。', 'material-empty'));
        return;
      }
      $('material-list').append(...response.records.map(renderRecord));
      query.set('account', account());
      $('material-export').href = 'api/materials/export?' + query;
      $('material-export').hidden = false;
      const last = Math.ceil(response.total / 50);
      $('material-pages').hidden = last < 2;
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
    [...picker.files].forEach((file, index) => {
      if (isImage(file)) choices.push(option(file.name, 'new:' + index));
    });
    representative.replaceChildren(...choices);
    representative.value = choices.some(choice => choice.value === prior) ? prior : '';
    $('material-cover-field').hidden = choices.length === 1;
  }
  function showFiles() {
    const list = $('material-existing');
    list.replaceChildren();
    for (const file of record?.files ?? []) {
      const item = node('li');
      const download = node('a', file.name + ' · ' + fileSizeLabel(file));
      download.href = fileURL(file.id);
      download.download = file.name;
      const remove = node('button', '移除', 'quiet danger');
      remove.type = 'button';
      remove.onclick = async () => {
        if (!confirm('移除附件「' + file.name + '」？')) return;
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
      item.append(download, remove);
      list.append(item);
    }
    selectCover();
  }
  function openEditor(item = null, task = null) {
    const request = ++editorRevision;
    const owner = account();
    record = item;
    form.reset();
    error.textContent = '';
    $('material-dialog-title').textContent = item ? '编辑资料' : '新增资料';
    $('material-title').value = item?.title ?? task?.title?.slice(0, 160) ?? '';
    $('material-date').value = item?.occurred ?? (task?.completed_at
      ? new Intl.DateTimeFormat('en-CA', {timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit'}).format(new Date(task.completed_at))
      : nowDate());
    $('material-project').value = item?.project ?? '';
    $('material-outcome').value = item?.outcome ?? '';
    $('material-delete').hidden = !item;
    const selected = item?.task_id ?? task?.id ?? '';
    taskSelect.replaceChildren(option('暂不关联', ''));
    if (selected) taskSelect.append(option(task?.title ?? '已关联工作事项', selected));
    taskSelect.value = selected;
    showFiles();
    openDialog('#material-dialog');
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
    const files = [...picker.files];
    const size = files.reduce((sum, file) => sum + file.size, 0);
    if (files.length > 10 || files.some(file => file.size > 25 * 1024 ** 2 || !file.size) || size > 75 * 1024 ** 2) {
      error.textContent = '请检查文件数量和大小。每次最多 10 份，单份 25 MB，合计 75 MB。';
      return;
    }
    const body = new FormData();
    body.append('metadata', JSON.stringify({
      title: $('material-title').value.trim(), occurred: $('material-date').value,
      project: $('material-project').value.trim(), outcome: $('material-outcome').value.trim(),
      task_id: taskSelect.value, representative: representative.value, version: record?.version
    }));
    for (const file of files) body.append('files', file);
    const button = $('material-save');
    button.disabled = true;
    button.textContent = '正在保存…';
    try {
      const data = await api('materials/' + (record ? record.id + '/' : '') + 'upload', {method: 'POST', body});
      if (request !== editorRevision || !dialog.open) return;
      dialog.close();
      notify('资料已保存到服务器');
      if (!library.hidden) {
        preferredYears([...yearFilter.options].map(entry => entry.value), data.record.occurred.slice(0, 4));
        projectFilter.value = '';
        $('material-search').value = '';
        $('material-pending').checked = false;
        page = 1;
        refresh();
      }
    } catch (err) { if (request === editorRevision) error.textContent = err.message; }
    finally { button.disabled = false; button.textContent = '保存资料'; }
  };
  $('material-delete').onclick = async () => {
    if (!record || !confirm('删除这条资料及其附件？关联的工作事项会保留。')) return;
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
    editorRevision++;
    record = null;
    form.reset();
    $('material-existing').replaceChildren();
  });
  picker.onchange = selectCover;
  $('material-add').onclick = () => openEditor();
  $('nav-work').onclick = () => setView(false);
  $('nav-materials').onclick = () => setView(true);
  $('material-filters').onsubmit = event => { event.preventDefault(); page = 1; refresh(); };
  yearFilter.onchange = () => { projectFilter.value = ''; page = 1; refresh(); };
  projectFilter.onchange = $('material-pending').onchange = () => { page = 1; refresh(); };
  $('material-prev').onclick = () => { page--; refresh(); };
  $('material-next').onclick = () => { page++; refresh(); };
  preferredYears([], nowDate().slice(0, 4));
  return {
    async openTask(task) {
      const {record} = await api('materials/task/' + task.id);
      if (!$('detail-dialog').open || $('detail-dialog').dataset.taskId !== task.id) return;
      $('detail-dialog').close();
      openEditor(record, task);
    },
    reset() {
      setView(false);
      editorRevision++;
      record = null;
      page = 1;
      $('material-list').replaceChildren();
      $('material-existing').replaceChildren();
      $('material-count').textContent = '';
      $('materials-error').textContent = '';
      $('material-export').removeAttribute('href');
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
