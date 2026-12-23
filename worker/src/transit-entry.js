import { transport } from './transport.js';

export default {
  fetch(request, env, ctx) {
    const path = new URL(request.url).pathname;
    if (request.method === 'GET' && ['/transport', '/transport/stops'].includes(path)) return transport(request, ctx);
    return new Response('Not found', { status: 404 });
  },
};
