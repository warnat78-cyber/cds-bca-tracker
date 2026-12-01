// Auth module: Multi-user 100% offline Username/Password lock, SHA-256 hashing aur 4-digit PIN recovery manage karta hai

import {
  ACTIVE_USER_KEY,
  AUTH_PROFILE_KEY,
  USERS_LIST_KEY,
  createId,
  mergeUsersLists,
  normalizeAuthProfile,
  normalizeUsersList,
  readActiveUserFromStorage,
  readUsersListFromStorage,
  removeAuthProfileFromStorage,
  writeAuthProfileToStorage,
  writeUsersListToStorage,
} from './storage.js';

export { ACTIVE_USER_KEY, AUTH_PROFILE_KEY, USERS_LIST_KEY };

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

// Multi-user localStorage read/save/verify helpers
export function loadUsersList() {
  return readUsersListFromStorage();
}

export function saveUsersList(usersList) {
  const res = writeUsersListToStorage(usersList);
  if (!res.ok) {
    throw new Error(res.error || 'Users list localStorage me verify nahi ho saki.');
  }
  return res.users;
}

export function findUserByUsername(usersList, username) {
  const q = String(username || '').trim().toLowerCase();
  if (!q) return null;
  const list = normalizeUsersList(usersList);
  return list.find((u) => u.username.trim().toLowerCase() === q) || null;
}

export function loadActiveUser() {
  return readActiveUserFromStorage();
}

export function loadOfflineAuthProfile() {
  return readActiveUserFromStorage();
}

export function persistOfflineAuthProfile(profile) {
  const clean = normalizeAuthProfile(profile);
  if (!clean) {
    throw new Error('Invalid auth profile data.');
  }
  const existingUsers = readUsersListFromStorage();
  const merged = mergeUsersLists(existingUsers, [clean]);
  saveUsersList(merged);

  const res = writeAuthProfileToStorage(clean);
  if (!res.ok) {
    throw new Error(res.error || 'Active user localStorage me verify nahi ho saka.');
  }
  return res.profile;
}

export function clearOfflineAuthProfile() {
  return removeAuthProfileFromStorage();
}

