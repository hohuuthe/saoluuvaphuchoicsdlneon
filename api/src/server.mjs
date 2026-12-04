import http from 'node:http';
import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream, existsSync, mkdirSync, promises as fs, statfsSync } from 'node:fs';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';

const PORT = Number(process.env.PORT || 8080);
const ROOT = process.env.DATA_DIR || '/var/lib/neon-vault';
const MAX_BYTES = Number(process.env.MAX_BACKUP_BYTES || 8 * 1024 ** 3);
const CHUNK_BYTES = 8 * 1024 ** 2;
const JOB_TTL_MS = 6 * 60 * 60 * 1000;
const jobs = new Map();
const uploads = new Map();
const tickets = new Map();
mkdirSync(ROOT, { recursive: true, mode: 0o700 });

const sendJson = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(JSON.stringify(body));
};
const safeId = (value) => /^[a-f0-9-]{36}$/i.test(value || '');
const safeName = (value) => basename(String(value || 'database.dump').replace(/[\r\n"\\]/g, '_')).slice(0, 120) || 'database.dump';
const redactError = (text) => String(text || 'Operation failed').replace(/postgres(?:ql)?:\/\/[^\s'"<>]+/gi, 'postgresql://[redacted]').replace(/(password|passwd|pwd)=([^\s&]+)/gi, '$1=[redacted]');

function validateConnectionString(value) {
  if (typeof value !== 'string' || value.length > 4096 || !/^postgres(?:ql)?:\/\//i.test(value)) throw new Error('A valid postgresql:// connection string is required.');
  const url = new URL(value);
  if (!url.hostname || !url.username || !url.pathname || url.pathname === '/') throw new Error('Connection string needs a host, role, database name, and password.');
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') throw new Error('Unsupported database protocol.');
  return {
    PGHOST: url.hostname,
    PGPORT: url.port || '5432',
    PGDATABASE: decodeURIComponent(url.pathname.slice(1)),
    PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password),
    PGSSLMODE: url.searchParams.get('sslmode') || 'require',
    PGCONNECT_TIMEOUT: '20',
    PGAPPNAME: 'neon-vault-backup-restore',
  };
}

function run(program, args, env, onLine = () => {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'], shell: false });
    let recent = '';
    const collect = (stream) => {
      let pending = '';
      stream.setEncoding('utf8');
      stream.on('data', (chunk) => {
        pending += chunk;
        const lines = pending.split(/\r?\n/); pending = lines.pop() || '';
        for (const line of lines) if (line.trim()) { onLine(line.trim()); recent = `${recent}\n${line.trim()}`.slice(-5000); }
      });
      stream.on('end', () => { if (pending.trim()) { onLine(pending.trim()); recent = `${recent}\n${pending.trim()}`.slice(-5000); } });
    };
    collect(child.stdout); collect(child.stderr);
    child.on('error', reject);
    child.on('close', (code, signal) => code === 0 ? resolve({ code, recent }) : reject(new Error(`${program} exited ${code ?? signal}: ${redactError(recent)}`)));
  });
}

function update(job, patch) { Object.assign(job, patch, { updatedAt: Date.now() }); }
function log(job, line) {
  const cleaned = redactError(line).replace(/\b(?:host|user|database)=[^\s]+/gi, '$&');
  job.logs.push(cleaned.slice(0, 500));
  if (job.logs.length > 80) job.logs.shift();
}
function fail(job, error) {
  update(job, { status: 'failed', stage: 'Thất bại', message: 'Tác vụ kết thúc với lỗi.', error: redactError(error?.message || error).slice(-3000) });
}

async function inventory(env) {
  const sql = `SELECT json_build_object(
    'database', current_database(),
    'tables', (SELECT count(*) FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog','information_schema') AND table_type='BASE TABLE'),
    'views', (SELECT count(*) FROM information_schema.views WHERE table_schema NOT IN ('pg_catalog','information_schema')),
    'functions', (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname NOT IN ('pg_catalog','information_schema')),
    'triggers', (SELECT count(*) FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE NOT t.tgisinternal AND n.nspname NOT IN ('pg_catalog','information_schema')),
    'schemas', (SELECT count(*) FROM pg_namespace WHERE nspname NOT IN ('pg_catalog','information_schema') AND nspname NOT LIKE 'pg_toast%')
  )::text`;
  const { stdout } = await capture('psql', ['-X', '--no-password', '--tuples-only', '--no-align', '--set=ON_ERROR_STOP=1', '-c', sql], env);
  return JSON.parse(stdout.trim());
}
function capture(program, args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'], shell: false });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', c => { stdout += c; if (stdout.length > 1_000_000) child.kill(); });
    child.stderr.on('data', c => { stderr = (stderr + c).slice(-4000); });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve({ stdout, stderr }) : reject(new Error(redactError(stderr || `psql exited ${code}`))));
  });
}

