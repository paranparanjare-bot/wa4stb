// Updater — tombol "Periksa & Update" di Admin Panel.
//
// Alur sekali klik (semua langkah dicatat di updateState, bisa dipantau
// dashboard lewat GET /admin/update/status):
//   1. Cek versi: HEAD lokal vs commit terbaru branch main di GitHub API
//      (publik, tanpa token). Sudah terbaru -> berhenti, tidak ada yang diubah.
//   2. Backup OTOMATIS data pengguna (data/knowledge + .env) ke folder
//      bertimestamp data/backup-update/<waktu>/ SEBELUM perintah git apa pun.
//   3. git fetch + git reset --hard origin/main (dipilih karena `git pull`
//      GAGAL bila file KB pengguna sudah diubah lewat dashboard — dan file KB
//      memang terlacak di git). File kode yang dihapus upstream ikut terhapus.
//   4. Pulihkan file backup pengguna (KB + .env) bila tertimpa, lalu
//      MIGRASIKAN lisensi lama (data/license-state.json) ke format baru
//      (data/access-state.json) bila file baru belum ada — supaya pengguna
//      lama tidak perlu klaim ulang setelah update.
//   5. npm install HANYA bila package.json berubah.
//   6. Restart lewat PM2 bila bot dijalankan PM2; bila tidak, laporkan bahwa
//      pengguna harus restart manual (JANGAN restart diam-diam).
//
// Data pengguna TIDAK PERNAH dihapus: backup tidak pernah dihapus otomatis,
// dan bila ada langkah gagal, file backup tetap dipulihkan dulu sebelum
// error dilaporkan. Lisensi TIDAK pernah diklaim otomatis dari sini —
// migrasi hanya menyalin key lama ke nama file baru; bila tidak ada lisensi
// lama (atau key-nya tidak valid di server baru), pengguna tetap mengambil
// lisensi sendiri lewat "Ambil Lisensi".
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { log } = require('./utils');

const ROOT_DIR = path.join(__dirname, '..');
const DATA_DIR = path.join(ROOT_DIR, 'data');
const KB_DIR = path.join(DATA_DIR, 'knowledge');
const ENV_PATH = path.join(ROOT_DIR, '.env');
const BACKUP_ROOT = path.join(DATA_DIR, 'backup-update');
// Lisensi lama (modul license-handler.js) vs baru (modul access-gate.js).
// Kedua file memakai skema yang SAMA: { key, expires_at } — migrasi hanya
// menyalin isinya ke nama file baru, tanpa mengubah nilai key.
const LICENSE_FILE_OLD = path.join(DATA_DIR, 'license-state.json');
const LICENSE_FILE_NEW = path.join(DATA_DIR, 'access-state.json');
const REPO = 'paranparanjare-bot/wa4stb';
const BRANCH = 'main';
const isWindows = process.platform === 'win32';

function cmd(name) {
  return isWindows && (name === 'npm' || name === 'npx') ? name + '.cmd' : name;
}

function run(command, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd(command), args, {
      cwd: ROOT_DIR,
      timeout: opts.timeout || 60000,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: err ? err.code : 0,
        stdout: String(stdout || '').trim(),
        stderr: String(stderr || '').trim(),
      });
    });
  });
}

function tail(text, lines = 12) {
  return String(text || '').split(/\r?\n/).slice(-lines).join('\n');
}

const state = {
  status: 'idle', // idle | checking | up-to-date | available | running | done | failed | needs-manual-restart | restarting | unavailable
  step: '',
  message: '',
  detail: '',
  localHead: '',
  remoteHead: '',
  remoteMessage: '',
  remoteDate: '',
  backupDir: '',
  oldHead: '',
  licenseNote: '',
  packageChanged: false,
  pm2Available: false,
  startedAt: null,
  finishedAt: null,
};

function setState(patch) {
  Object.assign(state, patch, { finishedAt: patch.status && !['checking', 'running'].includes(patch.status) ? new Date().toISOString() : state.finishedAt });
}

function getState() {
  return { ...state };
}

async function getLocalHead() {
  const r = await run('git', ['rev-parse', 'HEAD'], { timeout: 15000 });
  return r.ok ? r.stdout.trim() : '';
}

async function getRemoteHead() {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    const res = await fetch(`https://api.github.com/repos/${REPO}/commits/${BRANCH}`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'wa4stb-updater' },
      signal: ctrl.signal,
    });
    if (!res.ok) return { ok: false, message: 'GitHub menjawab HTTP ' + res.status };
    const d = await res.json();
    return {
      ok: true,
      sha: d.sha || '',
      message: (d.commit && d.commit.message ? d.commit.message : '').split('\n')[0],
      date: (d.commit && d.commit.committer && d.commit.committer.date) || '',
    };
  } catch (e) {
    return { ok: false, message: 'Tidak bisa menghubungi GitHub: ' + e.message };
  } finally {
    clearTimeout(timer);
  }
}

