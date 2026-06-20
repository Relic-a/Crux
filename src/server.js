/**
 * Local Crux server.
 *
 * Serves the course generator home screen, generated courses, and the API used
 * for course creation/history and challenge submission review.
 */

require('dotenv').config();

const fs = require('fs');
const http = require('http');
const path = require('path');
const { run } = require('./orchestrator');
const { reviewSubmission } = require('./agents/reviewer');

const DEFAULT_PORT = 3000;
const PORT = parseInt(process.env.PORT || String(DEFAULT_PORT), 10);
const HOST = process.env.HOST || '127.0.0.1';
const PORT_RETRY_LIMIT = parseInt(process.env.PORT_RETRY_LIMIT || '20', 10);
const MAX_BODY_BYTES = 25 * 1024 * 1024;
const outputDir = path.join(process.cwd(), 'output');
const homePath = path.join(__dirname, 'assets', 'home.html');

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function sendText(res, status, text, contentType = 'text/plain; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': contentType });
  res.end(text);
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('Request body too large.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function parseJsonBody(buffer) {
  if (!buffer.length) return {};
  return JSON.parse(buffer.toString('utf8'));
}

function parseMultipart(buffer, contentType) {
  const boundaryMatch = /boundary=([^;]+)/i.exec(contentType || '');
  if (!boundaryMatch) throw new Error('Missing multipart boundary.');

  const boundary = `--${boundaryMatch[1]}`;
  const raw = buffer.toString('binary');
  const parts = raw.split(boundary).slice(1, -1);
  const fields = {};
  const files = [];

  for (const part of parts) {
    const trimmed = part.replace(/^\r\n/, '').replace(/\r\n$/, '');
    const sep = trimmed.indexOf('\r\n\r\n');
    if (sep === -1) continue;

    const headerText = trimmed.slice(0, sep);
    const bodyBinary = trimmed.slice(sep + 4);
    const disposition = /content-disposition:\s*form-data;([^\r\n]+)/i.exec(headerText);
    if (!disposition) continue;

    const nameMatch = /name="([^"]+)"/i.exec(disposition[1]);
    if (!nameMatch) continue;
    const filenameMatch = /filename="([^"]*)"/i.exec(disposition[1]);
    const mimeMatch = /content-type:\s*([^\r\n]+)/i.exec(headerText);
    const body = Buffer.from(bodyBinary, 'binary');

    if (filenameMatch && filenameMatch[1]) {
      files.push({
        field: nameMatch[1],
        filename: path.basename(filenameMatch[1]),
        mimeType: mimeMatch ? mimeMatch[1].trim() : 'application/octet-stream',
        buffer: body,
      });
    } else {
      fields[nameMatch[1]] = body.toString('utf8');
    }
  }

  return { fields, files };
}

function loadCourseIndex() {
  const indexPath = path.join(outputDir, 'course-index.json');
  if (!fs.existsSync(indexPath)) return [];
  try {
    const records = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
    return Array.isArray(records) ? records : [];
  } catch (err) {
    return [];
  }
}