// Naya offline user profile object banata hai (exact capitalization display + unique ID ke saath)
export async function createAuthProfile({ displayName, username, password, recoveryPin, autoLockOnOpen = true }) {
  const cleanName = String(displayName || '').trim().slice(0, 80);
  const cleanUser = String(username || '').trim().slice(0, 60);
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
    id: createId('usr'),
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

// Multi-user registration: duplicate lowercase check karke cds_bca_users_list aur cds_bca_active_user me save + verify karta hai
export async function registerUserOffline({ displayName, username, password, recoveryPin, autoLock = true }) {
  const cleanUser = String(username || '').trim();
  const currentUsers = loadUsersList();
  if (findUserByUsername(currentUsers, cleanUser)) {
    throw new Error(`Username "${cleanUser}" pehle se registered hai. Login tab se sign in karein ya naya username chunein.`);
  }

  const newUser = await createAuthProfile({
    displayName,
    username: cleanUser,
    password,
    recoveryPin,
    autoLockOnOpen: autoLock,
  });

  const nextUsers = [...currentUsers, newUser];
  const savedUsers = saveUsersList(nextUsers);
  const verifiedActive = writeAuthProfileToStorage(newUser);
  if (!verifiedActive.ok) {
    throw new Error(verifiedActive.error || 'Active user save verify nahi hua.');
  }
  return {
    user: verifiedActive.profile,
    usersList: savedUsers,
  };
}

// Legacy single-profile wrapper jo multi-user list aur active user dono update karta hai
export async function createAndPersistAuthProfile(input) {
  const { user } = await registerUserOffline(input);
  return user;
}

// Single user credentials check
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

// Multi-user login: saved users list me case-insensitive username dhoondh kar password verify karta hai
export async function authenticateUser(usersList, username, password) {
  const users = normalizeUsersList(usersList);
  const effectiveList = users.length > 0 ? users : loadUsersList();
  if (effectiveList.length === 0) {
    return { ok: false, error: 'Abhi koi saved user nahi hai. Pehle Create New User karein.' };
  }
  const matched = findUserByUsername(effectiveList, username);
  if (!matched) {
    return { ok: false, error: 'Ye username is device par registered nahi hai.' };
  }
  const candidateHash = await hashSecret(password, matched.salt || '');
  if (candidateHash !== matched.passwordHash) {
    return { ok: false, error: 'Password galat hai.' };
  }
  const savedActive = writeAuthProfileToStorage(matched);
  return { ok: true, user: savedActive.ok ? savedActive.profile : matched };
}

// Forgot password: kisi bhi saved user ka password uske 4-digit Recovery PIN se offline reset karta hai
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

export async function resetUserPasswordWithPin(usersList, targetUsername, pinInput, newPassword) {
  const effectiveUsers = normalizeUsersList(usersList);
  const list = effectiveUsers.length > 0 ? effectiveUsers : loadUsersList();
  const target = findUserByUsername(list, targetUsername) || loadActiveUser() || list[0];
  if (!target) {
    return { ok: false, error: 'Reset karne ke liye koi saved user nahi mila.' };
  }
  const res = await resetPasswordWithPin(target, pinInput, newPassword);
  if (!res.ok) return res;

  const updatedUsers = list.map((u) =>
    u.username.toLowerCase() === res.profile.username.toLowerCase() ? res.profile : u
  );
  const savedUsers = saveUsersList(updatedUsers);
  const currentActive = loadActiveUser();
  if (currentActive && currentActive.username.toLowerCase() === res.profile.username.toLowerCase()) {
    writeAuthProfileToStorage(res.profile);
  }
  return { ok: true, profile: res.profile, usersList: savedUsers };
}

// Settings se active user ka Display Name, Username ya Password update karta hai (duplicate check ke saath)
export async function updateSecurityProfile(authProfile, { displayName, username, currentPassword, newPassword }) {
  if (!authProfile) {
    return { ok: false, error: 'Profile maujood nahi hai.' };
  }
  const validCurrent = await verifyCredentials(authProfile, authProfile.username, currentPassword);
  if (!validCurrent) {
    return { ok: false, error: 'Current password galat hai.' };
  }

  const cleanName = String(displayName || '').trim().slice(0, 80);
  const cleanUser = String(username || '').trim().slice(0, 60);
  if (!cleanName || !cleanUser) {
    return { ok: false, error: 'Display Name aur Username khali nahi ho sakte.' };
  }

  const existingUsers = loadUsersList();
  const collidingUser = existingUsers.find(
    (u) =>
      u.username.toLowerCase() === cleanUser.toLowerCase() &&
      u.username.toLowerCase() !== authProfile.username.toLowerCase()
  );
  if (collidingUser) {
    return { ok: false, error: `Username "${cleanUser}" kisi aur local account ke paas pehle se hai.` };
  }

  let updatedHash = authProfile.passwordHash;
  if (newPassword && String(newPassword).length > 0) {
    if (String(newPassword).length < 4) {
      return { ok: false, error: 'Naya password kam se kam 4 characters ka rakhein.' };
    }
    updatedHash = await hashSecret(newPassword, authProfile.salt || '');
  }

  const updatedProfile = {
    ...authProfile,
    displayName: cleanName,
    username: cleanUser,
    passwordHash: updatedHash,
    updatedAt: Date.now(),
  };

  const nextUsers = existingUsers.length > 0
    ? existingUsers.map((u) =>
        u.username.toLowerCase() === authProfile.username.toLowerCase() ? updatedProfile : u
      )
    : [updatedProfile];
  const savedUsers = saveUsersList(nextUsers);
  writeAuthProfileToStorage(updatedProfile);

  return {
    ok: true,
    profile: updatedProfile,
    usersList: savedUsers,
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

export function isAppLocked(authProfile, usersList = null) {
  const users = Array.isArray(usersList) && usersList.length > 0 ? usersList : loadUsersList();
  const profile = normalizeAuthProfile(authProfile) || loadActiveUser() || (users.length === 1 ? users[0] : null);
  if (users.length === 0 && !profile) return true; // First-time setup screen dikhana zaroori hai
  try {
    if (localStorage.getItem(MANUAL_LOCK_KEY) === '1') return true;
    if (memorySessionUnlocked && profile) return false;
    const autoLockEnabled = !profile || (profile.autoLockOnOpen !== false && profile.autoLock !== false);
    if (profile && !autoLockEnabled && localStorage.getItem(PERSIST_UNLOCK_KEY) === '1') {
      return false;
    }
    if (profile && !autoLockEnabled) {
      return false;
    }
  } catch {
    return !(memorySessionUnlocked && profile);
  }
  return true;
}
