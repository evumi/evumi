import { paraglideMiddleware } from '@evumi/i18n/server';
import handler from '@tanstack/react-start/server-entry';
export default {
  async fetch(request: Request): Promise<Response> {
    const response = await paraglideMiddleware(request, ({ request: localizedRequest }) => handler.fetch(localizedRequest));
    // HTML includes the session and locale; never reuse it across visitors.
    const headers = new Headers(response.headers);
    headers.set('Cache-Control', 'private, no-store');
    const vary = headers.get('Vary');
    if (!vary?.split(',').some(value => value.trim().toLowerCase() === 'cookie')) headers.set('Vary', vary ? `${vary}, Cookie` : 'Cookie');
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  },
};