function loadCourseBundle(id) {
  const safeId = path.basename(id);
  const filePath = path.join(outputDir, `${safeId}.course.json`);
  if (!fs.existsSync(filePath)) return null;
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function findChallenge(challengeId) {
  const records = loadCourseIndex();
  for (const record of records) {
    const bundle = loadCourseBundle(record.id);
    if (!bundle || !Array.isArray(bundle.generatedChallenges)) continue;
    const result = bundle.generatedChallenges.find(item => (
      item.status === 'fulfilled' &&
      item.value &&
      item.value.id === challengeId
    ));
    if (result) {
      return {
        course: bundle,
        challenge: result.value,
      };
    }
  }
  return null;
}

function serveHome(res) {
  if (fs.existsSync(homePath)) {
    return sendText(res, 200, fs.readFileSync(homePath, 'utf8'), 'text/html; charset=utf-8');
  }

  return sendText(res, 200, [
    '<!doctype html><html><head><meta charset="utf-8"><title>Crux</title></head>',
    '<body><h1>Crux</h1><p>Home UI is not built yet.</p></body></html>',
  ].join(''), 'text/html; charset=utf-8');
}

function serveCourse(res, id) {
  const bundle = loadCourseBundle(id);
  if (!bundle || !bundle.outputFile || !fs.existsSync(bundle.outputFile)) {
    return sendText(res, 404, 'Course not found.');
  }
  sendText(res, 200, fs.readFileSync(bundle.outputFile, 'utf8'), 'text/html; charset=utf-8');
}

function serveCoursePage(res, id, pageName) {
  const bundle = loadCourseBundle(id);
  if (!bundle) return sendText(res, 404, 'Course not found.');

  const safePageName = path.basename(pageName);
  const courseDir = bundle.outputDir || path.dirname(bundle.outputFile || '');
  const filePath = path.join(courseDir, safePageName);
  if (!safePageName.endsWith('.html') || !fs.existsSync(filePath)) {
    return sendText(res, 404, 'Course page not found.');
  }

  sendText(res, 200, fs.readFileSync(filePath, 'utf8'), 'text/html; charset=utf-8');
}

async function handleApi(req, res, pathname) {
  if (req.method === 'GET' && pathname === '/api/courses') {
    return sendJson(res, 200, { courses: loadCourseIndex() });
  }

  if (req.method === 'GET' && pathname.startsWith('/api/courses/')) {
    const id = decodeURIComponent(pathname.slice('/api/courses/'.length));
    const bundle = loadCourseBundle(id);
    if (!bundle) return sendJson(res, 404, { error: 'Course not found.' });
    return sendJson(res, 200, bundle);
  }

  if (req.method === 'POST' && pathname === '/api/courses') {
    const body = parseJsonBody(await readRequestBody(req));
    if (!body.topic || typeof body.topic !== 'string') {
      return sendJson(res, 400, { error: 'A topic is required.' });
    }
    const result = await run(body.topic, body.learnerContext || '', {
      includeChallenges: Boolean(body.includeChallenges),
    });
    return sendJson(res, 201, {
      course: result.courseRecord,
      url: `/courses/${encodeURIComponent(result.courseRecord.id)}`,
      failures: result.failures,
    });
  }

  if (req.method === 'POST' && pathname === '/api/review') {
    const contentType = req.headers['content-type'] || '';
    const parsed = parseMultipart(await readRequestBody(req), contentType);
    const challengeId = parsed.fields.challengeId;
    if (!challengeId) return sendJson(res, 400, { error: 'challengeId is required.' });

    const found = findChallenge(challengeId);
    if (!found) return sendJson(res, 404, { error: 'Challenge not found.' });

    const feedback = await reviewSubmission({
      course: found.course,
      challenge: found.challenge,
      text: parsed.fields.answer || '',
      files: parsed.files,
    });
    return sendJson(res, 200, { feedback });
  }

  return sendJson(res, 404, { error: 'Unknown API route.' });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;

    if (pathname.startsWith('/api/')) {
      return await handleApi(req, res, pathname);
    }

    if (req.method === 'GET' && pathname === '/') {
      return serveHome(res);
    }

    if (req.method === 'GET' && pathname.startsWith('/courses/')) {
      const rest = pathname.slice('/courses/'.length);
      const parts = rest.split('/').filter(Boolean);
      const id = decodeURIComponent(parts[0] || '');
      if (parts.length > 1) {
        return serveCoursePage(res, id, decodeURIComponent(parts[1]));
      }
      return serveCourse(res, id);
    }

    return sendText(res, 404, 'Not found.');
  } catch (err) {
    return sendJson(res, 500, { error: err.message || 'Internal server error.' });
  }
});

function listenOnAvailablePort(serverInstance, preferredPort = PORT, retryLimit = PORT_RETRY_LIMIT) {
  return new Promise((resolve, reject) => {
    let port = preferredPort;

    function tryListen(remainingRetries) {
      const onError = (err) => {
        serverInstance.off('listening', onListening);

        if (err.code === 'EADDRINUSE' && preferredPort !== 0 && remainingRetries > 0) {
          port += 1;
          tryListen(remainingRetries - 1);
          return;
        }

        reject(err);
      };

      const onListening = () => {
        serverInstance.off('error', onError);
        resolve(serverInstance.address());
      };

      serverInstance.once('error', onError);
      serverInstance.once('listening', onListening);
      serverInstance.listen(port, HOST);
    }

    tryListen(retryLimit);
  });
}

if (require.main === module) {
  listenOnAvailablePort(server).then((address) => {
    const actualPort = typeof address === 'object' && address ? address.port : PORT;
    const host = HOST === '0.0.0.0' ? 'localhost' : HOST;
    console.log(`Crux server running at http://${host}:${actualPort}`);
  }).catch((err) => {
    console.error(`Failed to start Crux server: ${err.message}`);
    process.exit(1);
  });
}

module.exports = { server, listenOnAvailablePort };
