import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { schema, type ControlDatabase } from '@evumi/db';
export function createAuth(db: ControlDatabase, opts: { appUrl: string; authSecret: string; allowSignup: boolean }) {
  return betterAuth({
    appName: 'Evumi', baseURL: opts.appUrl, basePath: '/api/auth', secret: opts.authSecret,
    database: drizzleAdapter(db.orm, { provider: 'sqlite', schema }),
    emailAndPassword: { enabled: true, disableSignUp: !opts.allowSignup, minPasswordLength: 12 },
    trustedOrigins: [opts.appUrl],
    databaseHooks: { user: { create: { after: async (user) => { if (!db.teams(user.id).length) db.createTeam(user.id, `${user.name}的团队`); } } } },
    advanced: {
      // Preserve existing sessions across the product rename.
      cookiePrefix: 'mizu', ipAddress: { disableIpTracking: true },
      defaultCookieAttributes: { httpOnly: true, secure: opts.appUrl.startsWith('https:'), sameSite: 'lax' },
    },
    rateLimit: { enabled: true },
  });
}