async function checkForUpdate() {
  setState({ status: 'checking', step: 'cek-versi', message: 'Memeriksa pembaruan...', detail: '' });
  const gitCheck = await run('git', ['--version'], { timeout: 15000 });
  if (!gitCheck.ok) {
    setState({ status: 'unavailable', step: 'cek-versi', message: 'Git tidak ditemukan di perangkat ini. Ikuti panduan update manual di INSTALL.md.', detail: '' });
    return getState();
  }
  const localHead = await getLocalHead();
  if (!localHead) {
    setState({ status: 'unavailable', step: 'cek-versi', message: 'Folder ini bukan repo git (tidak ada riwayat git). Ikuti panduan instal baru di INSTALL.md.', detail: '' });
    return getState();
  }
  const remote = await getRemoteHead();
  if (!remote.ok) {
    setState({ status: 'unavailable', step: 'cek-versi', message: remote.message + '. Coba lagi nanti, atau ikuti panduan manual di INSTALL.md.', detail: '', localHead });
    return getState();
  }
  state.localHead = localHead;
  state.remoteHead = remote.sha;
  state.remoteMessage = remote.message;
  state.remoteDate = remote.date;
  if (localHead === remote.sha) {
    setState({ status: 'up-to-date', step: 'cek-versi', message: 'Bot sudah versi terbaru (' + localHead.slice(0, 7) + '). Tidak ada yang perlu di-update.', detail: '' });
  } else {
    setState({ status: 'available', step: 'cek-versi', message: 'Pembaruan tersedia: ' + localHead.slice(0, 7) + ' → ' + remote.sha.slice(0, 7) + (remote.message ? ' — ' + remote.message : ''), detail: '' });
  }
  return getState();
}

function makeBackupDir() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = now.getFullYear() + pad(now.getMonth() + 1) + pad(now.getDate()) + '-' + pad(now.getHours()) + pad(now.getMinutes()) + pad(now.getSeconds());
  const dir = path.join(BACKUP_ROOT, stamp);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function backupUserData(dir) {
  const copied = [];
  const kbBackup = path.join(dir, 'knowledge');
  if (fs.existsSync(KB_DIR)) {
    fs.cpSync(KB_DIR, kbBackup, { recursive: true });
    copied.push('data/knowledge (' + fs.readdirSync(KB_DIR).filter((f) => f.endsWith('.txt')).length + ' file)');
  }
  if (fs.existsSync(ENV_PATH)) {
    fs.copyFileSync(ENV_PATH, path.join(dir, '.env'));
    copied.push('.env');
  }
  if (fs.existsSync(LICENSE_FILE_OLD)) {
    fs.copyFileSync(LICENSE_FILE_OLD, path.join(dir, 'license-state.json'));
    copied.push('data/license-state.json');
  }
  const note = [
    'Backup otomatis sebelum update bot.',
    'Waktu: ' + new Date().toISOString(),
    'Commit sebelum update: ' + (state.oldHead || '-'),
    'Bila update bermasalah, salin kembali isi folder ini ke folder bot:',
    '  knowledge/ -> data/knowledge/',
    '  .env -> .env (di folder utama bot)',
    '  license-state.json -> data/license-state.json (bila ada)',
    'Lalu restart bot (PM2: pm2 restart wa4stb).',
  ].join('\n') + '\n';
  fs.writeFileSync(path.join(dir, 'RESTORE.txt'), note);
  return copied;
}

function restoreUserData(dir) {
  const restored = [];
  const kbBackup = path.join(dir, 'knowledge');
  if (fs.existsSync(kbBackup)) {
    fs.mkdirSync(KB_DIR, { recursive: true });
    fs.cpSync(kbBackup, KB_DIR, { recursive: true });
    restored.push('data/knowledge');
  }
  const envBackup = path.join(dir, '.env');
  if (fs.existsSync(envBackup)) {
    fs.copyFileSync(envBackup, ENV_PATH);
    restored.push('.env');
  }
  const licenseBackup = path.join(dir, 'license-state.json');
  if (fs.existsSync(licenseBackup)) {
    fs.copyFileSync(licenseBackup, LICENSE_FILE_OLD);
    restored.push('data/license-state.json');
  }
  return restored;
}

function fileHash(file) {
  try {
    return require('crypto').createHash('sha1').update(fs.readFileSync(file)).digest('hex');
  } catch (e) {
    return '';
  }
}

