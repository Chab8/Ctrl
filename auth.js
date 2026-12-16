// supabase-js 2.118.0 (UMD) is served from ./vendor and loaded by a deferred <script> right
// before this module: one same-origin file instead of a chain of CDN module imports.
const { createClient } = window.supabase;

const SUPABASE_URL = 'https://oebzfnhiosrlmardyasi.supabase.co';
const SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_xnM66NOtkH64-rvcKviwhQ_cBa6h-ec';
const supabase = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
  auth: { autoRefreshToken: true, persistSession: true, detectSessionInUrl: true, storage: window.localStorage }
});
window.ctrlSupabase = supabase;

const DATA_KEYS = [
  'ctrl.personal.v1',
  'ctrl.notes.v1',
  'ctrl.study.v1',
  'ctrl.weather.location.v1',
  'ctrl.cuisine.personal.v1',
  'ctrl.cuisine.favorites.v1'
];
const MIGRATION_OWNER_KEY = 'ctrl.cloud.migration-owner.v1';
// Whose cloud snapshot is currently stored in this browser's localStorage. Kept in
// localStorage (not sessionStorage) so opening Ctrl in a new tab does not force a reload.
const SESSION_USER_KEY = 'ctrl.cloud.active-user.v1';
const AUTH_STORAGE_KEY = 'sb-' + new URL(SUPABASE_URL).hostname.split('.')[0] + '-auth-token';
const CLOUD_TABLE = 'ctrl_user_data';
const originalSetItem = Storage.prototype.setItem;
const originalRemoveItem = Storage.prototype.removeItem;
let activeUserId = null;
let initializingUserId = null;
let initializePromise = null;
let cloudReady = false;
// Set while the app is shown from the local copy of a known user before the cloud
// snapshot arrives; writes made in that window are queued and win over the snapshot.
let optimisticUserId = null;
let syncTimer = null;
let syncQueue = Promise.resolve();
let suppressSync = false;
let lastLocalDataWriteAt = 0;
const pendingChanges = {};
const cloudData = {};

function equalValue(a, b) { return a === b; }
function localValue(key) {
  try { return window.localStorage.getItem(key); } catch { return null; }
}
function applyCloudData(data) {
  suppressSync = true;
  let changed = false;
  try {
    DATA_KEYS.forEach(key => {
      const next = Object.prototype.hasOwnProperty.call(data, key) ? String(data[key]) : null;
      const previous = localValue(key);
      if (next === null) {
        if (previous !== null) { window.localStorage.removeItem(key); changed = true; }
      } else if (!equalValue(previous, next)) {
        originalSetItem.call(window.localStorage, key, next);
        changed = true;
      }
    });
  } finally { suppressSync = false; }
  return changed;
}
function storedUserId() {
  try {
    return window.localStorage.getItem(SESSION_USER_KEY) || window.sessionStorage.getItem(SESSION_USER_KEY);
  } catch { return null; }
}
// The signed-in user according to supabase-js' own stored session, read synchronously so the
// first paint can be decided without waiting for the network or the auth client.
function storedSessionUserId() {
  try {
    const stored = JSON.parse(window.localStorage.getItem(AUTH_STORAGE_KEY) || 'null');
    return stored && stored.refresh_token && stored.user && stored.user.id ? String(stored.user.id) : null;
  } catch { return null; }
}
function scheduleCloudSync(key, value, remove = false) {
  if (suppressSync || !DATA_KEYS.includes(key)) return;
  if (!cloudReady && optimisticUserId) {
    pendingChanges[key] = remove ? null : String(value);
    return;
  }
  if (!cloudReady || !activeUserId) return;
  pendingChanges[key] = remove ? null : String(value);
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => { flushCloudChanges().catch(() => {}); }, 450);
}

// Keep localStorage writes from app modules synchronized with the signed-in user's cloud data.
Storage.prototype.setItem = function(key, value) {
  originalSetItem.call(this, key, value);
  if (this === window.localStorage) {
    const storageKey = String(key);
    if (DATA_KEYS.includes(storageKey) && !suppressSync) lastLocalDataWriteAt = Date.now();
    scheduleCloudSync(storageKey, String(value), false);
  }
};
Storage.prototype.removeItem = function(key) {
  originalRemoveItem.call(this, key);
  if (this === window.localStorage) scheduleCloudSync(String(key), null, true);
};

window.ctrlSyncNow = function() {
  clearTimeout(syncTimer);
  syncTimer = null;
  return flushCloudChanges();
};

