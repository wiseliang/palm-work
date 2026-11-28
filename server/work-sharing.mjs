import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { date, fail, today } from './store.mjs';

const expiresAfter = 24 * 60 * 60 * 1000;
const hashCode = code => createHash('sha256').update(code).digest('hex');

export function installWorkSharing(app, db) {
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
  const byId = db.prepare('SELECT * FROM work_partners WHERE id=?');
  const prune = db.prepare('DELETE FROM work_partners WHERE accepted_at IS NULL AND expires_at<=?');
  const ownedRows = db.prepare(`SELECT p.id,p.accepted_at,p.expires_at,
    p.owner_id=? AS outgoing,u.username,u.display_name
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
    res.json({links:ownedRows.all(user,user,user,user).map(row=>({...row,outgoing:Boolean(row.outgoing)}))});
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
    if (!row.accepted_at) db.prepare('UPDATE work_partners SET accepted_at=? WHERE id=?').run(Date.now(),row.id);
    res.json({ok:true});
  });

  app.delete('/api/work-partners/:id', (req,res) => {
    const row = own(req.params.id,req.user.id);
    db.prepare('DELETE FROM work_partners WHERE id=?').run(row.id);
    res.json({ok:true});
  });

  app.get('/api/work-partners/:id/work', (req,res) => {
    const row = own(req.params.id,req.user.id);
    if (!row.accepted_at) fail(404,'亲密号绑定尚未确认');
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
          WHERE user_id=? AND occurred BETWEEN ? AND ?
          ORDER BY occurred DESC,updated_at DESC,id LIMIT 31 OFFSET ?`).all(other,from,to,offset);
    res.json({rows:rows.slice(0,30),hasMore:rows.length>30});
  });
}
