/**
 * Deploy script — builds the Vite app and uploads dist/ to the VPS via SSH.
 * Reads server password from .env.deploy (gitignored).
 * Run: node scripts/deploy.mjs
 */

import { NodeSSH } from 'node-ssh';
import { config as loadEnv } from 'dotenv';
import { execSync } from 'child_process';
import { fileURLToPath } from 'url';
import path from 'path';
import fs from 'fs';
import os from 'os';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const DIST_DIR = path.join(ROOT, 'dist');
const DOMAIN = 'tdatnguyen.id.vn';
const REMOTE_DIR = '/var/www/hom-nay-an-gi';
const NGINX_CONF = '/etc/nginx/sites-available/hom-nay-an-gi';

// Load deploy credentials from .env.deploy
loadEnv({ path: path.join(ROOT, '.env.deploy') });

const SSH_CONFIG = {
  host: '72.62.64.175',
  username: 'root',
  password: process.env.DEPLOY_PASSWORD,
  port: 22,
  readyTimeout: 30000,
};

async function build() {
  console.log('📦 Building...');
  execSync('npm run build', { cwd: ROOT, stdio: 'inherit' });
  console.log('✅ Build complete');
}

async function setupNginx(ssh) {
  // Install nginx if missing
  const { code: nginxExists } = await ssh.execCommand('which nginx');
  if (nginxExists !== 0) {
    console.log('🔧 Installing nginx...');
    const { stderr } = await ssh.execCommand('apt-get update -qq && apt-get install -y nginx');
    if (stderr) console.log(stderr);
  }

  // Always update nginx config to keep domain in sync
  console.log('🔧 Updating nginx config...');

  const nginxConfig = `server {
    listen 80;
    server_name ${DOMAIN} www.${DOMAIN} ${SSH_CONFIG.host};
    root ${REMOTE_DIR};
    index index.html;

    # SPA fallback — all routes serve index.html
    location / {
        try_files $uri $uri/ /index.html;
    }

    gzip on;
    gzip_types text/plain text/css application/json application/javascript text/xml application/xml text/javascript;
    gzip_comp_level 6;
    gzip_min_length 256;

    # Long-term cache for versioned static assets
    location ~* \\.(js|css|png|jpg|jpeg|gif|ico|svg|woff|woff2|ttf|eot)$ {
        expires 1y;
        add_header Cache-Control "public, no-transform";
    }
}
`;

  // Write to a temp file then upload to avoid shell quoting issues
  const tmpFile = path.join(os.tmpdir(), 'nginx-hom-nay-an-gi.conf');
  fs.writeFileSync(tmpFile, nginxConfig, 'utf8');
  await ssh.putFile(tmpFile, NGINX_CONF);
  fs.unlinkSync(tmpFile);

  await ssh.execCommand(`ln -sf ${NGINX_CONF} /etc/nginx/sites-enabled/hom-nay-an-gi`);
  await ssh.execCommand('rm -f /etc/nginx/sites-enabled/default');

  const { stderr: testErr } = await ssh.execCommand('nginx -t');
  if (testErr && !testErr.includes('successful')) {
    throw new Error(`nginx config test failed:\n${testErr}`);
  }

  await ssh.execCommand('systemctl enable nginx && systemctl start nginx || nginx -s reload');
}

async function upload(ssh) {
  console.log('🚀 Uploading dist/...');
  await ssh.execCommand(`mkdir -p ${REMOTE_DIR}`);
  await ssh.execCommand(`rm -rf ${REMOTE_DIR}/*`);

  const failed = [];
  await ssh.putDirectory(DIST_DIR, REMOTE_DIR, {
    recursive: true,
    concurrency: 10,
    tick(localPath, _remotePath, error) {
      if (error) failed.push(localPath);
    },
  });

  if (failed.length > 0) {
    console.warn('⚠️  Failed to upload:', failed.join(', '));
  }

  await ssh.execCommand('nginx -s reload');
}

async function deploy() {
  await build();

  console.log(`\n🔌 Connecting to ${SSH_CONFIG.host}...`);
  const ssh = new NodeSSH();
  await ssh.connect(SSH_CONFIG);
  console.log('✅ Connected');

  try {
    await setupNginx(ssh);
    await upload(ssh);
    console.log(`\n✅ Deployed → http://${DOMAIN}`);
  } finally {
    ssh.dispose();
  }
}

deploy().catch((err) => {
  console.error('\n❌ Deploy failed:', err.message);
  process.exit(1);
});
