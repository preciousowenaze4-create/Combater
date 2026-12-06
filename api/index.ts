import type { IncomingMessage, ServerResponse } from 'node:http';
import { createApp } from '../server';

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
  try {
    if (!appPromise) {
      appPromise = createApp().catch((err) => {
        appPromise = null;
        throw err;
      });
    }
    const app = await appPromise;
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };
      res.once('finish', done);
      res.once('close', done);
      app(
        req as unknown as Parameters<typeof app>[0],
        res as unknown as Parameters<typeof app>[1],
        done
      );
    });
  } catch (err) {
    console.error('Vercel handler error:', err);
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(
        JSON.stringify({
          error: err instanceof Error ? err.message : 'Server initialization error.',
        })
      );
    } else if (!res.writableEnded) {
      res.end();
    }
  }
}
