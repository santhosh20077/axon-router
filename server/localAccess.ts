import type { NextFunction, Request, Response } from 'express';

/** Restrict browser access to trusted hosts to prevent DNS rebinding and CSRF. */
export function createLocalAccessGuard(extraHosts = process.env.AXON_ALLOWED_HOSTS ?? '') {
  const allowed = new Set(['localhost', '127.0.0.1', '[::1]',
    ...extraHosts.split(',').map((host) => host.trim().toLowerCase()).filter(Boolean)]);
  return (req: Request, res: Response, next: NextFunction) => {
    const host = String(req.headers.host ?? '').toLowerCase();
    let hostname: string;
    try {
      const parsed = new URL(`http://${host}`);
      if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) throw new Error();
      hostname = parsed.hostname;
    } catch {
      return res.status(403).json({ error: 'Untrusted host' });
    }
    if (!allowed.has(hostname)) return res.status(403).json({ error: 'Untrusted host' });
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      const origin = req.headers.origin;
      if (req.headers['sec-fetch-site'] === 'cross-site') return res.status(403).json({ error: 'Cross-site request rejected' });
      if (origin) {
        try {
          const parsed = new URL(origin);
          if (!['http:', 'https:'].includes(parsed.protocol) || parsed.host.toLowerCase() !== host) throw new Error();
        } catch {
          return res.status(403).json({ error: 'Cross-site request rejected' });
        }
      }
    }
    return next();
  };
}