async function detectPm2() {
  // pm2 pid <nama> mencetak PID bila proses dikelola PM2.
  for (const pm2cmd of ['pm2', 'npx']) {
    const args = pm2cmd === 'pm2' ? ['pid', 'wa4stb'] : ['pm2', 'pid', 'wa4stb'];
    const r = await run(pm2cmd, args, { timeout: 20000 });
    if (r.ok && r.stdout) return { available: true, via: pm2cmd };
  }
  return { available: false, via: '' };
}

// Migrasikan lisensi lama ke format baru.
//   - 'migrated'    : license-state.json disalin ke access-state.json.
//   - 'already-new' : access-state.json sudah ada — jangan timpa.
//   - 'none'        : tidak ada lisensi lama — tidak ada yang dibuat.
//   - 'invalid'     : file lama tidak bisa dibaca / tanpa key yang valid.
// Nilai key TIDAK PERNAH ditulis ke log.
function migrateLicense() {
  if (fs.existsSync(LICENSE_FILE_NEW)) return 'already-new';
  if (!fs.existsSync(LICENSE_FILE_OLD)) return 'none';
  try {
    const oldState = JSON.parse(fs.readFileSync(LICENSE_FILE_OLD, 'utf-8'));
    if (!oldState || typeof oldState.key !== 'string' || !oldState.key) return 'invalid';
    const migrated = {
      key: oldState.key,
      expires_at: (typeof oldState.expires_at === 'string' && oldState.expires_at)
        ? oldState.expires_at
        : new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    };
    fs.writeFileSync(LICENSE_FILE_NEW, JSON.stringify(migrated, null, 2));
    return 'migrated';
  } catch (e) {
    return 'invalid';
  }
}

let running = false;