function flushCloudChanges() {
  clearTimeout(syncTimer);
  syncTimer = null;
  if (!cloudReady || !activeUserId) return Promise.resolve();
  const changes = { ...pendingChanges };
  Object.keys(pendingChanges).forEach(k => delete pendingChanges[k]);
  if (!Object.keys(changes).length) return syncQueue;
  const userId = activeUserId;
  const operation = syncQueue.then(async () => {
    if (!cloudReady || activeUserId !== userId) throw new Error('La sesión cambió antes de guardar los datos.');
    const upserts = {};
    const deletedKeys = [];
    Object.entries(changes).forEach(([changedKey, changedValue]) => {
      if (changedValue === null) deletedKeys.push(changedKey);
      else upserts[changedKey] = changedValue;
    });
    const { error } = await supabase.rpc('ctrl_merge_user_data', {
      p_changes: upserts, p_deleted_keys: deletedKeys
    });
    if (error) throw error;
    Object.entries(upserts).forEach(([k, value]) => { cloudData[k] = value; });
    deletedKeys.forEach(k => delete cloudData[k]);
    window.dispatchEvent(new CustomEvent('ctrl:sync-ok'));
  });
  syncQueue = operation.catch(error => {
    console.error('[Ctrl] No se pudieron sincronizar los datos:', error);
    if (activeUserId === userId) {
      Object.entries(changes).forEach(([key, value]) => {
        if (!Object.prototype.hasOwnProperty.call(pendingChanges, key)) pendingChanges[key] = value;
      });
      if (!syncTimer) syncTimer = setTimeout(() => { flushCloudChanges().catch(() => {}); }, 5000);
    }
    window.dispatchEvent(new CustomEvent('ctrl:sync-error', { detail: { message: error.message } }));
  });
  return operation;
}

async function initializeUser(user) {
  if (!user?.id) return;
  if (activeUserId === user.id && cloudReady) { hideAuth(user); return; }
  if (initializingUserId === user.id && initializePromise) return initializePromise;
  initializingUserId = user.id;
  initializePromise = (async () => {
    // Only a different, known previous owner of the local data forces a reload. A missing
    // marker (first visit, or data saved by older versions) is the signed-in user's own data:
    // sign-out wipes the local copy, and any difference with the cloud still triggers a reload.
    const previousUserId = storedUserId();
    const userChanged = previousUserId !== null && previousUserId !== user.id;
    if (optimisticUserId !== user.id) {
      Object.keys(pendingChanges).forEach(key => delete pendingChanges[key]);
    }
    cloudReady = false;
    const { data: row, error } = await supabase.from(CLOUD_TABLE)
      .select('data').eq('user_id', user.id).maybeSingle();
    if (error) throw error;
    let data = row && row.data && typeof row.data === 'object' && !Array.isArray(row.data)
      ? { ...row.data } : null;
    if (!data) {
      let migrationOwner = null;
      let shouldSetMigrationOwner = false;
      try { migrationOwner = window.localStorage.getItem(MIGRATION_OWNER_KEY); } catch {}
      data = {};
      // Import legacy device data only once, for the first account that adopts this browser.
      if (!migrationOwner) {
        DATA_KEYS.forEach(key => {
          const value = localValue(key);
          if (value !== null) data[key] = value;
        });
        shouldSetMigrationOwner = true;
      }
      const { error: insertError } = await supabase.rpc('ctrl_merge_user_data', {
        p_changes: data, p_deleted_keys: []
      });
      if (insertError) throw insertError;
      const { data: mergedRow, error: mergedError } = await supabase.from(CLOUD_TABLE)
        .select('data').eq('user_id', user.id).maybeSingle();
      if (mergedError) throw mergedError;
      data = mergedRow && mergedRow.data && typeof mergedRow.data === 'object' ? { ...mergedRow.data } : data;
      if (shouldSetMigrationOwner) originalSetItem.call(window.localStorage, MIGRATION_OWNER_KEY, user.id);
    }
    Object.keys(cloudData).forEach(key => delete cloudData[key]);
    Object.assign(cloudData, data);
    // Local edits made while the app was shown optimistically are newer than the snapshot.
    const localEdits = { ...pendingChanges };
    Object.entries(localEdits).forEach(([key, value]) => {
      if (value === null) delete data[key];
      else data[key] = value;
    });
    activeUserId = user.id;
    const changed = applyCloudData(data);
    cloudReady = true;
    optimisticUserId = null;
    try { originalSetItem.call(window.localStorage, SESSION_USER_KEY, user.id); } catch {}
    if (Object.keys(localEdits).length) {
      try { await flushCloudChanges(); } catch {}
    }
    if (changed || userChanged) {
      // The app modules read storage during startup; reload once so every view initializes
      // from the authenticated user's cloud snapshot rather than the previous account.
      window.location.reload();
      return;
    }
    hideAuth(user);
    window.dispatchEvent(new CustomEvent('ctrl:data-ready', { detail: { userId: user.id } }));
  })().catch(error => {
    console.error('[Ctrl] No se pudieron cargar los datos de la cuenta:', error);
    cloudReady = false;
    activeUserId = null;
    optimisticUserId = null;
    showAuth();
    showMessage('No pudimos cargar tus datos guardados. Revisá tu conexión e intentá de nuevo. No se modificaron tus datos en la nube.');
  }).finally(() => {
    initializingUserId = null;
    initializePromise = null;
  });
  return initializePromise;
}

