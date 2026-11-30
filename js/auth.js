// Auth module: 100% offline Username/Password lock, SHA-256 hashing aur 4-digit PIN recovery manage karta hai

import {
  AUTH_PROFILE_KEY,
  normalizeAuthProfile,
  readAuthProfileFromStorage,
  removeAuthProfileFromStorage,
  writeAuthProfileToStorage,
} from './storage.js';

export { AUTH_PROFILE_KEY };

const LEGACY_SESSION_UNLOCK_KEY = 'cds_bca_session_unlocked_v1';
const PERSIST_UNLOCK_KEY = 'cds_bca_persist_unlocked_v1';
const MANUAL_LOCK_KEY = 'cds_bca_manual_locked_v1';

// In-memory unlock flag (page refresh ya app reopen par Auto-Lock ON ho toh hamesha Login screen dikhaye)
let memorySessionUnlocked = false;

function encodeUtf8Bytes(inputStr) {
  const str = String(inputStr);
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(str);
  }
  const utf8 = unescape(encodeURIComponent(str));
  const out = new Uint8Array(utf8.length);
  for (let i = 0; i < utf8.length; i += 1) {
    out[i] = utf8.charCodeAt(i);
  }
  return out;
}

// Pure JS SHA-256 fallback (non-HTTPS local Wi-Fi URLs par jaha crypto.subtle undefined hota hai)
export function sha256PureJsHex(inputStr) {
  const bytes = encodeUtf8Bytes(inputStr);
  const K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);

  const H = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);

  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;

  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  const W = new Uint32Array(64);
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      W[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(W[i - 15], 7) ^ rotr(W[i - 15], 18) ^ (W[i - 15] >>> 3);
      const s1 = rotr(W[i - 2], 17) ^ rotr(W[i - 2], 19) ^ (W[i - 2] >>> 10);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
    }

    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ ((~e) & g);
      const temp1 = (h + S1 + ch + K[i] + W[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    H[0] = (H[0] + a) >>> 0;
    H[1] = (H[1] + b) >>> 0;
    H[2] = (H[2] + c) >>> 0;
    H[3] = (H[3] + d) >>> 0;
    H[4] = (H[4] + e) >>> 0;
    H[5] = (H[5] + f) >>> 0;
    H[6] = (H[6] + g) >>> 0;
    H[7] = (H[7] + h) >>> 0;
  }

  return Array.from(H, (word) => word.toString(16).padStart(8, '0')).join('');
}

// Password aur PIN ko SHA-256 me hash karta hai (Web Crypto API + synchronous Pure-JS fallback ke saath)
export async function sha256Hex(text) {
  if (typeof crypto !== 'undefined' && crypto.subtle && typeof crypto.subtle.digest === 'function') {
    try {
      const encoded = encodeUtf8Bytes(text);
      const digest = await crypto.subtle.digest('SHA-256', encoded);
      return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
    } catch {
      // Non-HTTPS context fallback
    }
  }
  return sha256PureJsHex(text);
}

// Synchronous SHA-256 hash helper (non-HTTPS environments me direct deterministic hashing ke liye)
export function sha256SyncHex(text) {
  return sha256PureJsHex(text);
}

