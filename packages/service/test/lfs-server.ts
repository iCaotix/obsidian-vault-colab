import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { git } from '../src/git/exec.ts';

// A small LFS server for the tests: the batch API with the basic transfer
// (https://github.com/git-lfs/git-lfs/blob/main/docs/api/batch.md). The smart
// HTTP server of Git has no LFS. With `gitRoot`, the same server also gives
// the repos in that folder through git-http-backend, as a Git host with LFS does.

export interface TestLfsServer {
  url: string;
  objects: Map<string, Buffer>;
  /** The number of PUT requests. */
  puts: number;
  /** The Authorization header that the batch request must have. Null for none. */
  auth: string | null;
  /** The origin of the URLs in the batch answers. By default, the origin of the server. */
  objectOrigin: string | null;
  /** Answers each object request with a redirect to this URL. */
  redirectTo: string | null;
  close(): Promise<void>;
}

async function body(req: IncomingMessage): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const part of req) parts.push(part as Buffer);
  return Buffer.concat(parts);
}

/** git-http-backend as a CGI program. */
async function gitHttp(root: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const backend = join((await git(['--exec-path'])).stdout.toString().trim(), 'git-http-backend');
  const target = new URL(req.url ?? '/', 'http://host');
  const cgi = spawn(backend, [], {
    env: {
      GIT_PROJECT_ROOT: root,
      GIT_HTTP_EXPORT_ALL: '1',
      REMOTE_USER: 'test',
      REQUEST_METHOD: req.method ?? 'GET',
      PATH_INFO: decodeURIComponent(target.pathname),
      QUERY_STRING: target.search.slice(1),
      CONTENT_TYPE: req.headers['content-type'] ?? '',
      HTTP_CONTENT_ENCODING: req.headers['content-encoding'] ?? '',
      GIT_PROTOCOL: String(req.headers['git-protocol'] ?? ''),
    },
  });
  req.pipe(cgi.stdin);
  const out: Buffer[] = [];
  cgi.stdout.on('data', (d: Buffer) => out.push(d));
  cgi.on('close', () => {
    const all = Buffer.concat(out);
    const split = all.indexOf('\r\n\r\n');
    const headers: Record<string, string> = {};
    let status = 200;
    for (const line of all.subarray(0, split).toString().split('\r\n')) {
      const [name, ...rest] = line.split(':');
      const value = rest.join(':').trim();
      if (name!.toLowerCase() === 'status') status = Number.parseInt(value, 10);
      else headers[name!] = value;
    }
    res.writeHead(status, headers).end(all.subarray(split + 4));
  });
}

export async function startLfsServer(gitRoot?: string): Promise<TestLfsServer> {
  const s: TestLfsServer = {
    url: '',
    objects: new Map(),
    puts: 0,
    auth: null,
    objectOrigin: null,
    redirectTo: null,
    close: async () => {},
  };
  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', s.url);
    const json = (status: number, value: unknown) => {
      res.writeHead(status, { 'content-type': 'application/vnd.git-lfs+json' });
      res.end(JSON.stringify(value));
    };
    if (req.method === 'POST' && url.pathname.endsWith('/info/lfs/objects/batch')) {
      if (s.auth !== null && req.headers.authorization !== s.auth) return json(401, { message: 'no access' });
      const b = JSON.parse((await body(req)).toString()) as {
        operation: 'download' | 'upload';
        objects: { oid: string; size: number }[];
      };
      const origin = s.objectOrigin ?? s.url;
      const objects = b.objects.map(({ oid, size }) => {
        const href = `${origin}/objects/${oid}`;
        const have = s.objects.has(oid);
        if (b.operation === 'download') {
          return have
            ? { oid, size, actions: { download: { href, header: { 'x-object': oid } } } }
            : { oid, size, error: { code: 404, message: 'object does not exist' } };
        }
        if (have) return { oid, size };
        // As Gitea and Forgejo do.
        const header = { 'Transfer-Encoding': 'chunked' };
        return { oid, size, actions: { upload: { href, header }, verify: { href: `${origin}/verify` } } };
      });
      return json(200, { transfer: 'basic', objects });
    }
    if (s.redirectTo && url.pathname.startsWith('/objects/')) {
      res.writeHead(302, { location: s.redirectTo });
      return res.end();
    }
    const oid = /^\/objects\/([0-9a-f]{64})$/.exec(url.pathname)?.[1];
    if (oid && req.method === 'GET') {
      const data = s.objects.get(oid);
      res.writeHead(data ? 200 : 404);
      return res.end(data);
    }
    if (oid && req.method === 'PUT') {
      const data = await body(req);
      if (createHash('sha256').update(data).digest('hex') !== oid) return json(422, { message: 'wrong oid' });
      s.puts++;
      s.objects.set(oid, data);
      res.writeHead(200);
      return res.end();
    }
    if (url.pathname === '/verify' && req.method === 'POST') {
      const b = JSON.parse((await body(req)).toString()) as { oid: string; size: number };
      return json(s.objects.get(b.oid)?.length === b.size ? 200 : 404, {});
    }
    if (gitRoot) return gitHttp(gitRoot, req, res);
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  s.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  s.close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  return s;
}
