import { expect, test } from 'bun:test';
import { invitationReturnTo } from '../../apps/web/src/lib/auth-return';
test('login and registration retain only a local invitation confirmation destination', () => {
 const path='/invitations/invite_123';
 expect(invitationReturnTo(path)).toBe(path);
 expect(invitationReturnTo('/register','?returnTo='+encodeURIComponent(path))).toBe(path);
 for(const value of ['https://evil.test','//evil.test','/invitations/../admin','/invitations/a?accept=true','/sites','/invitations/a%2fb']) expect(invitationReturnTo('/login','?returnTo='+encodeURIComponent(value))).toBeUndefined();
});
test('a passwordless re-authentication returns to the security settings only', () => {
 expect(invitationReturnTo('/login','?returnTo='+encodeURIComponent('/settings/security'))).toBe('/settings/security');
 for(const value of ['/settings/security/../admin','/settings/security?x=1','/settings/securityx','/settings/profile']) expect(invitationReturnTo('/login','?returnTo='+encodeURIComponent(value))).toBeUndefined();
});
