import { ControlDatabase } from '@evumi/db';
import { createAuth } from '@evumi/auth/server';
import { config, validTimezone } from '@evumi/shared';
const cfg = config();
const email = process.env.BOOTSTRAP_EMAIL, password = process.env.BOOTSTRAP_PASSWORD;
if (!email || !password || password.length < 12) throw new Error('Set BOOTSTRAP_EMAIL and BOOTSTRAP_PASSWORD (at least 12 characters)');
const db = new ControlDatabase(cfg.sqlitePath);
try {
  if (db.sqlite.query('SELECT 1 FROM user LIMIT 1').get()) throw new Error('Bootstrap only runs on an empty installation');
  const auth = createAuth(db, { ...cfg, allowSignup: true, sendOtp: null });
  const result = await auth.api.signUpEmail({ body: { email, password, name: process.env.BOOTSTRAP_NAME || 'Owner' } });
  db.sqlite.query('INSERT INTO instance_admins(user_id,granted_at) VALUES (?,?)').run(result.user.id, Date.now());
  const team = db.teams(result.user.id)[0] || db.createTeam(result.user.id, process.env.BOOTSTRAP_TEAM || '我的团队');
  db.sqlite.query('UPDATE teams SET name=? WHERE id=?').run(process.env.BOOTSTRAP_TEAM || '我的团队',team.id);
  const domain = process.env.BOOTSTRAP_DOMAIN;
  const site = domain ? db.createSite(result.user.id, team.id, domain, validTimezone(process.env.BOOTSTRAP_TIMEZONE || 'Asia/Shanghai')) : null;
  console.log(JSON.stringify({ userId: result.user.id, teamId: team.id, site }));
} finally { db.close(); }
