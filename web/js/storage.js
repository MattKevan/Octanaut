// @ts-check
/* Octanaut - local persistence
 *
 * The working song and the editor state are kept in IndexedDB so a reload
 * does not throw away an unsaved composition. Two alternating slots plus a
 * small pointer record make a save crash-safe: the previous snapshot stays
 * intact until the new one is complete.
 *
 * The module is deliberately storage-agnostic. `MW.storage.use(adapter)`
 * accepts anything with load/store/clear, which is how the headless tests run
 * without a browser.
 *
 *   MW.storage.init()            // pick the browser adapter and hook edits
 *   const snap = await MW.storage.restore()
 *   MW.storage.schedule()        // debounced autosave
 *   await MW.storage.saveNow()   // force one
 */
(function (global) {
  'use strict';

  const MW = global.MW = global.MW || {};

  const DB_NAME = 'octanaut';
  const DB_VERSION = 1;
  const SNAPSHOT_VERSION = 1;
  const SAVE_DELAY = 1200;
  const RETRY_DELAY = 3000;

  /* Editor state worth restoring. Derived state (songList, song, cursor),
     audio nodes, timers and transient input state are handled separately or
     left out entirely. `paths` is skipped: directory handles may come back
     without permission, and a failed restore is worse than re-picking one. */
  const WORKSPACE_KEYS = [
    'editMode', 'octave', 'step', 'advance', 'spaceAsDel', 'autoSpace',
    'chordMode', 'follow', 'hb', 'mutedTracks', 'selectedTracks',
    'transposeScope', 'padMode', 'playOnNote', 'progTarget', 'progAlt',
    'paletteIndex', 'paletteRGB', 'confirmOn', 'depth', 'dep2', 'no16',
    'ptkey', 'saveFormat', 'saveInfo', 'diskVolume', 'padMap2', 'midiAllOff',
    'midiMessages', 'midiMsgIndex', 'midiMsgAuto', 'midiMapActive',
    'midiKeyUp', 'midiMapIndex', 'midiMap', 'midiInput', 'midiSendOut',
    'midiInChannel', 'extSync', 'eq', 'pset', 'psets', 'notaPresets',
    'notaTracks', 'notaGhost', 'notaInstruments', 'notaSave', 'notaFeed',
    'notaPrintAll', 'keySig', 'timeSig'
  ];

  /* Instruments cache AudioBuffers and view state for the engine. None of it
     is model data, and AudioBuffer is not structured-cloneable. */
  function stripInstrument(inst) {
    if (!inst || typeof inst !== 'object') return;
    delete inst._abuf;
    delete inst._abufKey;
    delete inst._synthBuf;
    delete inst._synthKey;
    delete inst._view;
    delete inst._undo;
    if (inst.synth && typeof inst.synth === 'object') delete inst.synth._undo;
  }

  /* A snapshot is a deep copy of the root song, with its multis rebuilt from
     the song list so the shared instruments array survives every adapter. */
  MW.storageSnapshot = function (app) {
    if (!app) return null;
    const root = (app.songList && app.songList[0]) || app.song;
    if (!root || !Array.isArray(root.blocks) || !root.blocks.length) return null;

    const song = MW.cloneSong(root);
    const list = [song].concat(song.multis || []);
    const shared = Array.isArray(song.instruments) ? song.instruments : new Array(63).fill(null);
    list.forEach(part => {
      (part.instruments || []).forEach(stripInstrument);
      part.instruments = shared;
    });
    song.multis = list.slice(1);

    const workspace = {};
    WORKSPACE_KEYS.forEach(key => {
      if (app[key] !== undefined) workspace[key] = MW.deepClone(app[key]);
    });

    const index = app.songList ? app.songList.indexOf(app.song) : 0;
    return {
      v: SNAPSHOT_VERSION,
      savedAt: Date.now(),
      name: song.name || 'untitled',
      songList: list,
      songIndex: index >= 0 ? index : 0,
      cursor: { ...(app.cursor || {}) },
      currentIns: app.currentIns || 1,
      workspace
    };
  };

  /* Validate and normalise a stored snapshot. Returns null when the record is
     the wrong version or too damaged to trust, so the caller can fall back. */
  MW.storageRevive = function (snap) {
    if (!snap || snap.v !== SNAPSHOT_VERSION) return null;
    if (!Array.isArray(snap.songList) || !snap.songList.length) return null;

    const list = snap.songList.filter(part =>
      part && Array.isArray(part.blocks) && part.blocks.length &&
      part.blocks.every(block => block && Array.isArray(block.rows) && block.rows.length &&
        Array.isArray(block.rows[0])));
    if (!list.length) return null;

    const root = list[0];
    const shared = Array.isArray(root.instruments) ? root.instruments : new Array(63).fill(null);
    list.forEach(part => {
      part.instruments = shared;
      if (!Array.isArray(part.playseq) || !part.playseq.length) part.playseq = [0];
      if (!Array.isArray(part.trkvol)) part.trkvol = new Array(16).fill(64);
      if (!part.flags) part.flags = {};
      if (part.mixing) part.flags.eightchannel = 0;
    });
    root.multis = list.slice(1);

    return {
      ...snap,
      songList: list,
      songIndex: Math.max(0, Math.min(snap.songIndex || 0, list.length - 1)),
      cursor: snap.cursor || {},
      currentIns: snap.currentIns || 1,
      workspace: snap.workspace || {}
    };
  };

  /* The parts of the workspace a person writes, rather than how the editor is
     set up. Entries still at the defaults the panels fill in are dropped, so
     opening a panel does not count as a change. */
  function authoredWorkspace(source) {
    const from = source || {};
    const values = map => Object.entries(map || {});
    const on = map => values(map).filter(([, value]) => value).map(([key]) => key);
    const allTracks = Array.from({ length: 16 }, (_, i) => String(i)).join();
    const key = from.keySig;
    return {
      messages: (from.midiMessages || []).filter(m => m && (m.name || (m.data && m.data.length))),
      map: values(from.midiMap).filter(([, entry]) => entry && entry.kind !== 'note'),
      instruments: values(from.notaInstruments).filter(([, o]) => o && (o.hide || o.transpose)),
      presets: values(from.notaPresets)
        .filter(([, preset]) => preset)
        .map(([index, preset]) => [index, on(preset.tracks).join(), on(preset.ghost).join(), preset.track ?? null])
        .filter(([index, tracks, ghost, track]) => tracks !== (index === '0' ? allTracks : '') || ghost || track !== null),
      key: key && key.count ? [key.count, !!key.flat] : null,
      time: from.timeSig || 4
    };
  }

  /* A short hash of the songs and the work around them, for telling an edited
     song from one that has only been looked at or played. View state and engine caches
     start with an underscore and are left out, as is the blank copy buffer the
     synth editor adds when it opens. `multis` repeats the list, and
     the instruments are shared, so each is read once. */
  MW.songFingerprint = function (songList, workspace) {
    let hash = 0x811c9dc5;
    const byte = n => { hash = Math.imul(hash ^ n, 0x01000193); };
    const text = str => {
      for (let i = 0; i < str.length; i++) {
        const code = str.charCodeAt(i);
        byte(code & 255);
        byte(code >> 8);
      }
      byte(0xff);
    };
    const isBlank = value => ArrayBuffer.isView(value) &&
      /** @type {Float32Array} */ (value).every(sample => sample === 0);
    const walk = (value, skip) => {
      if (ArrayBuffer.isView(value)) {
        const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
        text('bytes' + bytes.length);
        for (let i = 0; i < bytes.length; i++) byte(bytes[i]);
      } else if (Array.isArray(value)) {
        text('[' + value.length);
        for (let i = 0; i < value.length; i++) walk(value[i], null);
      } else if (value && typeof value === 'object') {
        text('{');
        for (const key of Object.keys(value)) {
          if (key[0] === '_' || (skip && skip.includes(key))) continue;
          if (key === 'buffer' && isBlank(value[key])) continue;
          text(key);
          walk(value[key], null);
        }
        text('}');
      } else {
        text(typeof value + String(value));
      }
    };
    songList.forEach((song, i) => walk(song, i ? ['multis', 'instruments'] : ['multis']));
    walk(authoredWorkspace(workspace), null);
    return (hash >>> 0).toString(16);
  };

  /* ------------------------------------------------------------ adapters */

  /* In-memory adapter for tests and for environments without IndexedDB. */
  function createMemoryAdapter() {
    /** @type {{ a: any, b: any, meta: any }} */
    const data = { a: null, b: null, meta: null };
    const copy = value => typeof structuredClone === 'function'
      ? structuredClone(value)
      : MW.deepClone(value);
    return {
      data,
      async load() {
        const order = data.meta
          ? [data.meta.slot, data.meta.slot === 'a' ? 'b' : 'a']
          : ['a', 'b'];
        for (const slot of order) {
          const record = data[slot];
          if (!record) continue;
          const snapshot = MW.storageRevive(record.snapshot);
          if (snapshot) return { snapshot, savedAt: record.savedAt };
        }
        return null;
      },
      async store(snapshot, savedAt) {
        const slot = data.meta && data.meta.slot === 'a' ? 'b' : 'a';
        data[slot] = { snapshot: copy(snapshot), savedAt };
        data.meta = { slot, savedAt };
      },
      async clear() {
        data.a = data.b = data.meta = null;
      }
    };
  }

  /* Browser adapter: snapshots and the pointer live in two object stores.
     Both are written in one transaction to the inactive slot, so a failed save
     changes nothing and the previous good snapshot stays reachable. */
  function createIdbAdapter() {
    /** @type {Promise<IDBDatabase> | null} */
    let opening = null;
    /* The open connection and the slot in use, kept so that a save on exit can
       start its write at once. `undefined` means the slot has to be read. */
    /** @type {IDBDatabase | null} */
    let connection = null;
    /** @type {string | null | undefined} */
    let current;

    function db() {
      if (!opening) {
        const promise = new Promise((resolve, reject) => {
          const request = indexedDB.open(DB_NAME, DB_VERSION);
          request.onupgradeneeded = () => {
            const database = request.result;
            if (!database.objectStoreNames.contains('snapshots')) database.createObjectStore('snapshots');
            if (!database.objectStoreNames.contains('meta')) database.createObjectStore('meta');
          };
          request.onsuccess = () => {
            const database = request.result;
            connection = database;
            database.onclose = () => { connection = null; opening = null; };
            resolve(database);
          };
          request.onerror = () => reject(request.error);
          request.onblocked = () => reject(new Error('IndexedDB is blocked by another tab'));
        });
        opening = promise;
        promise.catch(() => { opening = null; });
      }
      return opening;
    }

    /**
     * @param {string} store
     * @param {IDBValidKey} key
     */
    function get(store, key) {
      return db().then(database => new Promise((resolve, reject) => {
        const tx = database.transaction(store, 'readonly');
        const request = tx.objectStore(store).get(key);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      }));
    }

    /**
     * Everything up to the commit runs before this returns: a page that is
     * closing may never get another turn.
     * @param {IDBDatabase} database
     * @param {any} snapshot
     * @param {number} savedAt
     */
    function write(database, snapshot, savedAt) {
      const slot = current === 'a' ? 'b' : 'a';
      return new Promise((resolve, reject) => {
        const tx = database.transaction(['snapshots', 'meta'], 'readwrite');
        const failed = error => {
          current = undefined;
          reject(error);
        };
        tx.oncomplete = () => resolve(true);
        tx.onabort = () => failed(tx.error);
        try {
          tx.objectStore('snapshots').put({ snapshot, savedAt }, slot);
          tx.objectStore('meta').put({ slot, savedAt }, 'current');
          current = slot;
          if (tx.commit) tx.commit();
        } catch (error) {
          failed(error);
          tx.abort();
        }
      });
    }

    return {
      async load() {
        const meta = await get('meta', 'current');
        current = meta ? meta.slot : null;
        const order = meta
          ? [meta.slot, meta.slot === 'a' ? 'b' : 'a']
          : ['a', 'b'];
        for (const slot of order) {
          const record = await get('snapshots', slot);
          if (!record) continue;
          const snapshot = MW.storageRevive(record.snapshot);
          if (snapshot) return { snapshot, savedAt: record.savedAt };
        }
        return null;
      },
      async store(snapshot, savedAt) {
        if (!connection || current === undefined) {
          const meta = await get('meta', 'current');
          current = meta ? meta.slot : null;
        }
        await write(connection || await db(), snapshot, savedAt);
      },
      async clear() {
        const database = await db();
        await new Promise((resolve, reject) => {
          const tx = database.transaction(['snapshots', 'meta'], 'readwrite');
          tx.objectStore('snapshots').clear();
          tx.objectStore('meta').clear();
          current = null;
          tx.oncomplete = () => resolve(true);
          tx.onerror = () => reject(tx.error);
        });
      }
    };
  }

  /* ------------------------------------------------------------- storage */

  const storage = MW.storage = {
    adapter: null,
    available: false,
    state: 'idle',
    savedAt: 0,
    _timer: 0,
    _dirty: false,
    _rev: 0,
    _written: 0,
    _inited: false,
    _restoring: false,
    _persisted: false,
    _quota: false,
    /* Held true while boot restores, so mounting panels does not immediately
       write a snapshot back over the one being restored. */
    paused: false,
    /* Only the tab holding the Web Lock writes. Other tabs stay readable and
       take over when the leader closes. */
    leader: true,
    _tabId: '',
    _claiming: false,
    _lockTimer: 0,
    /* The app's side of a takeover: load a snapshot, or ask which song to
       keep. See takeOver.
       @type {null | { apply(snapshot: any): void, choose(info: { mineName: string, newerName: string, newerSavedAt: number }): Promise<'mine' | 'newer'> }} */
    host: null,
    /* Nothing is written while a takeover is being settled. */
    _holding: false,
    _takeOverDue: false,
    /* Fingerprint of the work as last read from the autosave. */
    _baseline: '',

    init() {
      if (this._inited) return this;
      this._inited = true;
      try {
        if (typeof indexedDB !== 'undefined') {
          this.adapter = createIdbAdapter();
          this.available = true;
        }
      } catch (e) {
        this.adapter = null;
        this.available = false;
        this.state = 'off';
      }

      MW.on('edit', () => this.schedule());
      MW.on('song', () => this.schedule());
      /* Sample and synth edits report through the store rather than
         refreshAll, so listen for the song slice too. The memory readout
         commits 'song' just to repaint; that is not an edit. */
      if (MW.store && MW.store.subscribe) {
        MW.store.subscribe('song', ev => {
          if (ev && ev.reason === 'memory') return;
          this.schedule();
        });
        MW.store.subscribe('mutedTracks', ev => {
          if (ev && ev.reason === 'mute') this.schedule();
        });
      }
      if (typeof document !== 'undefined' && document.addEventListener) {
        document.addEventListener('visibilitychange', () => {
          if (document.hidden) this.flush();
          else if (!this.leader) this.claimLock();
        });
      }
      if (typeof window !== 'undefined' && window.addEventListener) {
        window.addEventListener('pagehide', () => this.flush());
      }
      this._tabId = Math.random().toString(36).slice(2);
      this.claimLock();
      return this;
    },

    /* One writer at a time. The lock is held for the life of the tab; a second
       tab stays readable, shows OTHER TAB, and takes over if the leader
       closes, once takeOver has compared the two songs. Browsers without Web Locks simply keep the old single-tab
       behaviour. */
    claimLock() {
      if (this._claiming) return;
      if (typeof navigator === 'undefined' || !navigator.locks || !navigator.locks.request) {
        this.leader = true;
        return;
      }
      this._claiming = true;
      try {
        navigator.locks.request('octanaut-autosave', { ifAvailable: true }, lock => {
          this._claiming = false;
          if (!lock) {
            this.leader = false;
            this.state = 'locked';
            MW.emit('save', { state: 'locked', savedAt: this.savedAt });
            if (!this._lockTimer && typeof setInterval === 'function') {
              this._lockTimer = setInterval(() => this.claimLock(), 3000);
            }
            return;
          }
          const wasLeader = this.leader;
          this.leader = true;
          if (this._lockTimer) { clearInterval(this._lockTimer); this._lockTimer = 0; }
          if (!wasLeader) this.takeOver();
          return new Promise(() => {});
        }).catch(() => {
          this._claiming = false;
          const wasLeader = this.leader;
          this.leader = true;
          if (!wasLeader) this.takeOver();
        });
      } catch (e) {
        this._claiming = false;
        this.leader = true;
      }
    },

    /* Boot has finished restoring: start watching for edits. */
    ready() {
      this.paused = false;
      this._baseline = this._fingerprint();
      if (this._takeOverDue) this.takeOver();
    },

    _fingerprint() {
      const app = MW.app;
      return app && app.song ? MW.songFingerprint(app.songList || [app.song], app) : '';
    },

    /** @param {string} state */
    _setState(state) {
      this.state = state;
      MW.emit('save', { state, savedAt: this.savedAt });
    },

    /* This tab has just become the writer. The tab that closed may have saved
       a newer song, so compare before writing: keep this one if the stored
       song did not change, load the stored one if nothing changed here, and
       ask if both did.
       @returns {Promise<'kept' | 'loaded' | 'mine' | 'waiting' | 'retry'>} */
    async takeOver() {
      if (this.paused) {
        this._takeOverDue = true;
        return 'waiting';
      }
      this._takeOverDue = false;
      this._holding = true;
      try {
        const found = this.adapter ? await this.adapter.load() : null;
        /* Not `>`: a clock change must not hide a newer save. */
        const current = this._fingerprint();
        const stored = found && found.savedAt !== this.savedAt
          ? MW.songFingerprint(found.snapshot.songList, found.snapshot.workspace)
          : this._baseline;
        /* Looking around also saves, so a newer time alone is not a new song. */
        if (!found || found.savedAt === this.savedAt || stored === this._baseline || stored === current) {
          this._holding = false;
          this._setState(this.adapter ? 'idle' : 'off');
          this.schedule();
          return 'kept';
        }

        const changed = !this._baseline || current !== this._baseline;
        if (changed || !this.host) {
          this._setState('conflict');
          if (!this.host) return 'waiting';
          const songs = MW.app.songList || [MW.app.song];
          const choice = await this.host.choose({
            mineName: songs[0].name || 'untitled',
            newerName: found.snapshot.songList[0].name || 'untitled',
            newerSavedAt: found.savedAt
          });
          if (choice === 'mine') {
            this._holding = false;
            this._setState('idle');
            this.schedule();
            return 'mine';
          }
        }

        this.host.apply(found.snapshot);
        this.savedAt = found.savedAt;
        this._baseline = this._fingerprint();
        this._dirty = false;
        this._written = this._rev;
        this._holding = false;
        this._setState('saved');
        return 'loaded';
      } catch (err) {
        /* Never write over an autosave that could not be read. */
        this._setState('error');
        setTimeout(() => this.takeOver(), RETRY_DELAY);
        return 'retry';
      }
    },

    /* Swap the backend. Tests pass a memory adapter; the app uses IndexedDB. */
    use(adapter) {
      this.adapter = adapter || null;
      this.available = !!adapter;
      this.state = adapter ? 'idle' : 'off';
      this._dirty = false;
      this._rev = 0;
      this._written = 0;
      this._quota = false;
      return this;
    },

    async restore() {
      this._quota = false;
      if (!this.adapter) {
        this.state = 'off';
        return null;
      }
      this._restoring = true;
      try {
        const found = await this.adapter.load();
        if (found) {
          this.savedAt = found.savedAt || 0;
          this.state = this.leader ? 'saved' : 'locked';
        }
        return found ? found.snapshot : null;
      } catch (err) {
        /* A blocked or disabled IndexedDB should not keep retrying. */
        const error = /** @type {any} */ (err);
        if (error && (error.name === 'SecurityError' || error.name === 'InvalidStateError')) {
          this.adapter = null;
          this.available = false;
          this.state = 'off';
        } else {
          this.state = 'error';
        }
        return null;
      } finally {
        this._restoring = false;
        this._dirty = false;
        this._rev = 0;
        this._written = 0;
      }
    },

    schedule() {
      if (!this.adapter || this._restoring || this.paused || this._holding || this._quota || !this.leader) return;
      this._dirty = true;
      this._rev++;
      clearTimeout(this._timer);
      this._timer = setTimeout(() => this.saveNow('auto'), SAVE_DELAY);
    },

    async saveNow(reason) {
      if (!this.adapter || !this.leader || this._holding) return false;
      clearTimeout(this._timer);
      if (!this._dirty && this._written === this._rev) return false;

      const snapshot = MW.storageSnapshot(MW.app);
      if (!snapshot) return false;

      const revision = this._rev;
      this.state = 'saving';
      MW.emit('save', { state: this.state, savedAt: this.savedAt, reason });
      try {
        await this.adapter.store(snapshot, snapshot.savedAt);
        this.savedAt = snapshot.savedAt;
        this._written = revision;
        this._dirty = this._rev !== revision;
        this.state = 'saved';
        if (!this._persisted && typeof navigator !== 'undefined' && navigator.storage && navigator.storage.persist) {
          this._persisted = true;
          navigator.storage.persist().catch(() => {});
        }
      } catch (err) {
        const error = /** @type {any} */ (err);
        if (error && error.name === 'QuotaExceededError') {
          this.state = 'quota';
          this._quota = true;
        } else {
          this.state = 'error';
        }
      }
      MW.emit('save', { state: this.state, savedAt: this.savedAt, reason });
      return this.state === 'saved';
    },

    flush() {
      if (!this.adapter || !this._dirty) return;
      clearTimeout(this._timer);
      this.saveNow('flush');
    },

    async clear() {
      clearTimeout(this._timer);
      this._dirty = false;
      this._quota = false;
      this.savedAt = 0;
      if (this.adapter) {
        try { await this.adapter.clear(); } catch (e) { /* already unusable */ }
      }
      this.state = this.adapter ? 'idle' : 'off';
      MW.emit('save', { state: this.state, savedAt: 0 });
    }
  };

  MW.storage.memoryAdapter = createMemoryAdapter;
  MW.storage.idbAdapter = createIdbAdapter;

})(typeof globalThis !== 'undefined' ? globalThis : this);
