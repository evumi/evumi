import { test, expect } from 'bun:test';
import { originGatewayPolicy } from './origin-gateway';

const secret = 'gateway-fixture-secret-'.repeat(2);
test('direct preview works while forged visitor and ownership headers are removed', () => {
  const policy = originGatewayPolicy({ secret, appUrl: 'https://evumi.preview.test', previewOrigin: 'https://evumi.preview.test' });
  const result = policy(new Request('https://evumi.preview.test/api/me', { headers: {
    'x-evumi-client-ip': '198.51.100.99', 'x-plausible-ip': '198.51.100.98', 'cf-connecting-ip': '198.51.100.97',
    'x-forwarded-for': '198.51.100.96', 'x-evumi-handoff-auth': 'forged', 'x-forwarded-host': 'other.test',
  } }), '192.0.2.20');
  expect(result.kind).toBe('application');
  if (result.kind === 'reject') throw new Error('preview rejected');
  expect(result.headers.get('x-forwarded-for')).toBe('192.0.2.20');
  expect(result.headers.get('cf-connecting-ip')).toBe('192.0.2.20');
  expect(result.headers.has('x-plausible-ip')).toBe(false);
  expect(result.headers.has('x-evumi-handoff-auth')).toBe(false);
  expect(result.headers.has('x-forwarded-host')).toBe(false);
  expect(policy(new Request('https://other.test/')).kind).toBe('reject');
});
test('production gateway keeps authentication and only authenticates the trusted visitor header', () => {
  const policy = originGatewayPolicy({ secret, appUrl: 'https://evumi.test' });
  expect(policy(new Request('https://evumi.test/'))).toEqual({ kind: 'reject', status: 403 });
  const result = policy(new Request('https://evumi.test/api/me', { headers: { 'x-evumi-gateway': secret, 'x-evumi-client-ip': '198.51.100.5' } }));
  expect(result.kind).toBe('application');
  if (result.kind === 'reject') throw new Error('authenticated request rejected');
  expect(result.headers.get('x-forwarded-for')).toBe('198.51.100.5');
  expect(result.headers.has('x-evumi-gateway')).toBe(false);
  expect(policy(new Request('https://evumi.test/_evumi/ready')).kind).toBe('health');
  expect(policy(new Request('https://evumi.test/_evumi/handoff', { headers: { 'x-evumi-gateway': secret } }))).toEqual({ kind: 'reject', status: 404 });
});
test('hosting panel calls pass without the gateway secret, pages and session requests do not', () => {
  const policy = originGatewayPolicy({ secret, appUrl: 'https://evumi.test' });
  const bearer = { authorization: 'Bearer token' };
  const kind = (path: string, init?: RequestInit) => policy(new Request('https://evumi.test' + path, init), '192.0.2.30').kind;
  expect(kind('/.well-known/evumi?enrollment_nonce=n')).toBe('application');
  expect(kind('/.well-known/oauth-authorization-server/api/auth')).toBe('application');
  expect(kind('/api/auth/oauth2/token', { method: 'POST' })).toBe('application');
  expect(kind('/api/auth/oauth2/revoke', { method: 'POST' })).toBe('application');
  expect(kind('/api/sdk/v1/grant', { headers: bearer })).toBe('application');
  expect(kind('/api/sdk/v1/sites', { method: 'POST', headers: bearer })).toBe('application');
  expect(kind('/api/sdk/v1/sites/s1/reports/summary', { method: 'POST', headers: bearer })).toBe('application');

  expect(kind('/api/sdk/v1/grant')).toBe('reject');
  expect(kind('/api/sdk/v1/sites', { method: 'POST' })).toBe('reject');
  expect(kind('/api/sdk/v1/sites', { headers: bearer })).toBe('reject');
  expect(kind('/api/auth/oauth2/token')).toBe('reject');
  expect(kind('/api/auth/oauth2/authorize')).toBe('reject');
  expect(kind('/api/auth/oauth2/register', { method: 'POST' })).toBe('reject');
  expect(kind('/api/sdk/v1/sites/s1/reports/../../../../api/me', { method: 'POST', headers: bearer })).toBe('reject');
  expect(kind('/api/me', { headers: bearer })).toBe('reject');
  const forged = policy(new Request('https://evumi.test/.well-known/evumi', { headers: { 'x-evumi-client-ip': '198.51.100.7' } }), '192.0.2.30');
  if (forged.kind === 'reject') throw new Error('discovery rejected');
  expect(forged.headers.get('x-forwarded-for')).toBe('192.0.2.30');
});
test('preview login origin must match the configured application origin', () => {
  expect(() => originGatewayPolicy({ secret, appUrl: 'https://evumi.test', previewOrigin: 'https://preview.test' })).toThrow('must equal');
});
