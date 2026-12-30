import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkRoutesShared } from './shared-routes.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT) || 3002;

const HAFAS_SERVER_HEADERS = {
  origin: 'https://www.rejseplan.dk',
  referer: 'https://www.rejseplan.dk/',
};

// Explicit static file whitelist — prevents accidental exposure of .env, .git, server.js, etc.
const ALLOWED_STATIC_FILES = new Map([
  ['/', 'index.html'],
  ['/index.html', 'index.html'],
  ['/styles.css', 'styles.css'],
  ['/app.js', 'app.js'],
  ['/dk-parser.js', 'dk-parser.js'],
  ['/doc-extract.js', 'doc-extract.js'],
  ['/geo-overlay.js', 'geo-overlay.js'],
  ['/cv-detect.js', 'cv-detect.js'],
  ['/shared-routes.js', 'shared-routes.js'],
  ['/shared-zip.js', 'shared-zip.js'],
  ['/favicon.svg', 'favicon.svg'],
]);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
};

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

function sendJson(res, status, data) {
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
  });
  res.end(JSON.stringify(data));
}

function readJsonBody(req, limitBytes = 10 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > limitBytes) {
        reject(new Error('Request body er for stor.'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        reject(new Error('Ugyldig JSON i request.'));
      }
    });
    req.on('error', reject);
  });
}

export function createVejarbKlassiskServer() {
  return http.createServer(async (req, res) => {
    let url;
    try {
      const hostHeader = req.headers.host;
      if (hostHeader !== undefined && !/^[a-z0-9.\-:\[\]]+$/i.test(String(hostHeader))) {
        throw new TypeError('Invalid Host header');
      }
      url = new URL(req.url || '/', `http://${hostHeader || '127.0.0.1'}`);
    } catch {
      return sendJson(res, 400, { error: 'Ugyldig URL eller Host-header.' });
    }

    if (req.method === 'POST' && url.pathname === '/api/check-routes') {
      try {
        const body = await readJsonBody(req);
        const lat = Number(body.lat);
        const lon = Number(body.lon);
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
          return sendJson(res, 400, { error: 'Gyldige koordinater (lat, lon) er påkrævet.' });
        }
        const result = await checkRoutesShared({
          lat,
          lon,
          radius: Number(body.radius) || 2500,
          closedSegment: Array.isArray(body.closedSegment) ? body.closedSegment : [],
          extraClosedSegments: Array.isArray(body.extraClosedSegments) ? body.extraClosedSegments : [],
          detourSegments: Array.isArray(body.detourSegments) ? body.detourSegments : [],
          extraHeaders: HAFAS_SERVER_HEADERS,
        });
        return sendJson(res, 200, result);
      } catch (err) {
        return sendJson(res, 500, { error: err.message });
      }
    }

    // Only serve explicitly whitelisted static frontend files (GET/HEAD)
    if (req.method === 'GET' || req.method === 'HEAD') {
      const allowedFile = ALLOWED_STATIC_FILES.get(url.pathname);
      if (allowedFile) {
        const filePath = path.join(__dirname, allowedFile);
        if (fs.existsSync(filePath) && !fs.statSync(filePath).isDirectory()) {
          const ext = path.extname(filePath).toLowerCase();
          res.writeHead(200, {
            ...SECURITY_HEADERS,
            'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
          });
          if (req.method === 'HEAD') return res.end();
          return fs.createReadStream(filePath).pipe(res);
        }
      }
    }

    res.writeHead(404, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const server = createVejarbKlassiskServer();
  server.listen(PORT, HOST, () => {
    console.log(`vejarb-klassisk kører lokalt på http://${HOST}:${PORT}`);
  });
}
