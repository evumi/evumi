export type OtpMessage = { email: string; otp: string; type: string };
/** No codes, secrets or addresses beyond the recipient: the account owner only learns that a lockout happened. */
export type TwoFactorLockoutMessage = { email: string; lockedUntil: Date };
export type InvitationMessage = {
  email: string; team: string; inviter: string; role: string;
  url: string; expiresAt: Date;
};
const escape = (value: string) => value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
const heading = (value: string) => value.replace(/[\r\n]+/g, ' ').trim();
function layout(title: string, content: string) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0;background:#fafafa;color:#18181b;font-family:Arial,sans-serif;padding:32px 16px"><div style="max-width:480px;margin:0 auto;background:#fff;border:1px solid #e4e4e7;border-radius:12px;padding:32px"><p style="margin:0 0 28px;color:#4f46e5;font-size:18px;font-weight:700">Evumi</p><h1 style="font-size:22px;line-height:1.3;margin:0 0 20px">${escape(title)}</h1><div style="font-size:14px;line-height:1.7">${content}</div></div></body></html>`;
}
export function otpEmail(message: OtpMessage) {
  const purpose = message.type === 'forget-password'
    ? { title: 'Reset your password', subject: 'Reset your Evumi password', action: 'reset your Evumi password' }
    : message.type === 'email-verification'
    ? { title: 'Verify your email', subject: 'Verify your Evumi email', action: 'verify your email address' }
    : message.type === 'sign-up'
    ? { title: 'Create your Evumi account', subject: 'Create your Evumi account', action: 'verify your email and create your Evumi account' }
    : { title: 'Sign in to Evumi', subject: 'Your Evumi sign-in code', action: 'sign in to Evumi' };
  return {
    subject: purpose.subject,
    text: `Use this code to ${purpose.action}: ${message.otp}\n\nThis code expires in 10 minutes. Do not share it with anyone.\n\nIf you did not request this code, you can safely ignore this email.`,
    html: layout(purpose.title, `<p>Use the code below to ${purpose.action}.</p><div style="font-size:32px;font-weight:700;letter-spacing:8px;text-align:center;padding:18px;background:#f4f4f5;border-radius:8px">${escape(message.otp)}</div><p>This code expires in <strong>10 minutes</strong>. Do not share it with anyone.</p><p style="color:#71717a;font-size:12px;margin-top:28px">If you did not request this code, you can safely ignore this email.</p>`),
  };
}
export function invitationEmail(message: InvitationMessage) {
  const role = ({ owner: 'Owner', admin: 'Administrator', editor: 'Editor', viewer: 'Viewer', guest: 'Guest' } as Record<string, string>)[message.role] || 'Member';
  const inviter = message.inviter.trim() || 'A team administrator';
  const expires = message.expiresAt.toUTCString();
  return {
    subject: `You're invited to join ${heading(message.team)} on Evumi`,
    text: `${inviter} invited you to join ${message.team} on Evumi as ${role}.\n\nAccept invitation: ${message.url}\n\nSign in or create an account with ${message.email}, then accept the invitation. Opening the link does not join the team automatically.\n\nThis invitation expires at ${expires} (48 hours after it was sent).\n\nIf you were not expecting this invitation, you can ignore this email.`,
    html: layout('You\'re invited to a team', `<p><strong>${escape(inviter)}</strong> invited you to join <strong>${escape(message.team)}</strong> on Evumi.</p><p>Your role: <strong>${role}</strong></p><p style="margin:28px 0"><a href="${escape(message.url)}" style="display:inline-block;background:#4f46e5;color:#fff;text-decoration:none;padding:12px 20px;border-radius:8px;font-weight:600">Accept invitation</a></p><p>Sign in or create an account with <strong>${escape(message.email)}</strong>, then accept the invitation. Opening the link does not join the team automatically.</p><p>This invitation expires at <strong>${escape(expires)}</strong> (48 hours after it was sent).</p><p style="font-size:12px;color:#71717a;word-break:break-all">If the button does not work, open this link:<br><a href="${escape(message.url)}">${escape(message.url)}</a></p><p style="color:#71717a;font-size:12px;margin-top:28px">If you were not expecting this invitation, you can ignore this email.</p>`),
  };
}
export function twoFactorLockoutEmail(message: TwoFactorLockoutMessage) {
  const until = message.lockedUntil.toUTCString();
  return {
    subject: 'Failed two-factor sign-in attempts on your Evumi account',
    text: `Someone entered the correct password or email sign-in code for your Evumi account, then entered too many incorrect two-factor codes.\n\nSign-in with two-factor codes is locked until ${until}. Repeated lockouts last longer, up to 24 hours, until a correct code is entered.\n\nIf this was you, you can ignore this email. If it was not, change your password in Account settings → Security; signing in still requires your authenticator app or a backup code.`,
    html: layout('Failed two-factor sign-in attempts', `<p>Someone entered the correct password or email sign-in code for your Evumi account, then entered too many incorrect two-factor codes.</p><p>Sign-in with two-factor codes is locked until <strong>${escape(until)}</strong>. Repeated lockouts last longer, up to 24 hours, until a correct code is entered.</p><p>If this was you, you can ignore this email. If it was not, <strong>change your password</strong> in Account settings → Security; signing in still requires your authenticator app or a backup code.</p>`),
  };
}