function clearAccountCache() {
  cloudReady = false;
  activeUserId = null;
  clearTimeout(syncTimer);
  syncTimer = null;
  Object.keys(pendingChanges).forEach(key => delete pendingChanges[key]);
  optimisticUserId = null;
  try { originalRemoveItem.call(window.localStorage, SESSION_USER_KEY); } catch {}
  try { window.sessionStorage.removeItem(SESSION_USER_KEY); } catch {}
  Object.keys(cloudData).forEach(key => delete cloudData[key]);
  suppressSync = true;
  try { DATA_KEYS.forEach(key => originalRemoveItem.call(window.localStorage, key)); }
  finally { suppressSync = false; }
  updateSidebarProfile(null);
}

async function refreshCloudSnapshot() {
  const userId = activeUserId;
  if (!cloudReady || !userId || syncTimer || Object.keys(pendingChanges).length) return;
  try {
    await syncQueue;
    if (!cloudReady || activeUserId !== userId || syncTimer || Object.keys(pendingChanges).length) return;
    const { data: row, error } = await supabase.from(CLOUD_TABLE)
      .select('data').eq('user_id', userId).maybeSingle();
    if (error || !row || !row.data || typeof row.data !== 'object') return;
    // A local write may happen while the snapshot request is in flight. Never apply
    // a response that was fetched before the newest local change had time to sync.
    if (!cloudReady || activeUserId !== userId || syncTimer ||
        Object.keys(pendingChanges).length ||
        Date.now() - lastLocalDataWriteAt < 1800) return;
    const next = row.data;
    const differs = DATA_KEYS.some(key => {
      const current = localValue(key);
      const remote = Object.prototype.hasOwnProperty.call(next, key) ? String(next[key]) : null;
      return current !== remote;
    });
    if (differs) {
      Object.keys(cloudData).forEach(key => delete cloudData[key]);
      Object.assign(cloudData, next);
      applyCloudData(next);
      window.location.reload();
    }
  } catch (error) {
    console.warn('[Ctrl] No se pudo actualizar la copia local desde la nube:', error);
  }
}
function showSyncNotice(message, isError) {
  let notice = document.getElementById('ctrl-cloud-sync-notice');
  if (!notice) {
    notice = document.createElement('div');
    notice.id = 'ctrl-cloud-sync-notice';
    notice.style.cssText = 'position:fixed;left:50%;bottom:18px;transform:translateX(-50%);z-index:10000;max-width:calc(100vw - 28px);padding:10px 14px;border-radius:12px;font:12px/1.45 "DM Sans",sans-serif;box-shadow:0 8px 28px #0002;text-align:center;';
    document.body.appendChild(notice);
  }
  notice.textContent = message;
  notice.style.background = isError ? '#f8e5df' : '#e8f0dc';
  notice.style.color = isError ? '#8f3f2e' : '#354a2a';
  if (!isError) setTimeout(() => notice.remove(), 1800);
}
window.addEventListener('ctrl:sync-error', () => showSyncNotice('No se pudieron sincronizar los cambios. Se volverá a intentar; mantené la sesión abierta.', true));
window.addEventListener('ctrl:sync-ok', () => {
  const notice = document.getElementById('ctrl-cloud-sync-notice');
  if (notice) notice.remove();
});
window.addEventListener('focus', refreshCloudSnapshot);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') refreshCloudSnapshot();
});
setInterval(refreshCloudSnapshot, 30000);

