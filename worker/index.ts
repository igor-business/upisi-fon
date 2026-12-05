/**
 * Cloudflare Worker: serves the built site from dist/ (static assets, see wrangler.jsonc) and runs
 * the API. Only /api/* reaches this code; every other request is answered from dist/, with
 * index.html for unknown paths so the React router handles them.
 */
import { handleOrder, type OrderEnv } from '../server/order.js';

export default {
  async fetch(request: Request, env: OrderEnv): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === '/api/order') {
      return handleOrder(request, env);
    }
    return Response.json({ error: 'not_found' }, { status: 404 });
  },
};
