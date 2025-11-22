// src/state.js
// 更健壮的 state 持久化：原子写入、备份恢复、节流保存、同步与异步 API
const fs = require('fs-extra');
const path = require('path');
const crypto = require('crypto');
const cfg = require('./config');
const logger = require('./logger');

const STATE_FILE = cfg.stateFile;
const BACKUP_DIR = path.join(path.dirname(STATE_FILE), 'state_backups');
const TMP_SUFFIX = '.tmp';
const MAX_BACKUPS = cfg.stateMaxBackups || 5;
const DEBOUNCE_MS = cfg.stateSaveDebounceMs || 1000;

let _debounceTimer = null;
let _pendingState = null;

/**
 * Ensure the directory for state and backups exist
 */
function ensureDirs() {
  try {
    fs.ensureDirSync(path.dirname(STATE_FILE));
    fs.ensureDirSync(BACKUP_DIR);
  } catch (err) {
    logger.error('ensureDirs err: ' + (err && err.message));
    throw err;
  }
}

/**
 * Rotate backup files - keep MAX_BACKUPS recent
 */
function rotateBackups() {
  try {
    const files = fs.readdirSync(BACKUP_DIR)
      .filter(f => f.endsWith('.json'))
      .map(f => ({ f, mtime: fs.statSync(path.join(BACKUP_DIR, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    const keep = files.slice(0, MAX_BACKUPS).map(x => x.f);
    for (const f of files.map(x => x.f)) {
      if (!keep.includes(f)) {
        try { fs.removeSync(path.join(BACKUP_DIR, f)); } catch (e) { /* ignore */ }
      }
    }
  } catch (err) {
    logger.warn('rotateBackups err: ' + (err && err.message));
  }
}

/**
 * Write state atomically:
 *  - write to temp file next to state file
 *  - fs.rename (atomic on same fs)
 *  - create timestamped backup of previous file
 */
function writeStateAtomicSync(stateObj) {
  ensureDirs();
  const tmpPath = STATE_FILE + '.' + crypto.randomBytes(6).toString('hex') + TMP_SUFFIX;
  try {
    // write temp file
    fs.writeFileSync(tmpPath, JSON.stringify(stateObj, null, 2), { encoding: 'utf8' });
    // before replacing, backup existing state (if exists)
    if (fs.existsSync(STATE_FILE)) {
      const ts = new Date().toISOString().replace(/[:.]/g, '-');
      const backupName = `state-${ts}.json`;
      try {
        fs.copyFileSync(STATE_FILE, path.join(BACKUP_DIR, backupName));
      } catch (e) {
        logger.warn('Failed to create state backup: ' + (e && e.message));
      }
    }
    // atomically replace
    fs.moveSync(tmpPath, STATE_FILE, { overwrite: true });
    rotateBackups();
    return true;
  } catch (err) {
    // cleanup tmp
    try { if (fs.existsSync(tmpPath)) fs.removeSync(tmpPath); } catch (e) {}
    logger.error('writeStateAtomicSync err: ' + (err && (err.message || JSON.stringify(err))));
    throw err;
  }
}

/**
 * Async version of atomic write (uses temp then rename)
 */
async function writeStateAtomic(stateObj) {
  ensureDirs();
  const tmpPath = STATE_FILE + '.' + crypto.randomBytes(6).toString('hex') + TMP_SUFFIX;
  try {
    await fs.writeFile(tmpPath, JSON.stringify(stateObj, null, 2), 'utf8');
    if (await fs.pathExists(STATE_FILE)) {
      const ts = new Date().toISOString().replace(/[:.]/g, '-');
      const backupName = `state-${ts}.json`;
      try {
        await fs.copy(STATE_FILE, path.join(BACKUP_DIR, backupName));
      } catch (e) {
        logger.warn('Failed to create state backup (async): ' + (e && e.message));
      }
    }
    await fs.move(tmpPath, STATE_FILE, { overwrite: true });
    rotateBackups();
    return true;
  } catch (err) {
    try { if (await fs.pathExists(tmpPath)) await fs.remove(tmpPath); } catch (e) {}
    logger.error('writeStateAtomic err: ' + (err && (err.message || JSON.stringify(err))));
    throw err;
  }
}

/**
 * loadState - tries to read and parse state file.
 * If parse fails, attempts to recover from latest backup.
 */
function loadState() {
  ensureDirs();
  try {
    if (!fs.existsSync(STATE_FILE)) {
      const init = {
        createdAt: new Date().toISOString(),
        grids: [],
        safetyOrders: [],
        history: [],
        meta: {}
      };
      // use atomic write to create initial file
      writeStateAtomicSync(init);
      return init;
    }
    const raw = fs.readFileSync(STATE_FILE, 'utf8');
    try {
      const s = JSON.parse(raw);
      return s;
    } catch (parseErr) {
      logger.error('loadState parse err, attempting recovery from backups: ' + (parseErr && parseErr.message));
      // attempt to restore most recent backup
      try {
        const backups = fs.readdirSync(BACKUP_DIR)
          .filter(f => f.endsWith('.json'))
          .map(f => ({ f, mtime: fs.statSync(path.join(BACKUP_DIR, f)).mtimeMs }))
          .sort((a,b)=>b.mtime - a.mtime);
        for (const b of backups) {
          const p = path.join(BACKUP_DIR, b.f);
          try {
            const rawb = fs.readFileSync(p, 'utf8');
            const restored = JSON.parse(rawb);
            // restore
            writeStateAtomicSync(restored);
            logger.warn('Restored state from backup: ' + b.f);
            return restored;
          } catch (e) {
            logger.warn('Failed to parse backup ' + b.f + ' : ' + (e && e.message));
            continue;
          }
        }
      } catch (e) {
        logger.error('Backup recovery err: ' + (e && e.message));
      }
      // if cannot recover, return a safe default
      logger.error('Failed to recover state, returning default empty state');
      return { createdAt: new Date().toISOString(), grids: [], safetyOrders: [], history: [], meta: {} };
    }
  } catch (err) {
    logger.error('loadState err: ' + (err && err.message));
    return { createdAt: new Date().toISOString(), grids: [], safetyOrders: [], history: [], meta: {} };
  }
}

/**
 * saveState - synchronous atomic save (keeps existing external API shape)
 */
function saveState(state) {
  try {
    writeStateAtomicSync(state);
  } catch (err) {
    logger.error('saveState err: ' + (err && err.message));
  }
}

/**
 * saveStateAsync - asynchronous atomic save
 */
async function saveStateAsync(state) {
  try {
    await writeStateAtomic(state);
  } catch (err) {
    logger.error('saveStateAsync err: ' + (err && err.message));
  }
}

/**
 * saveStateDebounced - schedule a save after debounce interval
 * Useful to avoid repeated immediate writes.
 */
function saveStateDebounced(state, ms = DEBOUNCE_MS) {
  _pendingState = state;
  if (_debounceTimer) {
    clearTimeout(_debounceTimer);
  }
  _debounceTimer = setTimeout(() => {
    try {
      writeStateAtomicSync(_pendingState);
      _pendingState = null;
    } catch (err) {
      logger.error('saveStateDebounced write err: ' + (err && err.message));
    }
    _debounceTimer = null;
  }, ms);
}

/**
 * resetState - convenience helper to initialize/overwrite state file with default structure
 */
function resetState() {
  const init = {
    createdAt: new Date().toISOString(),
    grids: [],
    safetyOrders: [],
    history: [],
    meta: {}
  };
  saveState(init);
  return init;
}

/**
 * backupStateNow - create immediate timestamped backup (useful before risky ops)
 */
function backupStateNow() {
  try {
    ensureDirs();
    if (fs.existsSync(STATE_FILE)) {
      const ts = new Date().toISOString().replace(/[:.]/g, '-');
      const backupName = `manual-${ts}.json`;
      fs.copyFileSync(STATE_FILE, path.join(BACKUP_DIR, backupName));
      rotateBackups();
      return path.join(BACKUP_DIR, backupName);
    }
    return null;
  } catch (err) {
    logger.error('backupStateNow err: ' + (err && err.message));
    return null;
  }
}

// Export API (backwards compatible)
module.exports = {
  loadState,
  saveState,
  saveStateAsync,
  saveStateDebounced,
  resetState,
  backupStateNow
};