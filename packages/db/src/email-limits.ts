import { createHash } from 'node:crypto';
import { HttpError } from '@evumi/shared';
import type { ControlDatabase } from './index';
import { isInstanceAdmin } from './admin';

export type EmailLimitSettings = {
  enabled: boolean; dailyLimit: number; resetTimezone: 'UTC';
  /** Non-archived email notification channels each team may keep; 0 disables email channels. */
  teamEmailChannels: number;
  /** Notification emails each team may send per UTC day, across all its email channels. */
  teamDailyNotificationEmails: number;
};
export const EMAIL_DAILY_LIMIT_MESSAGE = 'Daily email limit reached for this recipient. Please try again after 00:00 UTC.';
export function emailLimitSettings(db: ControlDatabase): EmailLimitSettings {
  const row = db.sqlite.query<{enabled:number; dailyLimit:number; teamEmailChannels:number; teamDailyNotificationEmails:number},[]>(
    'SELECT enabled,daily_limit dailyLimit,team_email_channels teamEmailChannels,team_daily_notification_emails teamDailyNotificationEmails FROM email_delivery_settings WHERE id=1').get()!;
  return { enabled: !!row.enabled, dailyLimit: row.dailyLimit, resetTimezone: 'UTC',
    teamEmailChannels: row.teamEmailChannels, teamDailyNotificationEmails: row.teamDailyNotificationEmails };
}
export function adminEmailLimitSettings(db: ControlDatabase, userId: string) {
  if (!isInstanceAdmin(db, userId)) throw new HttpError(403, '需要平台管理员权限');
  return emailLimitSettings(db);
}
export function saveEmailLimitSettings(db: ControlDatabase, userId: string, input: unknown) {
  const current = adminEmailLimitSettings(db, userId);
  const value = input as Partial<EmailLimitSettings> | null;
  if (!value || typeof value.enabled !== 'boolean' || !Number.isInteger(value.dailyLimit) || value.dailyLimit! < 1 || value.dailyLimit! > 1000)
    throw new HttpError(400, 'Daily email limit must be a whole number between 1 and 1000.');
  // Notification limits are optional so older clients keep the current values.
  const channels = value.teamEmailChannels ?? current.teamEmailChannels,
    daily = value.teamDailyNotificationEmails ?? current.teamDailyNotificationEmails;
  if (!Number.isInteger(channels) || channels < 0 || channels > 100)
    throw new HttpError(400, 'Email channels per team must be a whole number between 0 and 100.');
  if (!Number.isInteger(daily) || daily < 0 || daily > 10000)
    throw new HttpError(400, 'Notification emails per team per day must be a whole number between 0 and 10000.');
  db.sqlite.query('UPDATE email_delivery_settings SET enabled=?,daily_limit=?,team_email_channels=?,team_daily_notification_emails=?,updated_at=? WHERE id=1')
    .run(Number(value.enabled), value.dailyLimit!, channels, daily, Date.now());
  return emailLimitSettings(db);
}
function recipientKey(email: string) {
  // Match Better Auth email normalization; do not merge distinct +tag addresses.
  return createHash('sha256').update(email.trim().toLowerCase()).digest('hex');
}
export function checkEmailQuota(db: ControlDatabase, email: string, now = Date.now()) {
  const settings = emailLimitSettings(db);
  const row = db.sqlite.query<{attempts:number},[string,string]>(
    'SELECT attempts FROM email_daily_usage WHERE recipient_hash=? AND day=?').get(recipientKey(email), new Date(now).toISOString().slice(0,10));
  if (settings.enabled && (row?.attempts || 0) >= settings.dailyLimit) throw new HttpError(429, EMAIL_DAILY_LIMIT_MESSAGE);
}
export function consumeEmailQuota(db: ControlDatabase, email: string, now = Date.now()) {
  // IMMEDIATE serializes the policy read and reservation across rolling app slots.
  // Reserve before calling the provider: a timeout may already have delivered mail.
  db.sqlite.transaction(() => {
    checkEmailQuota(db, email, now);
    const day = new Date(now).toISOString().slice(0,10);
    db.sqlite.query(`INSERT INTO email_daily_usage(recipient_hash,day,attempts) VALUES (?,?,1)
      ON CONFLICT(recipient_hash,day) DO UPDATE SET attempts=attempts+1`).run(recipientKey(email), day);
    db.sqlite.query('DELETE FROM email_daily_usage WHERE day<?').run(new Date(now-30*86400000).toISOString().slice(0,10));
  }).immediate();
}