const root = document.createElement('div');
root.id = 'ctrl-auth-root';
root.hidden = true;
root.innerHTML = `
  <div class="ctrl-auth-backdrop">
    <main class="ctrl-auth-shell">
      <div class="ctrl-auth-brand"><span class="ctrl-auth-mark">c.</span><span>Ctrl</span></div>
      <section class="ctrl-auth-card" aria-labelledby="ctrl-auth-title">
        <p class="ctrl-auth-eyebrow" id="ctrl-auth-eyebrow">Tu espacio personal</p>
        <h1 class="ctrl-auth-title" id="ctrl-auth-title">Todo en su lugar.</h1>
        <p class="ctrl-auth-subtitle" id="ctrl-auth-subtitle">Iniciá sesión para continuar donde lo dejaste.</p>
        <form class="ctrl-auth-form" id="ctrl-auth-form">
          <div class="ctrl-auth-field" id="ctrl-auth-name-wrap" hidden>
            <label for="ctrl-auth-name">Nombre</label>
            <input id="ctrl-auth-name" name="name" autocomplete="name" placeholder="Cómo te llamás" maxlength="80">
          </div>
          <div class="ctrl-auth-field" id="ctrl-auth-email-wrap">
            <label for="ctrl-auth-email">Email</label>
            <input id="ctrl-auth-email" name="email" type="email" autocomplete="email" placeholder="vos@ejemplo.com" required>
          </div>
          <div class="ctrl-auth-field">
            <label for="ctrl-auth-password">Contraseña</label>
            <input id="ctrl-auth-password" name="password" type="password" autocomplete="current-password" placeholder="Mínimo 8 caracteres" minlength="8" required>
          </div>
          <div class="ctrl-auth-forgot" id="ctrl-auth-forgot-wrap"><button class="ctrl-auth-link" type="button" id="ctrl-auth-forgot">Olvidé mi contraseña</button></div>
          <p class="ctrl-auth-message" id="ctrl-auth-message" role="status" aria-live="polite"></p>
          <button class="ctrl-auth-submit" id="ctrl-auth-submit" type="submit"><span id="ctrl-auth-submit-text">Iniciar sesión</span><span aria-hidden="true">↗</span></button>
        </form>
        <p class="ctrl-auth-switch" id="ctrl-auth-switch">¿Todavía no tenés cuenta? <button class="ctrl-auth-link" id="ctrl-auth-toggle" type="button">Crear cuenta</button></p>
      </section>
    </main>
  </div>`;