// Random salt generate karta hai taaki stored hash safe rahe
export function generateSalt() {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const arr = new Uint8Array(12);
    crypto.getRandomValues(arr);
    return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
  }
  return `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export async function hashSecret(secret, salt) {
  return sha256Hex(`${salt}:${String(secret)}`);
}

// Dedicated localStorage key me authProfile read/save/verify karta hai
export function loadOfflineAuthProfile() {
  return readAuthProfileFromStorage();
}

export function persistOfflineAuthProfile(profile) {
  const res = writeAuthProfileToStorage(profile);
  if (!res.ok) {
    throw new Error(res.error || 'Offline profile localStorage me verify nahi ho saki.');
  }
  return res.profile;
}

export function clearOfflineAuthProfile() {
  return removeAuthProfileFromStorage();
}

// Naya offline authProfile object banata hai (hashed password + hashed 4-digit PIN ke saath)
export async function createAuthProfile({ displayName, username, password, recoveryPin, autoLockOnOpen = true }) {
  const cleanName = String(displayName || '').trim().slice(0, 60);
  const cleanUser = String(username || '').trim().slice(0, 40);
  const cleanPin = String(recoveryPin || '').trim();

  if (!cleanName || !cleanUser) {
    throw new Error('Display Name aur Username dono zaroori hain.');
  }
  if (!password || String(password).length < 4) {
    throw new Error('Password kam se kam 4 characters ka hona chahiye.');
  }
  if (!/^\d{4}$/.test(cleanPin)) {
    throw new Error('Recovery PIN exact 4 digits ka hona chahiye.');
  }

  const salt = generateSalt();
  const passwordHash = await hashSecret(password, salt);
  const pinHash = await hashSecret(cleanPin, salt);
  const now = Date.now();
  const autoLock = Boolean(autoLockOnOpen);

  return {
    displayName: cleanName,
    username: cleanUser,
    salt,
    passwordHash,
    pinHash,
    autoLock,
    autoLockOnOpen: autoLock,
    createdAt: now,
    updatedAt: now,
  };
}

// Profile create karke turant dedicated localStorage key me save aur verify karta hai
export async function createAndPersistAuthProfile(input) {
  const profile = await createAuthProfile(input);
  return persistOfflineAuthProfile(profile);
}

// Login ke waqt username aur hashed password verify karta hai
export async function verifyCredentials(authProfile, username, password) {
  if (!authProfile || !authProfile.username || !authProfile.passwordHash) {
    return false;
  }
  const cleanInputUser = String(username || '').trim().toLowerCase();
  const storedUser = String(authProfile.username).trim().toLowerCase();
  if (cleanInputUser !== storedUser) {
    return false;
  }
  const candidateHash = await hashSecret(password, authProfile.salt || '');
  return candidateHash === authProfile.passwordHash;
}

// Forgot password ke waqt 4-digit Recovery PIN verify karke naya password hash set karta hai
export async function resetPasswordWithPin(authProfile, pinInput, newPassword) {
  if (!authProfile || !authProfile.pinHash) {
    return { ok: false, error: 'Koi offline profile nahi mili.' };
  }
  const cleanPin = String(pinInput || '').trim();
  if (!/^\d{4}$/.test(cleanPin)) {
    return { ok: false, error: '4 digits ka valid Recovery PIN enter karein.' };
  }
  if (!newPassword || String(newPassword).length < 4) {
    return { ok: false, error: 'Naya password kam se kam 4 characters ka hona chahiye.' };
  }

  const candidatePinHash = await hashSecret(cleanPin, authProfile.salt || '');
  if (candidatePinHash !== authProfile.pinHash) {
    return { ok: false, error: 'Recovery PIN galat hai.' };
  }

  const newSalt = generateSalt();
  const newPasswordHash = await hashSecret(newPassword, newSalt);
  const newPinHash = await hashSecret(cleanPin, newSalt);

  return {
    ok: true,
    profile: {
      ...authProfile,
      salt: newSalt,
      passwordHash: newPasswordHash,
      pinHash: newPinHash,
      updatedAt: Date.now(),
    },
  };
}

// Settings se Display Name, Username ya Password update karta hai
export async function updateSecurityProfile(authProfile, { displayName, username, currentPassword, newPassword }) {
  if (!authProfile) {
    return { ok: false, error: 'Profile maujood nahi hai.' };
  }
  const validCurrent = await verifyCredentials(authProfile, authProfile.username, currentPassword);
  if (!validCurrent) {
    return { ok: false, error: 'Current password galat hai.' };
  }

  const cleanName = String(displayName || '').trim().slice(0, 60);
  const cleanUser = String(username || '').trim().slice(0, 40);
  if (!cleanName || !cleanUser) {
    return { ok: false, error: 'Display Name aur Username khali nahi ho sakte.' };
  }

  let updatedHash = authProfile.passwordHash;
  if (newPassword && String(newPassword).length > 0) {
    if (String(newPassword).length < 4) {
      return { ok: false, error: 'Naya password kam se kam 4 characters ka rakhein.' };
    }
    updatedHash = await hashSecret(newPassword, authProfile.salt || '');
  }

  return {
    ok: true,
    profile: {
      ...authProfile,
      displayName: cleanName,
      username: cleanUser,
      passwordHash: updatedHash,
      updatedAt: Date.now(),
    },
  };
}

// Session unlock / lock state helpers (data delete kiye bina lock screen control karte hain)
export function markSessionUnlocked(autoLockOnOpen = true) {
  memorySessionUnlocked = true;
  try {
    sessionStorage.removeItem(LEGACY_SESSION_UNLOCK_KEY);
    localStorage.removeItem(MANUAL_LOCK_KEY);
    if (!autoLockOnOpen) {
      localStorage.setItem(PERSIST_UNLOCK_KEY, '1');
    } else {
      localStorage.removeItem(PERSIST_UNLOCK_KEY);
    }
  } catch {
    // ignore storage restriction
  }
}

export function markSessionLocked() {
  memorySessionUnlocked = false;
  try {
    sessionStorage.removeItem(LEGACY_SESSION_UNLOCK_KEY);
    localStorage.removeItem(PERSIST_UNLOCK_KEY);
    localStorage.setItem(MANUAL_LOCK_KEY, '1');
  } catch {
    // ignore
  }
}

export function clearLockSessionFlags() {
  memorySessionUnlocked = false;
  try {
    sessionStorage.removeItem(LEGACY_SESSION_UNLOCK_KEY);
    localStorage.removeItem(PERSIST_UNLOCK_KEY);
    localStorage.removeItem(MANUAL_LOCK_KEY);
  } catch {
    // ignore
  }
}

export function isAppLocked(authProfile) {
  const profile = normalizeAuthProfile(authProfile) || loadOfflineAuthProfile();
  if (!profile) return true; // First-time setup screen dikhana zaroori hai
  const autoLockEnabled = profile.autoLockOnOpen !== false && profile.autoLock !== false;
  try {
    if (localStorage.getItem(MANUAL_LOCK_KEY) === '1') return true;
    if (memorySessionUnlocked) return false;
    if (!autoLockEnabled && localStorage.getItem(PERSIST_UNLOCK_KEY) === '1') {
      return false;
    }
    if (!autoLockEnabled) {
      return false;
    }
  } catch {
    return !memorySessionUnlocked;
  }
  return true;
}