async function runUpdate() {
  if (running) return { ...state, message: 'Update sedang berjalan. Tunggu sampai selesai.' };
  running = true;
  setState({ status: 'running', step: 'mulai', message: 'Update dimulai...', detail: '', startedAt: new Date().toISOString(), backupDir: '', packageChanged: false });
  const fail = (step, message, detail = '') => {
    log('error', 'updater', 'Update gagal di langkah ' + step + ': ' + message);
    setState({ status: 'failed', step, message, detail });
    running = false;
    return getState();
  };

  try {
    // 0. Prasyarat: git + repo + remote sudah diketahui.
    const gitCheck = await run('git', ['--version'], { timeout: 15000 });
    if (!gitCheck.ok) return fail('prasyarat', 'Git tidak ditemukan di perangkat ini. Ikuti panduan update manual di INSTALL.md.');
    state.oldHead = await getLocalHead();
    if (!state.oldHead) return fail('prasyarat', 'Folder ini bukan repo git. Ikuti panduan instal baru di INSTALL.md.');

    // 1. Backup otomatis SEBELUM perintah git apa pun.
    setState({ step: 'backup', message: 'Membackup data Anda (KB + .env)...' });
    const backupDir = makeBackupDir();
    state.backupDir = backupDir;
    let copied = [];
    try {
      copied = backupUserData(backupDir);
    } catch (e) {
      return fail('backup', 'Gagal membuat backup: ' + e.message + '. Update dibatalkan, tidak ada yang diubah.');
    }
    log('info', 'updater', 'Backup dibuat di ' + backupDir + ': ' + copied.join(', '));
    const pkgBefore = fileHash(path.join(ROOT_DIR, 'package.json'));

    // 2. Ambil kode terbaru, lalu ganti SEMUA file terlacak ke versi repo.
    //    reset --hard dipilih karena `git pull` gagal bila file KB pengguna
    //    sudah diubah lewat dashboard (file KB memang terlacak di git).
    //    Data pengguna aman karena sudah di-backup dan dipulihkan di langkah 3.
    setState({ step: 'git-fetch', message: 'Mengunduh kode terbaru dari GitHub...' });
    const fetchRes = await run('git', ['fetch', 'origin', BRANCH], { timeout: 120000 });
    if (!fetchRes.ok) {
      return fail('git-fetch', 'Gagal mengunduh dari GitHub: ' + tail(fetchRes.stderr || fetchRes.stdout), 'Backup Anda aman di ' + backupDir + '. Coba lagi nanti atau ikuti panduan manual di INSTALL.md.');
    }
    setState({ step: 'git-reset', message: 'Mengganti file bot ke versi terbaru...' });
    const resetRes = await run('git', ['reset', '--hard', 'origin/' + BRANCH], { timeout: 120000 });
    if (!resetRes.ok) {
      restoreUserData(backupDir);
      return fail('git-reset', 'Gagal menerapkan kode baru: ' + tail(resetRes.stderr || resetRes.stdout), 'Data Anda sudah dipulihkan dari backup di ' + backupDir + '.');
    }

    // 3. Pulihkan data pengguna (KB + .env) bila tertimpa.
    setState({ step: 'restore', message: 'Mengembalikan data Anda (KB + .env)...' });
    let restored = [];
    try {
      restored = restoreUserData(backupDir);
    } catch (e) {
      return fail('restore', 'Kode baru sudah terpasang, TAPI gagal mengembalikan data Anda: ' + e.message, 'Pulihkan manual dari backup di ' + backupDir + ' (lihat RESTORE.txt di dalamnya).');
    }
    state.localHead = await getLocalHead();

    // 3b. Migrasikan lisensi lama ke format baru (bila ada) — supaya
    //     pengguna lama tidak perlu klaim ulang setelah update. Migrasi
    //     yang gagal TIDAK menggagalkan update; pengguna tinggal ambil
    //     lisensi baru lewat "Ambil Lisensi" bila bot tidak merespons.
    setState({ step: 'migrasi-lisensi', message: 'Memigrasikan lisensi lama (bila ada)...' });
    let licenseNote = '';
    try {
      const mig = migrateLicense();
      if (mig === 'migrated') licenseNote = 'Lisensi lama dimigrasikan — tidak perlu klaim ulang.';
      else if (mig === 'already-new') licenseNote = 'Lisensi baru sudah ada, migrasi dilewati.';
      else if (mig === 'none') licenseNote = 'Tidak ada lisensi lama, migrasi dilewati.';
      else licenseNote = 'File lisensi lama tidak bisa dibaca — ambil lisensi baru lewat "Ambil Lisensi" bila bot tidak merespons.';
      log('info', 'updater', 'Migrasi lisensi: ' + mig);
    } catch (e) {
      licenseNote = 'Migrasi lisensi gagal — ambil lisensi baru lewat "Ambil Lisensi" bila bot tidak merespons.';
      log('error', 'updater', 'Migrasi lisensi gagal: ' + e.message);
    }
    state.licenseNote = licenseNote;

    // 4. npm install hanya bila package.json berubah.
    const pkgAfter = fileHash(path.join(ROOT_DIR, 'package.json'));
    state.packageChanged = pkgBefore !== pkgAfter;
    if (state.packageChanged) {
      setState({ step: 'npm-install', message: 'package.json berubah — menginstal paket baru (bisa 1–3 menit)...' });
      const npmRes = await run('npm', ['install', '--no-audit', '--no-fund'], { timeout: 300000 });
      if (!npmRes.ok) {
        return fail('npm-install', 'Kode baru sudah terpasang, TAPI npm install gagal: ' + tail(npmRes.stderr || npmRes.stdout, 8), 'Data Anda aman (dipulihkan dari backup). Jalankan manual: npm install — lalu restart bot.');
      }
    } else {
      log('info', 'updater', 'package.json tidak berubah, npm install dilewati.');
    }

    // 5. Restart: PM2 bila tersedia, kalau tidak — instruksi manual.
    const pm2 = await detectPm2();
    state.pm2Available = pm2.available;
    if (!pm2.available) {
      setState({ status: 'needs-manual-restart', step: 'selesai', message: 'Update selesai — kode baru sudah terpasang. Bot TIDAK restart otomatis karena tidak dijalankan lewat PM2. ' + (state.licenseNote || ''), detail: 'Restart manual: bila pakai PM2 jalankan "pm2 restart wa4stb". Bila jalan lewat "npm start", hentikan (Ctrl+C) lalu jalankan lagi. Setelah restart, tekan Start Bot di dashboard.' });
      running = false;
      return getState();
    }
    setState({ status: 'restarting', step: 'restart', message: 'Update selesai — bot sedang di-restart... ' + (state.licenseNote || ''), detail: 'Tunggu sekitar 10 detik, lalu refresh halaman ini. Setelah itu tekan Start Bot bila WhatsApp belum terhubung.' });
    // Balasan HTTP sudah terkirim sebelum baris ini (route membalas dulu);
    // restart dijadwalkan singkat setelahnya supaya proses sempat menjawab.
    setTimeout(() => {
      execFile(cmd(pm2.via === 'pm2' ? 'pm2' : 'npx'), pm2.via === 'pm2' ? ['restart', 'wa4stb'] : ['pm2', 'restart', 'wa4stb'], { cwd: ROOT_DIR, windowsHide: true }, () => {});
    }, 1500);
    running = false;
    return getState();
  } catch (e) {
    return fail('tak-terduga', 'Terjadi kesalahan: ' + e.message, state.backupDir ? 'Backup Anda ada di ' + state.backupDir + '.' : '');
  }
}

module.exports = { checkForUpdate, runUpdate, getState, getLocalHead };