document.body.appendChild(root);
// Decide the first screen synchronously, never leaving a blank page while waiting:
// - stored session whose data is on this device -> keep the app visible and sync in the background;
// - no stored session -> show the sign-in screen right away;
// - only an auth redirect (email link) or a different previous user waits for the auth client.
const sessionUserId = storedSessionUserId();
const previousOwnerId = storedUserId();
const authRedirect = /(?:^|[#&?])(?:access_token|code|error_description)=/.test(window.location.hash + window.location.search);
if (sessionUserId && (!previousOwnerId || previousOwnerId === sessionUserId)) {
  optimisticUserId = sessionUserId;
} else {
  document.documentElement.classList.add('ctrl-auth-pending');
  if (!sessionUserId && !authRedirect) root.hidden = false;
}

const $ = id => document.getElementById(id);
let mode = 'login';
let busy = false;

function showMessage(text, type = 'error') {
  const box = $('ctrl-auth-message');
  box.textContent = text;
  box.className = 'ctrl-auth-message show ' + type;
}
function clearMessage() {
  $('ctrl-auth-message').textContent = '';
  $('ctrl-auth-message').className = 'ctrl-auth-message';
}
function setBusy(value, label) {
  busy = value;
  $('ctrl-auth-submit').disabled = value;
  $('ctrl-auth-submit-text').textContent = label || (mode === 'signup' ? 'Crear cuenta' : 'Iniciar sesión');
}
function setMode(next) {
  mode = next;
  clearMessage();
  const signup = mode === 'signup';
  const recovery = mode === 'recovery';
  $('ctrl-auth-name-wrap').hidden = !signup;
  $('ctrl-auth-email-wrap').hidden = recovery;
  $('ctrl-auth-email').required = !recovery;
  $('ctrl-auth-name').required = signup;
  $('ctrl-auth-password').autocomplete = (signup || recovery) ? 'new-password' : 'current-password';
  if (signup || recovery) $('ctrl-auth-password').setAttribute('minlength', '8');
  else $('ctrl-auth-password').removeAttribute('minlength');
  $('ctrl-auth-password').placeholder = (signup || recovery) ? 'Mínimo 8 caracteres' : 'Tu contraseña';
  $('ctrl-auth-eyebrow').textContent = signup ? 'Empezá con Ctrl' : recovery ? 'Seguridad de tu cuenta' : 'Tu espacio personal';
  $('ctrl-auth-title').textContent = signup ? 'Una cuenta. Todo conectado.' : recovery ? 'Elegí una nueva contraseña.' : 'Todo en su lugar.';
  $('ctrl-auth-subtitle').textContent = signup ? 'Creá tu cuenta para mantener tu espacio disponible cada vez que vuelvas.' : recovery ? 'Usá una contraseña nueva para proteger tu cuenta.' : 'Iniciá sesión para continuar donde lo dejaste.';
  $('ctrl-auth-submit-text').textContent = signup ? 'Crear cuenta' : recovery ? 'Guardar contraseña' : 'Iniciar sesión';
  $('ctrl-auth-forgot-wrap').hidden = signup || recovery;
  $('ctrl-auth-switch').hidden = recovery;
  $('ctrl-auth-switch').innerHTML = signup
    ? '¿Ya tenés cuenta? <button class="ctrl-auth-link" id="ctrl-auth-toggle" type="button">Iniciar sesión</button>'
    : '¿Todavía no tenés cuenta? <button class="ctrl-auth-link" id="ctrl-auth-toggle" type="button">Crear cuenta</button>';
  $('ctrl-auth-toggle').addEventListener('click', () => setMode(signup ? 'login' : 'signup'));
}
function showAuth() {
  optimisticUserId = null;
  root.hidden = false;
  document.documentElement.classList.add('ctrl-auth-pending');
  document.body.style.overflow = 'hidden';
}
function hideAuth(user) {
  root.hidden = true;
  document.documentElement.classList.remove('ctrl-auth-pending');
  document.body.style.overflow = '';
  updateSidebarProfile(user);
}
function updateSidebarProfile(user) {
  const loggedIn = Boolean(user?.id);
  const email = user?.email || '';
  const initial = (user?.user_metadata?.full_name || email || 'M').trim().charAt(0).toUpperCase();
  [
    { profile: 'sidebarProfile', title: 'sidebarProfileTitle', action: 'sidebarProfileAction', avatar: 'sidebarProfileAvatar' },
    { profile: 'mobileProfile', title: 'mobileProfileTitle', action: 'mobileProfileAction', avatar: 'mobileProfileAvatar' }
  ].forEach(ids => {
    const profile = $(ids.profile);
    const title = $(ids.title);
    const action = $(ids.action);
    const avatar = $(ids.avatar);
    if (!profile || !title || !action || !avatar) return;
    title.textContent = loggedIn ? email : 'Iniciar sesión';
    title.title = loggedIn ? email : 'Iniciar sesión';
    action.textContent = loggedIn ? 'Cerrar sesión' : '';
    action.classList.toggle('is-action', loggedIn);
    avatar.textContent = initial;
    profile.setAttribute('aria-label', loggedIn ? 'Cuenta de ' + email : 'Iniciar sesión');
    profile.dataset.loggedIn = loggedIn ? 'true' : 'false';
  });
}
async function handleProfileClick(event) {
  const profile = event.currentTarget;
  const loggedIn = profile.dataset.loggedIn === 'true';
  if (!loggedIn) {
    setMode('login');
    showAuth();
    return;
  }
  if (!event.target?.closest?.('#sidebarProfileAction, #mobileProfileAction')) return;
  event.preventDefault();
  event.stopPropagation();
  if (!confirm('¿Querés cerrar la sesión de Ctrl en este dispositivo?')) return;
  try {
    await flushCloudChanges();
    if (Object.keys(pendingChanges).length) throw new Error('Quedan cambios sin sincronizar.');
  } catch (_) {
    alert('No cierro la sesión porque todavía hay cambios sin sincronizar. Revisá tu conexión e intentá cerrar sesión de nuevo.');
    return;
  }
  const { error } = await supabase.auth.signOut({ scope: 'local' });
  if (error) alert('No se pudo cerrar la sesión. Probá de nuevo.');
  else clearAccountCache();
}
$('sidebarProfile')?.addEventListener('click', handleProfileClick);
$('mobileProfile')?.addEventListener('click', handleProfileClick);

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
}
function friendlyError(error) {
  const message = error?.message || '';
  if (/invalid login credentials/i.test(message)) return 'El email o la contraseña no son correctos.';
  if (/email not confirmed/i.test(message)) return 'Confirmá tu email desde el enlace que te enviamos antes de iniciar sesión.';
  if (/user already registered/i.test(message)) return 'Ya existe una cuenta con ese email. Iniciá sesión.';
  if (/password should be at least/i.test(message)) return 'La contraseña debe tener al menos 8 caracteres.';
  if (/rate limit/i.test(message)) return 'Hubo muchos intentos seguidos. Esperá un momento y volvé a probar.';
  if (/failed to fetch|network/i.test(message)) return 'No pudimos conectar con Supabase. Revisá tu conexión e intentá de nuevo.';
  return message || 'Ocurrió un error inesperado. Intentá de nuevo.';
}

$('ctrl-auth-toggle').addEventListener('click', () => setMode('signup'));
$('ctrl-auth-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (busy) return;
  clearMessage();
  const email = $('ctrl-auth-email').value.trim();
  const password = $('ctrl-auth-password').value;
  setBusy(true, mode === 'signup' ? 'Creando cuenta…' : mode === 'recovery' ? 'Guardando…' : 'Ingresando…');
  try {
    if (mode === 'recovery') {
      const { error } = await supabase.auth.updateUser({ password });
      if (error) throw error;
      await supabase.auth.signOut({ scope: 'local' });
      setMode('login');
      showMessage('Contraseña actualizada. Ya podés iniciar sesión con la nueva contraseña.', 'success');
    } else if (mode === 'signup') {
      const fullName = $('ctrl-auth-name').value.trim();
      const { data, error } = await supabase.auth.signUp({
        email, password, options: { data: { full_name: fullName }, emailRedirectTo: window.location.origin + window.location.pathname }
      });
      if (error) throw error;
      if (data.session) {
        showMessage('Tu cuenta está lista. Bienvenido a Ctrl.', 'success');
        await initializeUser(data.user);
      } else {
        setMode('login');
        showMessage('Cuenta creada. Revisá tu email y confirmá la dirección para poder iniciar sesión.', 'success');
      }
    } else {
      const { data, error } = await supabase.auth.signInWithPassword({ email, password });
      if (error) throw error;
      if (!data.session) throw new Error('No se pudo iniciar la sesión. Volvé a intentarlo.');
      await initializeUser(data.user);
    }
  } catch (error) {
    showMessage(friendlyError(error));
  } finally {
    setBusy(false);
  }
});
$('ctrl-auth-forgot').addEventListener('click', async () => {
  clearMessage();
  const email = $('ctrl-auth-email').value.trim();
  if (!email) {
    showMessage('Escribí tu email y después elegí “Olvidé mi contraseña”.');
    $('ctrl-auth-email').focus();
    return;
  }
  $('ctrl-auth-forgot').disabled = true;
  try {
    const { error } = await supabase.auth.resetPasswordForEmail(email, {
      redirectTo: window.location.origin + window.location.pathname
    });
    if (error) throw error;
    showMessage('Si existe una cuenta con ese email, te va a llegar un enlace para restablecer la contraseña.', 'success');
  } catch (error) {
    showMessage(friendlyError(error));
  } finally {
    $('ctrl-auth-forgot').disabled = false;
  }
});

