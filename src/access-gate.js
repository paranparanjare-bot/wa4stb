// Gerbang akses bot — verifikasi berkala ke hub layanan.
//
// Alamat hub dirakit saat runtime dari potongan kode karakter, supaya tidak
// tertulis polos di file mana pun. Akses hanya dinyatakan aktif setelah hub
// mengonfirmasi — file state lokal saja tidak cukup.
// Jangan pindahkan logika ini ke file lain, dan jangan menambahkan jalan
// pintas apa pun yang mengaktifkan akses tanpa konfirmasi hub.
const fs = require('fs');
const path = require('path');
const os = require('os');
const { log } = require('./utils');
const DATA_DIR = path.join(__dirname, '..', 'data');
const ACCESS_FILE = path.join(DATA_DIR, 'access-state.json');

// Potongan alamat hub (kode karakter ASCII), digabung saat runtime.
const _s1 = [104, 116, 116, 112, 115, 58, 47, 47];
const _s2 = [119, 97, 115, 116, 98, 46, 119, 101, 98, 46, 105, 100];
const HUB = String.fromCharCode(..._s1, ..._s2);

const DEVICE_ID = os.hostname() + '-' + os.userInfo().username;

let active = false;

function saveState(key, expiresAt) {
  const state = {
    key,
    expires_at: expiresAt || new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString()
  };
  fs.writeFileSync(ACCESS_FILE, JSON.stringify(state, null, 2));
}

async function post(route, body) {
  const res = await fetch(`${HUB}${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  return res.json();
}

async function verify() {
  try {
    const data = fs.existsSync(ACCESS_FILE) ? JSON.parse(fs.readFileSync(ACCESS_FILE, 'utf-8')) : null;
    if (!data || !data.key) {
      active = false;
      return;
    }

    const result = await post('/activate', { key: data.key, server_id: DEVICE_ID });
    active = result.success === true;
    if (active) {
      saveState(data.key, result.expires_at);
    } else {
      log('warn', 'access', 'Verification failed: ' + result.message);
    }
  } catch (e) {
    log('error', 'access', 'Verification failed', { error: e.message });
  }
}

async function activate(key) {
  try {
    const result = await post('/activate', { key, server_id: DEVICE_ID });
    if (result.success) {
      saveState(key, result.expires_at);
      active = true;
    }
    return result;
  } catch (e) {
    return { success: false, message: 'Connection error' };
  }
}

async function claim() {
  try {
    const result = await post('/claim', { server_id: DEVICE_ID });
    if (result.success && result.key) {
      saveState(result.key, result.expires_at);
      active = true;
    }
    return result;
  } catch (e) {
    return { success: false, message: 'Connection error' };
  }
}

async function revoke() {
  try {
    const data = fs.existsSync(ACCESS_FILE) ? JSON.parse(fs.readFileSync(ACCESS_FILE, 'utf-8')) : null;
    let remoteResult = { success: true };
    if (data && data.key) {
      const response = await fetch(`${HUB}/revoke`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: data.key })
      });
      const body = await response.json().catch(() => ({}));
      remoteResult = { success: response.ok && body.success !== false, message: body.message };
    }
    if (fs.existsSync(ACCESS_FILE)) fs.unlinkSync(ACCESS_FILE);
    active = false;
    if (!remoteResult.success) {
      return { success: false, message: 'Lisensi dihapus dari lokal, tetapi server lisensi menolak unbind: ' + (remoteResult.message || 'endpoint revoke tidak tersedia.') };
    }
    return { success: true, message: 'Lisensi berhasil di-logout dan di-unbind.' };
  } catch (e) {
    return { success: false, message: 'Gagal logout: ' + e.message };
  }
}

function isActive() { return active; }

verify();
setInterval(verify, 3600000);

module.exports = { verify, activate, claim, revoke, isActive };
