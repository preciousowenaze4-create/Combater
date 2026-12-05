import type { IncomingMessage, ServerResponse } from 'node:http';
import { createApp } from '../server.ts';

let appPromise: ReturnType<typeof createApp> | null = null;

function restoreRewrittenUrl(req: IncomingMessage): void {
  const rawUrl = req.url || '/';
  const qIdx = rawUrl.indexOf('?');
  if (qIdx === -1) return;

  const query = new URLSearchParams(rawUrl.slice(qIdx + 1));
  const rewrittenPath = query.get('__av_path');
  if (!rewrittenPath) return;

  query.delete('__av_path');
  const remaining = query.toString();
  req.url = remaining ? `${rewrittenPath}?${remaining}` : rewrittenPath;
}

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  restoreRewrittenUrl(req);
  if (!appPromise) {
    appPromise = createApp();
  }
  const app = await appPromise;
  return app(req as unknown as Parameters<typeof app>[0], res as unknown as Parameters<typeof app>[1]);
}