supabase.auth.onAuthStateChange((event, session) => {
  if (event === 'PASSWORD_RECOVERY' && session?.user) {
    $('ctrl-auth-email').value = session.user.email || '';
    setMode('recovery');
    showAuth();
    showMessage('Ahora ingresá tu nueva contraseña.', 'success');
    return;
  }
  if (session?.user) {
    // Defer Supabase calls out of its auth callback to avoid locking the auth client.
    Promise.resolve().then(() => initializeUser(session.user));
  } else if (event === 'SIGNED_OUT') {
    clearAccountCache();
    showAuth();
  } else if (event === 'INITIAL_SESSION') {
    showAuth();
  }
});

(async () => {
  try {
    const { data, error } = await supabase.auth.getSession();
    if (error) throw error;
    const user = data.session?.user;
    if (user && optimisticUserId === user.id) {
      // This device already holds this user's data: show it now and sync in the background.
      hideAuth(user);
      initializeUser(user);
    } else if (user) {
      optimisticUserId = null;
      await initializeUser(user);
    } else showAuth();
  } catch (error) {
    showAuth();
    showMessage('No se pudo verificar la sesión. Comprobá tu conexión y volvé a cargar la página.');
  } finally {
    document.documentElement.classList.remove('ctrl-auth-pending');
  }
})();
