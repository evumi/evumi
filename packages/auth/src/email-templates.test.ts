import { expect, test } from 'bun:test';
import { invitationEmail, otpEmail } from './email-templates';
test('English authentication templates distinguish signup, login, verification and reset', () => {
  const subjects = new Set<string>();
  for (const type of ['sign-up', 'sign-in', 'email-verification', 'forget-password']) {
    const email = otpEmail({ email: 'recipient@example.test', otp: '012345', type });
    subjects.add(email.subject);
    expect(email.text).toContain('012345');
    expect(email.html).toContain('10 minutes');
    expect(email.html).toContain('lang="en"');
    expect(email.html).not.toContain('Accept invitation');
    expect(JSON.stringify(email)).not.toMatch(/[\u3400-\u9fff]/);
  }
  expect(subjects.size).toBe(4);
});
test('invitation mail preserves recipient binding, role, expiry and safely escaped team content', () => {
  const message = invitationEmail({ email: 'recipient@example.test', team: 'Design <img src=x> & QA\r\nTeam', inviter: '<script>owner</script>', role: 'admin', url: 'https://analytics.example.test/invitations/abc123', expiresAt: new Date('2026-10-18T08:00:00Z') });
  expect(message.subject).not.toMatch(/[\r\n]/);
  expect(message.text).toContain('Administrator');
  expect(message.text).toContain('recipient@example.test');
  expect(message.text).toContain('18 Oct 2026 08:00:00 GMT');
  expect(message.text).toContain('does not join the team automatically');
  expect(message.html).toContain('href="https://analytics.example.test/invitations/abc123"');
  expect(message.html).toContain('&lt;img src=x&gt; &amp;');
  expect(message.html).not.toContain('<script>');
  expect(message.html).not.toContain('10 minutes');
});