async function sha256(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}
async function identifyArchive(path) {
  const fd = await fs.open(path, 'r');
  try {
    const first = Buffer.alloc(64), last = Buffer.alloc(256);
    const { bytesRead } = await fd.read(first, 0, first.length, 0);
    const stat = await fd.stat();
    await fd.read(last, 0, Math.min(last.length, stat.size), Math.max(0, stat.size - last.length));
    const head = first.subarray(0, bytesRead).toString('utf8');
    const tail = last.toString('utf8');
    if (first.subarray(0, 5).toString('ascii') === 'PGDMP') {
      const listing = await run('pg_restore', ['--list', path], {});
      const count = (listing.recent.match(/; (?:TABLE|TABLE DATA|FUNCTION|TRIGGER|INDEX|SEQUENCE SET|CONSTRAINT|POLICY|VIEW|MATERIALIZED VIEW)\b/g) || []).length;
      if (!count) throw new Error('Archive contains no recognizable database objects.');
      return { format: 'custom', entries: count };
    }
    if (head.includes('PostgreSQL database dump') && tail.includes('PostgreSQL database dump complete') && stat.size > 100) return { format: 'plain', entries: null };
    throw new Error('File is not a complete pg_dump custom archive or plain SQL dump.');
  } finally { await fd.close(); }
}

function newJob(action, filename) {
  const id = randomUUID();
  const job = { id, action, filename, status: 'running', stage: 'Đang bắt đầu', message: 'Đang chuẩn bị…', progress: 1, logs: [], createdAt: Date.now(), updatedAt: Date.now(), result: null, error: null };
  jobs.set(id, job);
  return job;
}
async function startBackup(job, connectionString) {
  const env = validateConnectionString(connectionString);
  const path = join(ROOT, `${job.id}.dump`);
  job.filePath = path;
  try {
    update(job, { stage: 'Đang sao lưu', message: 'pg_dump đang đọc database nhất quán…', progress: 10 });
    await run('pg_dump', ['--no-password', '--format=custom', '--no-owner', '--no-acl', '--verbose', '--file', path], env, (line) => {
      log(job, line);
      if (/dumping contents of table|processing data for table/i.test(line)) update(job, { stage: 'Đang xuất dữ liệu', progress: Math.min(80, job.progress + 1) });
    });
    update(job, { stage: 'Đang kiểm tra archive', message: 'Kiểm tra cấu trúc archive và checksum…', progress: 88 });
    const archive = await identifyArchive(path);
    const stat = await fs.stat(path);
    const digest = await sha256(path);
    const dbInventory = await inventory(env);
    update(job, { status: 'completed', stage: 'Hoàn tất', message: 'Backup đã tạo và archive đã được xác minh.', progress: 100,
      result: { filename: `${safeName(job.filename || env.PGDATABASE)}-${new Date().toISOString().replace(/[:.]/g, '-')}.dump`, bytes: stat.size, sha256: digest, format: archive.format, archiveEntries: archive.entries, inventory: dbInventory } });
  } catch (error) { fail(job, error); }
}

