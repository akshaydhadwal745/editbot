// Shared config. Secrets come from AWS SSM (read via the server's keyless
// Roles Anywhere profile), never from files in the repo.
const { execFileSync } = require('child_process');

const env = (k, d) => (process.env[k] !== undefined && process.env[k] !== '' ? process.env[k] : d);

const cfg = {
  port: Number(env('PORT', 3907)),
  awsProfile: env('AWS_PROFILE_NAME', 'capgen'),
  awsRegion: env('AWS_REGION_SSM', 'ap-south-1'),
  ssm: {
    waToken: env('SSM_WA_TOKEN', '/lens/editbot/wa-token'),
    appSecret: env('SSM_APP_SECRET', '/lens/editbot/app-secret'),
    verifyToken: env('SSM_VERIFY_TOKEN', '/lens/editbot/verify-token'),
    claudeToken: env('SSM_CLAUDE_TOKEN', '/lens/growth/claude-token'),
    consoleUsers: env('SSM_CONSOLE_USERS', '/lens/editbot/console-users'),
    sessionSecret: env('SSM_SESSION_SECRET', '/lens/editbot/session-secret'),
    claudeTokens: env('SSM_CLAUDE_TOKENS', '/lens/editbot/claude-tokens'),
    mysqlPassword: env('SSM_MYSQL_PASSWORD', '/lens/editbot/mysql-password'),
  },
  // Claude token versions to try in order (owner: v1 only for now).
  claudeTokenVersions: env('CLAUDE_TOKEN_VERSIONS', '1').split(',').map(s => s.trim()).filter(Boolean),
  phoneNumberId: env('WA_PHONE_NUMBER_ID', ''),
  graphVersion: env('WA_GRAPH_VERSION', 'v23.0'),
  // Comma-separated E.164 numbers without '+'. Only these may trigger edits.
  owners: env('OWNER_NUMBERS', '916284707200').split(',').map(s => s.replace(/\D/g, '')).filter(Boolean),
  redis: { host: '127.0.0.1', port: 6379, db: Number(env('REDIS_DB', 5)) },
  jobsDir: env('JOBS_DIR', '/home/github-runner/photo-editor-bot/jobs'),
  claudeBin: env('CLAUDE_BIN', '/home/github-runner/.nvm/versions/node/v22.23.5/bin/claude'),
  claudeModel: env('CLAUDE_MODEL', ''),
  jobTimeoutMs: Number(env('JOB_TIMEOUT_MS', 20 * 60 * 1000)),
  appId: env('WA_APP_ID', '1663986604579432'),
  whatsappUser: env('WHATSAPP_USER', 'akshay'), // console user who owns WhatsApp jobs
  gimpPort: Number(env('GIMP_MCP_PORT', 9877)),
};

const cache = new Map();
function ssmGet(name, { fresh = false } = {}) {
  if (!fresh && cache.has(name)) return cache.get(name);
  const out = execFileSync('aws', ['--profile', cfg.awsProfile, 'ssm', 'get-parameter', '--region', cfg.awsRegion,
    '--with-decryption', '--name', name, '--query', 'Parameter.Value', '--output', 'text'],
    { encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  cache.set(name, out);
  return out;
}

function ssmPut(name, value, description) {
  const fs = require('fs'); const os = require('os'); const path = require('path');
  const tmp = path.join(os.tmpdir(), `editbot-ssm-${process.pid}-${Date.now()}`);
  fs.writeFileSync(tmp, value, { mode: 0o600 });
  try {
    execFileSync('aws', ['--profile', cfg.awsProfile, 'ssm', 'put-parameter', '--region', cfg.awsRegion, '--name', name,
      '--type', 'SecureString', '--overwrite', ...(description ? ['--description', description] : []), '--value', `file://${tmp}`],
    { timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'] });
  } finally { fs.rmSync(tmp, { force: true }); }
  cache.set(name, value);
}

// Shared Redis connection for small key/value state (not BullMQ).
let redisClient = null;
function redis() {
  if (!redisClient) { const IORedis = require('ioredis'); redisClient = new IORedis({ ...cfg.redis, maxRetriesPerRequest: 2 }); }
  return redisClient;
}

module.exports = { cfg, ssmGet, ssmPut, redis };
