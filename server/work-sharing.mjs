import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { date, fail, today } from './store.mjs';

const expiresAfter = 24 * 60 * 60 * 1000;
const hashCode = code => createHash('sha256').update(code).digest('hex');

export function installWorkSharing(app, db, publicUrl) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS work_partners (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      guest_id TEXT REFERENCES users(id) ON DELETE CASCADE,
      code_hash TEXT UNIQUE,
      expires_at INTEGER NOT NULL,
      accepted_at INTEGER,
      CHECK (owner_id <> guest_id)
    );
    CREATE INDEX IF NOT EXISTS work_partners_owner ON work_partners(owner_id);
    CREATE INDEX IF NOT EXISTS work_partners_guest ON work_partners(guest_id);
    CREATE UNIQUE INDEX IF NOT EXISTS work_partners_one_pair
      ON work_partners(min(owner_id,guest_id),max(owner_id,guest_id)) WHERE guest_id IS NOT NULL;
  `);
  const columns=new Set(db.prepare('PRAGMA table_info(work_partners)').all().map(column=>column.name));
  for (const name of ['since_event','owner_seen','guest_seen','owner_mute','guest_mute']) {
    if (!columns.has(name)) db.exec('ALTER TABLE work_partners ADD COLUMN '+name+' INTEGER NOT NULL DEFAULT 0');
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS work_partner_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      source TEXT NOT NULL,
      record_id TEXT NOT NULL,
      action TEXT NOT NULL,
      at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS work_partner_events_user ON work_partner_events(user_id,id DESC);
  `);
  db.exec(`DROP TRIGGER IF EXISTS work_partner_event_material_records_INSERT;
    DROP TRIGGER IF EXISTS work_partner_event_material_records_UPDATE;
    DROP TRIGGER IF EXISTS work_partner_event_material_records_DELETE`);
  const time="CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)";
  for (const [table,source,operation,alias,action,condition] of [
    ['tasks','task','INSERT','NEW',"'created'","NEW.status<>'deleted'"],
    ['tasks','task','UPDATE','NEW',`CASE WHEN NEW.status='deleted' THEN 'removed'
      WHEN NEW.status='archived' AND OLD.status<>'archived' THEN 'archived'
      WHEN NEW.status='active' AND OLD.status='archived' THEN 'restored'
      WHEN NEW.kind='report' AND OLD.kind<>'report' THEN 'report' ELSE 'updated' END`,
      `OLD.status<>'deleted' AND (NEW.status<>OLD.status OR NEW.kind<>OLD.kind OR NEW.title<>OLD.title
        OR NEW.notes<>OLD.notes OR NEW.planned_date<>OLD.planned_date)`],
    ['material_records','material','INSERT','NEW',"'created'",'NEW.inbox=0'],
    ['material_records','material','UPDATE','NEW',"CASE WHEN OLD.inbox=1 THEN 'created' ELSE 'updated' END",
      'NEW.inbox=0 AND (OLD.inbox=1 OR NEW.title<>OLD.title OR NEW.project<>OLD.project OR NEW.outcome<>OLD.outcome OR NEW.occurred<>OLD.occurred)'],
    ['material_records','material','DELETE','OLD',"'removed'",'OLD.inbox=0']
  ]) {
    db.exec(`CREATE TRIGGER IF NOT EXISTS work_partner_event_${table}_${operation}
      AFTER ${operation} ON ${table} WHEN (${condition}) AND EXISTS (
        SELECT 1 FROM work_partners WHERE accepted_at IS NOT NULL
        AND (owner_id=${alias}.user_id OR guest_id=${alias}.user_id)
      ) BEGIN
        INSERT INTO work_partner_events(user_id,source,record_id,action,at)
        VALUES(${alias}.user_id,'${source}',${alias}.id,${action},${time});
      END;`);
  }

  const byId = db.prepare('SELECT * FROM work_partners WHERE id=?');
  const prune = db.prepare('DELETE FROM work_partners WHERE accepted_at IS NULL AND expires_at<=?');
  const ownedRows = db.prepare(`SELECT p.id,p.accepted_at,p.expires_at,
    p.owner_id=? AS outgoing,u.username,u.display_name,
    CASE WHEN p.owner_id=? THEN p.owner_mute ELSE p.guest_mute END AS muted
    FROM work_partners p LEFT JOIN users u ON u.id=CASE WHEN p.owner_id=? THEN p.guest_id ELSE p.owner_id END
    WHERE p.owner_id=? OR p.guest_id=? ORDER BY p.accepted_at DESC,p.expires_at DESC`);
  const count = db.prepare(`SELECT count(*) AS total FROM work_partners
    WHERE (owner_id=? OR guest_id=?) AND guest_id IS NOT NULL`);
  const pair = db.prepare(`SELECT id FROM work_partners
    WHERE (owner_id=? AND guest_id=?) OR (owner_id=? AND guest_id=?)`);
  const attempts = new Map();

  function own(id, user) {
    prune.run(Date.now());
    const row = byId.get(id);
    if (!row || (row.owner_id !== user && row.guest_id !== user)) fail(404, '亲密号绑定不存在');
    return row;
  }

  app.get('/api/work-partners', (req,res) => {
    const user = req.user.id;
    prune.run(Date.now());
    res.json({links:ownedRows.all(user,user,user,user,user).map(row=>({...row,outgoing:Boolean(row.outgoing),muted:Boolean(row.muted)}))});
  });

  function activePartner(id,user) {
    const row=own(id,user);
    if (!row.accepted_at) fail(404,'亲密号绑定尚未确认');
    return row;
  }
  const latest=db.prepare('SELECT coalesce(max(id),0) AS id FROM work_partner_events');
  const partnerSummaries=db.prepare(`SELECT p.id,u.id AS other,u.username,u.display_name,p.since_event,
    CASE WHEN p.owner_id=? THEN p.owner_seen ELSE p.guest_seen END AS seen,
    CASE WHEN p.owner_id=? THEN p.owner_mute ELSE p.guest_mute END AS muted
    FROM work_partners p JOIN users u ON u.id=CASE WHEN p.owner_id=? THEN p.guest_id ELSE p.owner_id END
    WHERE (p.owner_id=? OR p.guest_id=?) AND p.accepted_at IS NOT NULL
    ORDER BY p.accepted_at,p.id`);
  const unread=db.prepare('SELECT count(*) AS unread,coalesce(max(id),0) AS latest FROM work_partner_events WHERE user_id=? AND id>?');
  const updates=db.prepare(`SELECT e.id,e.source,e.action,e.at,
    CASE WHEN e.action='removed' THEN NULL WHEN e.source='task' THEN t.title ELSE m.title END AS title
    FROM work_partner_events e
    LEFT JOIN tasks t ON e.source='task' AND t.id=e.record_id AND t.user_id=e.user_id AND t.status<>'deleted'
    LEFT JOIN material_records m ON e.source='material' AND m.id=e.record_id AND m.user_id=e.user_id AND m.inbox=0
    WHERE e.user_id=? AND e.id>? ORDER BY e.id DESC LIMIT 12`);
  const latestTasks=db.prepare(`SELECT title,notes,planned_date AS date,kind,status
    FROM tasks WHERE user_id=? AND status IN ('active','archived')
    ORDER BY updated_at DESC,id LIMIT 4`);
  const latestMaterials=db.prepare(`SELECT title,project,outcome,occurred AS date
    FROM material_records WHERE user_id=? AND inbox=0 ORDER BY updated_at DESC,id LIMIT 3`);

  const pendingCount=db.prepare('SELECT count(*) AS count FROM work_partners WHERE owner_id=? AND guest_id IS NOT NULL AND accepted_at IS NULL AND expires_at>?');
  app.get('/api/work-partners/notice',(req,res)=>{
    const user=req.user.id;
    let event=null;
    for (const link of partnerSummaries.all(user,user,user,user,user)) {
      if (link.muted) continue;
      const {latest}=unread.get(link.other,link.seen);
      if (latest>(event?.id??0)) event={id:latest,partner:link.id};
    }
    res.json({event,pending:pendingCount.get(user,Date.now()).count});
  });

  function sharedSource(source, id, user) {
    return source==='task'
      ? db.prepare("SELECT title,notes,planned_date AS date,kind,status FROM tasks WHERE id=? AND user_id=? AND status<>'deleted'").get(id,user)
      : db.prepare('SELECT title,project,outcome,occurred AS date FROM material_records WHERE id=? AND user_id=? AND inbox=0').get(id,user);
  }
  app.get('/api/work-partners/:id/source/:source/:record',(req,res)=>{
    const link=activePartner(req.params.id,req.user.id);
    const source=req.params.source;
    if (!['task','material'].includes(source)) fail(404,'找不到共享记录');
    const other=link.owner_id===req.user.id?link.guest_id:link.owner_id;
    const item=sharedSource(source,req.params.record,other);
    if (!item) fail(404,'找不到共享记录');
    res.json({item});
  });

  app.get('/api/work-partners/:id/updates/:event',(req,res)=>{
    const user=req.user.id;
    const link=activePartner(req.params.id,user);
    const other=link.owner_id===user?link.guest_id:link.owner_id;
    const eventId=Number(req.params.event);
    if (!/^[1-9]\d{0,15}$/.test(req.params.event)||!Number.isSafeInteger(eventId)) fail(404,'找不到这个更新');
    const event=db.prepare('SELECT source,record_id,action,at FROM work_partner_events WHERE user_id=? AND id=? AND id>?')
      .get(other,eventId,link.since_event);
    if (!event) fail(404,'找不到这个更新');
    res.json({source:event.source,action:event.action,at:event.at,item:sharedSource(event.source,event.record_id,other)??null});
  });

  app.get('/api/work-partners/home',(req,res)=>{
    const user=req.user.id;
    const summaries=partnerSummaries.all(user,user,user,user,user).map(row=>{
      const state=unread.get(row.other,row.seen);
      return {...row,...state};
    });
    const selected=summaries.find(row=>row.id===req.query.partner)
      ?? summaries.find(row=>row.unread>0) ?? summaries[0];
    const preview=selected ? {
      id:selected.id,through:selected.latest||selected.seen,
      updates:updates.all(selected.other,selected.since_event).map(event=>({...event,unread:event.id>selected.seen})),
      tasks:latestTasks.all(selected.other),materials:latestMaterials.all(selected.other)
    } : null;
    const pending=pendingCount.get(user,Date.now()).count;
    res.json({
      partners:summaries.map(({id,username,display_name,unread,latest,muted})=>({id,username,display_name,unread,latest,muted:Boolean(muted)})),
      preview,pending
    });
  });

  app.post('/api/work-partners/:id/notice-settings',(req,res)=>{
    const user=req.user.id;
    const link=activePartner(req.params.id,user);
    if (typeof req.body.muted!=='boolean') fail(400,'提醒设置无效');
    const column=link.owner_id===user?'owner_mute':'guest_mute';
    db.prepare(`UPDATE work_partners SET ${column}=? WHERE id=?`).run(req.body.muted?1:0,link.id);
    res.json({muted:req.body.muted});
  });

  app.post('/api/work-partners/:id/read',(req,res)=>{
    const user=req.user.id;
    const row=activePartner(req.params.id,user);
    const owner=row.owner_id===user;
    const other=owner?row.guest_id:row.owner_id;
    const through=req.body.through;
    const column=owner?'owner_seen':'guest_seen';
    if (!Number.isSafeInteger(through) || through<row.since_event ||
      through>Math.max(row.since_event,unread.get(other,row.since_event).latest)) fail(400,'更新位置无效，请刷新后重试');
    db.prepare(`UPDATE work_partners SET ${column}=max(${column},?) WHERE id=?`).run(through,row.id);
    res.json({ok:true});
  });

  app.post('/api/work-partners/invite', (req,res) => {
    const user = req.user.id;
    const now = Date.now();
    prune.run(now);
    if (count.get(user,user).total >= 20) fail(409,'请先处理已有的绑定或申请');
    const existing = db.prepare('SELECT id FROM work_partners WHERE owner_id=? AND guest_id IS NULL').get(user);
    const code = randomBytes(12).toString('base64url');
    const expiresAt = now + expiresAfter;
    if (existing) {
      db.prepare('UPDATE work_partners SET code_hash=?,expires_at=? WHERE id=?').run(hashCode(code),expiresAt,existing.id);
    } else {
      db.prepare('INSERT INTO work_partners(id,owner_id,code_hash,expires_at) VALUES(?,?,?,?)')
        .run(randomUUID(),user,hashCode(code),expiresAt);
    }
    res.status(201).json({code,expiresAt});
  });

  app.post('/api/work-partners/join', (req,res) => {
    const user = req.user.id;
    const now = Date.now();
    for (const [key,entry] of attempts) if (entry.until <= now) attempts.delete(key);
    const attempt = attempts.get(user) ?? {count:0,until:now+15*60*1000};
    if (++attempt.count > 15) fail(429,'尝试次数过多，请稍后再试');
    attempts.set(user,attempt);
    const code = typeof req.body.code === 'string' ? req.body.code.trim() : '';
    if (!/^[a-zA-Z0-9_-]{16}$/.test(code)) fail(400,'请输入完整的邀请码');
    prune.run(now);
    const invite = db.prepare('SELECT * FROM work_partners WHERE code_hash=? AND guest_id IS NULL').get(hashCode(code));
    if (!invite) fail(404,'邀请码已失效或已被使用');
    if (invite.owner_id === user) fail(409,'请让对方在自己的账号里填写邀请码');
    if (count.get(user,user).total >= 20 || count.get(invite.owner_id,invite.owner_id).total >= 20) fail(409,'请先处理已有的绑定或申请');
    if (pair.get(user,invite.owner_id,invite.owner_id,user)) fail(409,'你们已经绑定或有待确认的申请');
    db.prepare('UPDATE work_partners SET guest_id=?,code_hash=NULL,expires_at=? WHERE id=?')
      .run(user,now+expiresAfter,invite.id);
    res.json({ok:true});
  });

  app.post('/api/work-partners/:id/approve', (req,res) => {
    const row = own(req.params.id,req.user.id);
    if (row.owner_id !== req.user.id || !row.guest_id) fail(409,'只有发起人可以确认对方的申请');
    if (!row.accepted_at) {
      const baseline=latest.get().id;
      db.prepare(`UPDATE work_partners SET accepted_at=?,since_event=?,owner_seen=?,guest_seen=? WHERE id=?`)
        .run(Date.now(),baseline,baseline,baseline,row.id);
    }
    res.json({ok:true});
  });

  app.delete('/api/work-partners/:id', (req,res) => {
    const row = own(req.params.id,req.user.id);
    db.prepare('DELETE FROM work_partners WHERE id=?').run(row.id);
    res.json({ok:true});
  });

  const dashboardRows=`WITH range(start,end,owner) AS (VALUES(?,?,?)), scoped AS (
    SELECT t.id,t.title,t.notes,t.planned_date AS date,t.kind,t.status,t.updated_at,
      CASE WHEN t.kind='report' THEN 'report' ELSE 'todo' END AS item_type,NULL AS project,NULL AS outcome
      FROM tasks t,range r WHERE t.user_id=r.owner AND t.status='active' AND t.planned_date BETWEEN r.start AND r.end
    UNION ALL
    SELECT t.id,t.title,t.notes,date(t.archived_at,'+8 hours'),t.kind,t.status,t.updated_at,'archived',NULL,NULL
      FROM tasks t,range r WHERE t.user_id=r.owner AND t.status='archived'
      AND t.archived_at >= strftime('%Y-%m-%dT%H:%M:%fZ',r.start,'-8 hours')
      AND t.archived_at < strftime('%Y-%m-%dT%H:%M:%fZ',r.end,'+16 hours')
    UNION ALL
    SELECT m.id,m.title,NULL,m.occurred,NULL,NULL,m.updated_at,'materials',m.project,m.outcome
      FROM material_records m,range r WHERE m.user_id=r.owner AND m.inbox=0 AND m.occurred BETWEEN r.start AND r.end
  )`;
  const boardTotals=db.prepare(dashboardRows+' SELECT item_type,count(*) AS count FROM scoped GROUP BY item_type');
  const boardProjects=db.prepare(dashboardRows+` SELECT project,count(*) AS count FROM scoped WHERE item_type='materials'
    GROUP BY project ORDER BY count DESC,project`);
  const boardTrend=db.prepare(dashboardRows+` SELECT CASE ? WHEN 'week' THEN date(date,'-6 days','weekday 1') WHEN 'month' THEN substr(date,1,7) ELSE date END AS label,
    sum(item_type='archived') AS archived,sum(item_type='materials') AS materials
    FROM scoped WHERE item_type IN ('archived','materials') GROUP BY label ORDER BY label`);
  const boardFilter=` WHERE (?='all' OR item_type=?) AND (? IS NULL OR project=?)
    AND (?='' OR instr(lower(title||' '||coalesce(notes,outcome,'')||' '||coalesce(project,'')),lower(?))>0)`;
  const boardDetails=db.prepare(dashboardRows+
    ' SELECT title,notes,date,kind,status,item_type,project,outcome FROM scoped'+boardFilter+
    ' ORDER BY date DESC,updated_at DESC,id LIMIT 31 OFFSET ?');
  const boardCount=db.prepare(dashboardRows+' SELECT count(*) AS total FROM scoped'+boardFilter);

  const reportRows=db.prepare(dashboardRows+`
    SELECT id,title,notes,date,item_type,project,outcome,total FROM (
      SELECT scoped.*,row_number() OVER (PARTITION BY item_type ORDER BY date DESC,updated_at DESC,id) AS rank,
        count(*) OVER (PARTITION BY item_type) AS total
      FROM scoped
      WHERE (? IS NULL OR project=? OR (item_type<>'materials' AND EXISTS (
        SELECT 1 FROM material_records WHERE user_id=? AND inbox=0 AND task_id=scoped.id AND project=?
      )))
    ) WHERE rank<=20 ORDER BY item_type,date DESC,rank`);
  const plainText=(value,limit)=>String(value??'').replace(/\s+/g,' ').trim().slice(0,limit);
  function report(req,res,owner,partnerId=null) {
    const {kind='report',project=null}=req.query;
    const from=date(req.query.from),to=date(req.query.to);
    if (from>to||!['week','month','report'].includes(kind)||project!==null&&(typeof project!=='string'||project.length>80))
      fail(400,'汇报范围无效');
    const rows=reportRows.all(from,to,owner,project,project,owner,project);
    const heading={week:'工作周报',month:'工作月报',report:'工作汇报'}[kind];
    const scope=project===null?'全部项目':plainText(project,80)||'待整理';
    const text=[heading,from+' 至 '+to,'范围  '+scope];
    for (const [index,type,label] of [[1,'archived','已完成'],[2,'report','待汇报'],[3,'todo','待跟进'],[4,'materials','资料与成果']]) {
      const items=rows.filter(row=>row.item_type===type);
      text.push('',index+'. '+label+'（'+(items[0]?.total??0)+'）');
      if (!items.length) text.push('无记录');
      for (const row of items) {
        const note=plainText(row.notes??row.outcome,140);
        const label=plainText(row.title,200);
        text.push('- '+row.date+'  '+label+(note?'｜'+note:''));
        if (publicUrl) {
          const url=new URL(publicUrl);
          if (partnerId) url.searchParams.set('partner_source',partnerId+':'+(type==='materials'?'material':'task')+':'+row.id);
          else url.searchParams.set(type==='materials'?'material':'task',row.id);
          text.push('  出处  '+url.href);
        }
      }
      if ((items[0]?.total??0)>items.length) text.push('另有 '+(items[0].total-items.length)+' 条，可在工作簿中查看');
    }
    res.json({title:heading,text:text.join('\n')});
  }
  app.get('/api/work-report',(req,res)=>report(req,res,req.user.id));
  app.get('/api/work-partners/:id/report',(req,res)=>{
    const link=activePartner(req.params.id,req.user.id);
    const owner=link.owner_id===req.user.id?link.guest_id:link.owner_id;
    report(req,res,owner,link.id);
  });

  app.get('/api/work-partners/:id/dashboard',(req,res)=>{
    const user=req.user.id;
    const row=activePartner(req.params.id,user);
    const other=row.owner_id===user?row.guest_id:row.owner_id;
    const from=date(req.query.from??today().slice(0,7)+'-01'),to=date(req.query.to??today());
    if (from>to) fail(400,'开始日期不能晚于结束日期');
    const {type='all',page='1',q='',project=null}=req.query;
    if (!['all','todo','report','archived','materials'].includes(type)) fail(400,'工作内容类型无效');
    if (typeof page!=='string'||!/^[1-9]\d{0,5}$/.test(page)) fail(400,'页码无效');
    if (typeof q!=='string'||q.length>100||project!==null&&(typeof project!=='string'||project.length>80||type!=='materials')) fail(400,'筛选条件无效');
    const args=[from,to,other];
    const keyword=q.trim();
    const filters=[...args,type,type,project,project,keyword,keyword];
    const rows=boardDetails.all(...filters,(Number(page)-1)*30);
    if (page!=='1') return res.json({rows:rows.slice(0,30),hasMore:rows.length>30});
    const days=(Date.parse(to)-Date.parse(from))/86400000+1;
    const cadence=days<=31?'day':days<=180?'week':'month';
    const totals={todo:0,report:0,archived:0,materials:0};
    for (const value of boardTotals.all(...args)) totals[value.item_type]=value.count;
    res.json({rows:rows.slice(0,30),hasMore:rows.length>30,totals,total:boardCount.get(...filters).total,
      projects:boardProjects.all(...args),cadence,trend:boardTrend.all(...args,cadence)});
  });

  app.get('/api/work-partners/:id/work', (req,res) => {
    const row = activePartner(req.params.id,req.user.id);
    const other = row.owner_id === req.user.id ? row.guest_id : row.owner_id;
    const {type='tasks',page='1'} = req.query;
    if (!['tasks','materials'].includes(type)) fail(400,'工作内容类型无效');
    if (typeof page !== 'string' || !/^[1-9]\d{0,5}$/.test(page)) fail(400,'页码无效');
    const from = date(req.query.from ?? today().slice(0,7)+'-01'), to = date(req.query.to ?? today());
    if (from > to) fail(400,'开始日期不能晚于结束日期');
    const offset = (Number(page)-1)*30;
    const rows = type === 'tasks'
      ? db.prepare(`SELECT title,notes,planned_date AS date,kind,status FROM tasks
          WHERE user_id=? AND status IN ('active','archived') AND planned_date BETWEEN ? AND ?
          ORDER BY planned_date DESC,created_at DESC,id LIMIT 31 OFFSET ?`).all(other,from,to,offset)
      : db.prepare(`SELECT title,project,outcome,occurred AS date FROM material_records
          WHERE user_id=? AND inbox=0 AND occurred BETWEEN ? AND ?
          ORDER BY occurred DESC,updated_at DESC,id LIMIT 31 OFFSET ?`).all(other,from,to,offset);
    res.json({rows:rows.slice(0,30),hasMore:rows.length>30});
  });
}