function validId(value) { if (!safeId(value)) throw new Error('Invalid operation identifier.'); return value; }
async function handle(req, res) {
  const url = new URL(req.url, 'http://container');
  const method = req.method || 'GET';
  if (method === 'GET' && (url.pathname === '/health' || url.pathname === '/api/health')) return sendJson(res, 200, { ok: true, service: 'neon-vault', maxUploadBytes: MAX_BYTES, chunkBytes: CHUNK_BYTES });

  if (method === 'POST' && url.pathname === '/api/jobs/backup') {
    const body = await readJson(req);
    const env = validateConnectionString(body.connectionString);
    const job = newJob('backup', env.PGDATABASE);
    void startBackup(job, body.connectionString);
    return sendJson(res, 202, { id: job.id });
  }

  let match = url.pathname.match(/^\/api\/jobs\/([a-f0-9-]{36})$/i);
  if (method === 'GET' && match) {
    const job = jobs.get(validId(match[1]));
    if (!job) return sendJson(res, 404, { error: 'Job not found or expired with its container.' });
    return sendJson(res, 200, { id: job.id, action: job.action, status: job.status, stage: job.stage, message: job.message, progress: job.progress, logs: job.logs, error: job.error, result: job.result });
  }

  match = url.pathname.match(/^\/api\/jobs\/([a-f0-9-]{36})\/ticket$/i);
  if (method === 'POST' && match) {
    const body = await readJson(req); const job = jobs.get(validId(match[1]));
    if (!job || (job.status !== 'completed' && !(job.status === 'failed' && body.artifact === 'safety'))) return sendJson(res, 409, { error: 'Completed job artifact is not available.' });
    const artifact = body.artifact === 'safety' ? job.safetyPath : job.filePath;
    if (!artifact || !existsSync(artifact)) return sendJson(res, 404, { error: 'Artifact has expired.' });
    const ticket = randomBytes(32).toString('base64url'); tickets.set(ticket, { path: artifact, name: body.artifact === 'safety' ? `pre-restore-${job.id}.dump` : job.result?.filename || `${job.id}.dump`, expires: Date.now() + 120_000 });
    return sendJson(res, 200, { ticket });
  }

  match = url.pathname.match(/^\/api\/download\/([A-Za-z0-9_-]{40,60})$/);
  if (method === 'GET' && match) {
    const ticket = tickets.get(match[1]); tickets.delete(match[1]);
    if (!ticket || ticket.expires < Date.now() || !existsSync(ticket.path)) return sendJson(res, 404, { error: 'Download ticket expired. Create a new one.' });
    const stat = await fs.stat(ticket.path);
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': stat.size, 'content-disposition': `attachment; filename="${safeName(ticket.name)}"`, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    return createReadStream(ticket.path).pipe(res);
  }

  if (method === 'POST' && url.pathname === '/api/uploads') {
    const body = await readJson(req);
    const env = validateConnectionString(body.connectionString);
    if (!Number.isSafeInteger(body.size) || body.size < 100 || body.size > MAX_BYTES) return sendJson(res, 413, { error: `Backup size must be between 100 bytes and ${MAX_BYTES} bytes.` });
    const id = randomUUID(), parts = Math.ceil(body.size / CHUNK_BYTES);
    const dir = join(ROOT, `upload-${id}`); await fs.mkdir(dir, { mode: 0o700 });
    uploads.set(id, { id, dir, filename: safeName(body.filename), size: body.size, parts, env, replace: body.replace === true, expires: Date.now() + JOB_TTL_MS });
    return sendJson(res, 201, { uploadId: id, parts, chunkSize: CHUNK_BYTES });
  }

  match = url.pathname.match(/^\/api\/uploads\/([a-f0-9-]{36})\/(\d+)$/i);
  if (method === 'PUT' && match) {
    const upload = uploads.get(validId(match[1])); const part = Number(match[2]);
    if (!upload || upload.expires < Date.now()) return sendJson(res, 404, { error: 'Upload session expired.' });
    if (!Number.isInteger(part) || part < 0 || part >= upload.parts) return sendJson(res, 400, { error: 'Invalid file part number.' });
    const expected = part === upload.parts - 1 ? upload.size - part * CHUNK_BYTES : CHUNK_BYTES;
    const contentLength = req.headers['content-length'] === undefined ? null : Number(req.headers['content-length']);
    if (contentLength !== null && contentLength !== expected) return sendJson(res, 400, { error: `Part ${part} must be ${expected} bytes.` });
    let received = 0;
    const meter = new Transform({ transform(chunk, encoding, callback) { received += chunk.length; callback(received > expected ? new Error('Upload part is larger than expected.') : null, chunk); } });
    await pipeline(req, meter, createWriteStream(join(upload.dir, `${part}.part`), { mode: 0o600 }));
    if (received !== expected) { await fs.rm(join(upload.dir, `${part}.part`), { force: true }); return sendJson(res, 400, { error: `Part ${part} must be ${expected} bytes.` }); }
    return sendJson(res, 200, { received: part, bytes: expected });
  }

  match = url.pathname.match(/^\/api\/uploads\/([a-f0-9-]{36})\/complete$/i);
  if (method === 'POST' && match) {
    const upload = uploads.get(validId(match[1]));
    if (!upload || upload.expires < Date.now()) return sendJson(res, 404, { error: 'Upload session expired.' });
    const archivePath = join(ROOT, `${upload.id}.incoming`);
    const output = createWriteStream(archivePath, { mode: 0o600 });
    try {
      for (let i = 0; i < upload.parts; i++) {
        const partPath = join(upload.dir, `${i}.part`);
        if (!existsSync(partPath)) throw new Error(`Upload is missing part ${i + 1} of ${upload.parts}.`);
        await pipeline(createReadStream(partPath), output, { end: false });
      }
      await new Promise((resolve, reject) => {
        output.once('error', reject);
        output.end(resolve);
      });
    } catch (error) { output.destroy(); await fs.rm(archivePath, { force: true }); throw error; }
    const stat = await fs.stat(archivePath);
    if (stat.size !== upload.size) { await fs.rm(archivePath, { force: true }); throw new Error('Uploaded file size does not match the selected file.'); }
    let archive;
    try { archive = await identifyArchive(archivePath); }
    catch (error) { await fs.rm(archivePath, { force: true }); throw error; }
    const job = newJob('restore', upload.filename);
    job.filePath = archivePath;
    uploads.delete(upload.id); await fs.rm(upload.dir, { recursive: true, force: true });
    void startRestore(job, upload.env, upload.replace, archive);
    return sendJson(res, 202, { id: job.id, format: archive.format, archiveEntries: archive.entries });
  }

  return sendJson(res, 404, { error: 'Route not found.' });
}

async function startRestore(job, env, replace, archive) {
  const originalPath = job.filePath;
  const safetyPath = join(ROOT, `${job.id}.safety.dump`);
  job.safetyPath = safetyPath;
  try {
    const free = statfsSync(ROOT).bavail * statfsSync(ROOT).bsize;
    if (free < (await fs.stat(originalPath)).size * 2 + 64 * 1024 ** 2) throw new Error('Container disk does not have enough free space for the uploaded archive and required safety backup. Increase container disk or use a smaller database.');
    update(job, { stage: 'Đang tạo backup an toàn', message: 'Sao lưu database đích trước khi phục hồi…', progress: 5 });
    await run('pg_dump', ['--no-password', '--format=custom', '--no-owner', '--no-acl', '--verbose', '--file', safetyPath], env, line => log(job, `[safety backup] ${line}`));
    await run('pg_restore', ['--list', safetyPath], {});
    const safetyHash = await sha256(safetyPath);
    update(job, { stage: 'Đang phục hồi', message: 'Đang nạp cấu trúc và dữ liệu…', progress: 45 });
    if (archive.format === 'custom') {
      const args = ['--no-owner', '--no-acl', '--exit-on-error', '--verbose', '--single-transaction'];
      if (replace) args.push('--clean', '--if-exists');
      args.push('--dbname', env.PGDATABASE, originalPath);
      await run('pg_restore', args, env, line => log(job, line));
    } else {
      const sqlPath = replace ? join(ROOT, `${job.id}.restore.sql`) : originalPath;
      if (replace) {
        const prefix = `DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;\n`;
        await fs.writeFile(sqlPath, prefix, { mode: 0o600 });
        await pipeline(createReadStream(originalPath), createWriteStream(sqlPath, { flags: 'a', mode: 0o600 }));
      }
      await run('psql', ['--no-password', '-X', '--set=ON_ERROR_STOP=1', '--single-transaction', '--dbname', env.PGDATABASE, '--file', sqlPath], env, line => log(job, line));
      if (replace) await fs.rm(sqlPath, { force: true });
    }
    update(job, { stage: 'Đang xác minh database', message: 'Kiểm tra kết nối và đối tượng sau phục hồi…', progress: 92 });
    const dbInventory = await inventory(env);
    const stat = await fs.stat(originalPath);
    const digest = await sha256(originalPath);
    update(job, { status: 'completed', stage: 'Hoàn tất', message: 'Phục hồi đã commit và database đích đã phản hồi kiểm tra.', progress: 100,
      result: { database: env.PGDATABASE, bytes: stat.size, sha256: digest, format: archive.format, archiveEntries: archive.entries, replacedObjects: replace, inventory: dbInventory, safetySha256: safetyHash } });
  } catch (error) { fail(job, error); }
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', chunk => { data += chunk; if (data.length > 64 * 1024) { reject(new Error('JSON request is too large.')); req.destroy(); } });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch { reject(new Error('Malformed JSON request.')); } });
    req.on('error', reject);
  });
}

const server = http.createServer((req, res) => {
  Promise.resolve(handle(req, res)).catch(error => {
    if (!res.headersSent) sendJson(res, 400, { error: redactError(error?.message || error) });
    else res.destroy();
  });
});
server.requestTimeout = 30 * 60 * 1000;
server.headersTimeout = 60_000;
server.listen(PORT, '0.0.0.0', () => console.log(`Neon Vault API listening on ${PORT}`));

setInterval(async () => {
  const now = Date.now();
  for (const [id, job] of jobs) if (now - job.updatedAt > JOB_TTL_MS && job.status !== 'running') {
    jobs.delete(id); for (const path of [job.filePath, job.safetyPath]) if (path) await fs.rm(path, { force: true }).catch(() => {});
  }
  for (const [id, upload] of uploads) if (upload.expires < now) { uploads.delete(id); await fs.rm(upload.dir, { recursive: true, force: true }).catch(() => {}); }
  for (const [id, ticket] of tickets) if (ticket.expires < now) tickets.delete(id);
}, 60_000).unref();
