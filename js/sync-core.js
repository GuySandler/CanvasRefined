/* Canvas Refined - chrome.storage.sync plumbing.
 *
 * Most settings already live in chrome.storage.sync. This module adds the pieces that
 * were missing:
 *
 *   1. A chunked writer. sync rejects any single item over 8 KB, which is why
 *      custom_styles and saved_themes used to be local-only. Values that do not fit are
 *      stored as
 *          c1:<key>:#    -> { n: <chunk count>, at: <ms> }
 *          c1:<key>:<i>  -> <string slice>
 *      and the logical key itself is removed. Reads rejoin them and fall back to a plain
 *      value, so installs that synced before chunking existed keep working.
 *
 *   2. A one-shot migration that uploads local data the first time a device runs this
 *      version, so settings start syncing right after install/update.
 *
 *   3. upload()/download() driving the buttons in Report issue > Sync.
 *
 * Loaded as the first content script, before popup.js, and via importScripts() in the
 * background service worker.
 */
(function (global) {
    "use strict";

    if (global.CRSync) return;

    const SYNC = chrome.storage.sync;
    const LOCAL = chrome.storage.local;

    // Chunk items are named c1:<key>:<n>. Logical keys must therefore not contain ":".
    const CHUNK_PREFIX = "c1:";
    const CHUNK_INDEX_SUFFIX = ":#";
    const ITEM_LIMIT = 8192;       // chrome.storage.sync QUOTA_BYTES_PER_ITEM
    // storedSize() already counts the key and is never smaller than Chrome's own measure
    // (it takes the larger of characters and UTF-8 bytes), so this is only a cushion.
    const ITEM_MARGIN = 64;
    const TOTAL_BUDGET = 100 * 1024;
    // Backups of custom CSS and saved themes are allowed to fill sync only up to this
    // point: the remaining 10 KB is headroom for ordinary setting writes, which must never
    // start failing because a theme collection ate the whole quota.
    const TOTAL_RESERVE = 10 * 1024;

    // Keys that moved from chrome.storage.local to chrome.storage.sync.
    // Their local copies are deleted after the migration.
    const PROMOTED = [
        "selected_locale",
        "cr_streak_v1",
        "todo_subtasks_v1",
        "grade_analytics_open",
        "grade_analytics_fit_y",
    ];

    // Keys that stay in local: they are either large, rewritten on every keystroke, or
    // binary blobs. A copy is pushed to sync so another device can pull it with
    // "Download from sync".
    const MIRRORED = [
        "saved_themes",
        "custom_styles",
        "liked_themes",
    ];

    // Kept local on purpose, listed in the UI so the limits are visible.
    const NOT_SYNCED = [
        "cr_local_background",
        "cr_local_images",
        "planner_cache_v1",
        "heatmap_widget_cache_v1",
        "daily_quote",
        "canvas_mail_cache_v1_*",
        "errors",
        "previous_colors",
        "previous_theme",
    ];

    const ALL_KEYS = PROMOTED.concat(MIRRORED);

    // Keys that are created with a dynamic suffix, one per course. They used to live in
    // storage.local; a prefix scan is the only way to find them again.
    const PREFIXED = ["grade_analytics_final_"];

    // Reading all of local storage is not free (uploaded images can be megabytes), so the
    // scan only runs on install and on an explicit Upload.
    async function scanPrefixed() {
        const out = {};
        try {
            const all = await LOCAL.get(null);
            Object.keys(all || {}).forEach(key => {
                if (PREFIXED.some(p => key.indexOf(p) === 0)) out[key] = all[key];
            });
        } catch (e) { /* storage unavailable */ }
        return out;
    }

    function byteLength(text) {
        try {
            return new TextEncoder().encode(text).length;
        } catch (e) {
            return unescape(encodeURIComponent(text)).length;
        }
    }

    function indexKey(key) { return CHUNK_PREFIX + key + CHUNK_INDEX_SUFFIX; }
    function chunkKey(key, i) { return CHUNK_PREFIX + key + ":" + i; }
    function isChunkKey(key) {
        return typeof key === "string" && key.indexOf(CHUNK_PREFIX) === 0;
    }

    // Chrome measures an item as `key.length + JSON.stringify(value).length` (and documents
    // it as bytes), so both the escaped form and the UTF-8 length matter. A stored chunk is
    // a *string*, which means every quote and backslash in it is escaped: quote-dense data
    // such as the streak history ("2024-01-15":"done") costs about 20% more than its raw
    // JSON. Sizing decisions are therefore made on this measured size, never on the raw one.
    // Size of an already-serialized JSON text as Chrome sees it. Both readings are
    // covered: UTF-16 length for the implementation, UTF-8 bytes for the documented limit.
    function jsonSize(jsonText) {
        return Math.max(jsonText.length, byteLength(jsonText));
    }

    // What chrome.storage.sync counts for a plain item: key length + its JSON value.
    function storedSize(key, value) {
        return key.length + jsonSize(JSON.stringify(value));
    }

    // Same measure for a stored chunk. Its value is a string, so every quote and backslash
    // inside the piece is escaped again - the reason raw-length sizing under-counts.
    function chunkStoredSize(key, index, piece) {
        return chunkKey(key, index).length + jsonSize(JSON.stringify(piece));
    }

    // Slice `text` into pieces whose stored size fits the per-item budget. Shrinks by
    // measuring each candidate rather than trusting an assumed expansion factor, and never
    // cuts a surrogate pair in half.
    function splitForSync(text, key) {
        const budget = Math.max(256, ITEM_LIMIT - ITEM_MARGIN - chunkKey(key, 0).length);
        const fits = piece => jsonSize(JSON.stringify(piece)) <= budget;
        if (fits(text)) return [text];
        // Escaping ratio of the whole string gives a good first guess per piece.
        const ratio = Math.max(1, jsonSize(JSON.stringify(text)) / Math.max(1, text.length));
        const pieces = [];
        let start = 0;
        while (start < text.length) {
            let span = Math.max(1, Math.floor(budget / ratio));
            let end = Math.min(text.length, start + span);
            let piece = text.slice(start, end);
            while (!fits(piece) && end > start + 1) {
                end = start + Math.max(1, Math.floor((end - start) * 0.9));
                piece = text.slice(start, end);
            }
            // Never split a surrogate pair: the halves would become invalid lone surrogates.
            if (end < text.length && end > start + 1) {
                const code = text.charCodeAt(end - 1);
                if (code >= 0xD800 && code <= 0xDBFF) {
                    end -= 1;
                    piece = text.slice(start, end);
                }
            }
            pieces.push(piece);
            start = end;
        }
        return pieces;
    }

    function quotaError(key, bytes, used) {
        const err = new Error("sync quota exceeded for " + key);
        err.name = "CRSyncQuotaError";
        err.key = key;
        err.bytes = bytes;
        err.used = used;
        return err;
    }

    async function bytesInUse(area) {
        try {
            const n = await area.getBytesInUse(null);
            if (typeof n === "number") return n;
        } catch (e) { /* Firefox before 109 */ }
        try {
            const all = await area.get(null);
            return byteLength(JSON.stringify(all));
        } catch (e) {
            return null;
        }
    }

    // Writes are serialised: two overlapping chunk rewrites of the same key would
    // otherwise interleave their cleanup and leave orphans behind.
    let queue = Promise.resolve();
    function enqueue(task) {
        const run = queue.then(task, task);
        queue = run.catch(() => {});
        return run;
    }

    async function previousChunkCount(key) {
        const idxKey = indexKey(key);
        try {
            const got = await SYNC.get(idxKey);
            const idx = got && got[idxKey];
            if (idx && Number.isFinite(idx.n) && idx.n > 0) return idx.n;
        } catch (e) { /* nothing stored */ }
        return 0;
    }

    async function costOf(key) {
        const count = await previousChunkCount(key);
        const keys = [key, indexKey(key)];
        for (let i = 0; i < count; i++) keys.push(chunkKey(key, i));
        try {
            return await SYNC.getBytesInUse(keys);
        } catch (e) {
            return 0;
        }
    }

    function friendlyError(e, key) {
        const message = String((e && e.message) || e || "");
        if (/quota|QUOTA/i.test(message)) return quotaError(key, 0, 0);
        return e;
    }

    // Drop every chunk item this key no longer owns. A concurrent writer in another tab
    // has its own module instance and therefore its own write queue, so the count it read
    // says nothing about what is actually stored: only a full key scan is authoritative.
    // Runs only on chunked writes, which are rare.
    async function pruneOrphanChunks(key, keep) {
        const prefix = CHUNK_PREFIX + key + ":";
        let all;
        try {
            all = await SYNC.get(null);
        } catch (e) {
            return;
        }
        const stale = [];
        Object.keys(all).forEach(k => {
            if (k.indexOf(prefix) !== 0) return;
            const tail = k.slice(prefix.length);
            if (tail === "#") { if (!keep) stale.push(k); return; }
            const i = Number(tail);
            if (!Number.isInteger(i) || i >= keep) stale.push(k);
        });
        if (stale.length) {
            try { await SYNC.remove(stale); } catch (e) { /* best effort */ }
        }
    }

    async function setValue(key, value) {
        return enqueue(async () => {
            const text = JSON.stringify(value);
            const oldChunks = await previousChunkCount(key);
            const plainSize = storedSize(key, value);

            if (plainSize <= ITEM_LIMIT - ITEM_MARGIN) {
                try {
                    await SYNC.set({ [key]: value });
                } catch (e) {
                    throw friendlyError(e, key);
                }
                if (oldChunks) {
                    const stale = [indexKey(key)];
                    for (let i = 0; i < oldChunks; i++) stale.push(chunkKey(key, i));
                    try { await SYNC.remove(stale); } catch (e) { /* best effort */ }
                    // A concurrent writer may have left more than our count.
                    await pruneOrphanChunks(key, 0);
                }
                return { key, chunks: 0, bytes: plainSize };
            }

            const pieces = splitForSync(text, key);
            // Last line of defence: refusing up front beats writing part of the value and
            // then failing on the item that is still too big.
            const oversized = pieces.some((piece, i) => chunkStoredSize(key, i, piece) > ITEM_LIMIT);
            if (oversized) throw quotaError(key, plainSize, null);

            // A chunk stores text inside a JSON string, so its measured cost is the escaped
            // one - up to twice the raw size for quote-dense data. Budget on that, not on
            // plainSize, or the total-quota pre-check silently under-counts.
            const payload = {};
            let chunkedCost = 0;
            pieces.forEach((piece, i) => {
                payload[chunkKey(key, i)] = piece;
                chunkedCost += chunkStoredSize(key, i, piece);
            });
            payload[indexKey(key)] = { n: pieces.length, at: Date.now() };
            chunkedCost += storedSize(indexKey(key), payload[indexKey(key)]);

            const used = await bytesInUse(SYNC);
            const own = await costOf(key);
            if (used != null && used - own + chunkedCost > TOTAL_BUDGET - TOTAL_RESERVE) {
                throw quotaError(key, chunkedCost, used);
            }
            try {
                await SYNC.set(payload);
            } catch (e) {
                throw friendlyError(e, key);
            }
            try { await SYNC.remove(key); } catch (e) { /* no plain copy left behind */ }
            await pruneOrphanChunks(key, pieces.length);
            return { key, chunks: pieces.length, bytes: plainSize };
        });
    }

    async function readOne(key) {
        const idxKey = indexKey(key);
        let got;
        try {
            got = await SYNC.get([key, idxKey]);
        } catch (e) {
            return undefined;
        }
        const idx = got && got[idxKey];
        if (idx && Number.isFinite(idx.n) && idx.n > 0) {
            const keys = [];
            for (let i = 0; i < idx.n; i++) keys.push(chunkKey(key, i));
            let parts;
            try {
                parts = await SYNC.get(keys);
            } catch (e) {
                parts = null;
            }
            if (parts) {
                let text = "";
                let ok = true;
                for (let i = 0; i < idx.n; i++) {
                    const piece = parts[chunkKey(key, i)];
                    if (typeof piece !== "string") { ok = false; break; }
                    text += piece;
                }
                if (ok) {
                    try { return JSON.parse(text); } catch (e) { /* fall through to plain */ }
                }
            }
        }
        return got && got[key] !== undefined ? got[key] : undefined;
    }

    // A promoted key whose sync write failed on quota falls back to storage.local so the
    // user's streak/subtasks are not lost; the next migrate() retries the upload.
    async function readLocalFallback(key) {
        if (PROMOTED.indexOf(key) === -1) return undefined;
        try {
            const got = await LOCAL.get(key);
            return got ? got[key] : undefined;
        } catch (e) {
            return undefined;
        }
    }

    // Read one key, a list of keys, or (keys == null) everything, with chunked values
    // rejoined and the c1:* bookkeeping keys stripped out.
    async function read(keys) {
        const out = {};
        if (keys == null) {
            let all;
            try {
                all = await SYNC.get(null);
            } catch (e) {
                return out;
            }
            const chunked = [];
            Object.keys(all).forEach(k => {
                if (!isChunkKey(k)) { out[k] = all[k]; return; }
                let logical;
                if (k.slice(-CHUNK_INDEX_SUFFIX.length) === CHUNK_INDEX_SUFFIX) {
                    logical = k.slice(CHUNK_PREFIX.length, k.length - CHUNK_INDEX_SUFFIX.length);
                } else {
                    logical = k.slice(CHUNK_PREFIX.length, k.lastIndexOf(":"));
                }
                if (logical && chunked.indexOf(logical) === -1) chunked.push(logical);
            });
            for (const logical of chunked) {
                const value = await readOne(logical);
                if (value !== undefined) out[logical] = value;
            }
            for (const key of PROMOTED) {
                if (out[key] !== undefined) continue;
                const fallback = await readLocalFallback(key);
                if (fallback !== undefined) out[key] = fallback;
            }
            return out;
        }
        const list = Array.isArray(keys) ? keys : [keys];
        for (const key of list) {
            let value = await readOne(key);
            if (value === undefined) value = await readLocalFallback(key);
            if (value !== undefined) out[key] = value;
        }
        return out;
    }

    // Batch write of { key: value }. Returns one result per key and never rejects: the
    // caller (usually a settings toggle) must not break because sync is full.
    async function write(values) {
        const results = { ok: [], chunks: [], failed: [] };
        for (const key of Object.keys(values || {})) {
            try {
                const res = await setValue(key, values[key]);
                results.ok.push(key);
                if (res.chunks) results.chunks.push({ key, chunks: res.chunks, bytes: res.bytes });
            } catch (e) {
                // Reported, never thrown: a full sync quota must not break a setting toggle.
                results.failed.push({ key, error: String((e && e.message) || e) });
                // Keep user work on this device so a full quota cannot lose it; migrate()
                // retries the upload on the next start.
                if (PROMOTED.indexOf(key) !== -1) {
                    try { await LOCAL.set({ [key]: values[key] }); } catch (err) { /* nothing more to do */ }
                }
            }
        }
        return results;
    }

    async function remove(keys) {
        const list = Array.isArray(keys) ? keys : [keys];
        const extra = [];
        for (const key of list) {
            extra.push(indexKey(key));
            const count = await previousChunkCount(key);
            for (let i = 0; i < count; i++) extra.push(chunkKey(key, i));
        }
        return enqueue(async () => {
            try {
                await SYNC.remove(list.concat(extra));
            } catch (e) { /* nothing there */ }
        });
    }

    function has(snapshot, key) {
        if (!snapshot) return false;
        if (snapshot[key] !== undefined) return true;
        return Object.prototype.hasOwnProperty.call(snapshot, indexKey(key));
    }

    /**
     * Push everything this device holds into sync.
     *
     * Settings normally live in sync already, so this mainly (a) uploads local leftovers
     * from before the migration, (b) re-uploads values whose earlier write failed on
     * quota, (c) pushes the local mirror of saved_themes/custom_styles with chunking.
     */
    async function upload() {
        const synced = (await SYNC.get(null).catch(() => ({}))) || {};
        const local = (await LOCAL.get(ALL_KEYS).catch(() => ({}))) || {};
        const currents = await read(null);
        const result = { uploaded: [], mirrored: [], failed: [], unchanged: [] };

        // 0. Per-course values that still sit in local storage.
        const prefixed = await scanPrefixed();
        const movedPrefixed = [];
        for (const key of Object.keys(prefixed)) {
            try {
                await setValue(key, prefixed[key]);
                result.uploaded.push(key);
                movedPrefixed.push(key);
            } catch (e) {
                // Kept in local: when sync is full this is the only copy left, and Upload
                // exists precisely for the case where sync is full.
                result.failed.push({ key, error: String((e && e.message) || e) });
            }
        }
        if (movedPrefixed.length) {
            try { await LOCAL.remove(movedPrefixed); } catch (e) { /* best effort */ }
        }

        // 1. Local leftovers win: on this device they are the newest value.
        for (const key of ALL_KEYS) {
            if (local[key] === undefined) continue;
            const same = JSON.stringify(currents[key]) === JSON.stringify(local[key]);
            if (same && has(synced, key)) { result.unchanged.push(key); continue; }
            try {
                const res = await setValue(key, local[key]);
                if (res.chunks) result.mirrored.push({ key, chunks: res.chunks, bytes: res.bytes });
                else result.uploaded.push(key);
            } catch (e) {
                result.failed.push({ key, error: String((e && e.message) || e) });
            }
        }

        // 2. Everything else already lives in sync. Re-assert it in one batched write (one
        //    write operation instead of ~200) so a value that failed on an earlier quota or
        //    rate-limit error gets another chance.
        const batch = {};
        Object.keys(currents).forEach(key => {
            if (ALL_KEYS.indexOf(key) !== -1) return;
            if (isChunkKey(key)) return;
            if (local[key] !== undefined) return;
            batch[key] = currents[key];
        });
        if (Object.keys(batch).length) {
            try {
                await SYNC.set(batch);
                result.unchanged = result.unchanged.concat(Object.keys(batch));
            } catch (e) {
                // A single oversized item fails the whole call, so fall back to one write
                // per key: setValue splits anything over the 8 KB per-item cap.
                for (const key of Object.keys(batch)) {
                    try {
                        const res = await setValue(key, batch[key]);
                        if (res.chunks) result.mirrored.push({ key, chunks: res.chunks, bytes: res.bytes });
                        else result.unchanged.push(key);
                    } catch (err) {
                        result.failed.push({ key, error: String((err && err.message) || err) });
                    }
                }
            }
        }

        // A promoted key that matches sync no longer needs its local copy (it is dead weight
        // and read() prefers the sync one). Keys that failed above stay put: they are the
        // only copy the user has left.
        const leftovers = PROMOTED.filter(key => local[key] !== undefined &&
            (result.uploaded.indexOf(key) !== -1 || result.unchanged.indexOf(key) !== -1));
        if (leftovers.length) {
            try { await LOCAL.remove(leftovers); } catch (e) { /* best effort */ }
        }

        return result;
    }

    /**
     * Pull sync down onto this device: the local mirror (saved_themes, custom_styles,
     * liked_themes) is replaced by what sync holds. Settings that live in sync are already
     * current - open Canvas tabs pick changes up through chrome.storage.onChanged.
     */
    async function download() {
        const synced = await read(null);
        const result = { restored: [], missing: [], failed: [], replaced: [], extraLocal: [], unchanged: [] };

        // Keys that only exist here: keep them, but say so - "download" must not wipe
        // something that never made it into sync.
        const localMirror = (await LOCAL.get(MIRRORED).catch(() => ({}))) || {};

        for (const key of MIRRORED) {
            const previous = localMirror[key];
            if (synced[key] === undefined) {
                if (previous !== undefined) result.extraLocal.push(key);
                result.missing.push(key);
                continue;
            }
            if (JSON.stringify(previous) === JSON.stringify(synced[key])) {
                result.unchanged.push(key);
                continue;
            }
            try {
                await LOCAL.set({ [key]: synced[key] });
                result.restored.push(key);
                if (previous !== undefined) result.replaced.push(key);
            } catch (e) {
                result.failed.push({ key, error: String((e && e.message) || e) });
            }
        }

        // A promoted key with a stale local copy is exactly the bug this button fixes -
        // but only when sync actually holds a value. A local copy with nothing behind it in
        // sync is the last copy on earth, so it is reported, not deleted.
        const promotedLocal = (await LOCAL.get(PROMOTED).catch(() => ({}))) || {};
        const stale = PROMOTED.filter(key => promotedLocal[key] !== undefined && synced[key] !== undefined);
        if (stale.length) {
            try { await LOCAL.remove(stale); } catch (e) { /* best effort */ }
            result.restored = result.restored.concat(stale);
        }

        for (const key of PROMOTED) {
            if (synced[key] === undefined) result.missing.push(key);
        }
        result.keptLocal = PROMOTED.filter(key => promotedLocal[key] !== undefined && synced[key] === undefined);

        return result;
    }

    /**
     * Upload local data the first time this version runs on a device.
     *
     * Precedence differs by key on purpose:
     *   - mirrored keys (saved_themes, custom_styles) always exist in local, so sync wins
     *     unless `force` is set - a second device must not clobber the first one;
     *   - promoted keys (streak, subtasks, ...) have no local copy at all once they are
     *     synced, so a local one is either pre-migration data or a write that failed on
     *     quota. It is the newest value and wins.
     */
    async function migrate(options) {
        const force = !!(options && options.force);
        const withPrefixes = !!(options && options.prefixes);
        const local = (await LOCAL.get(ALL_KEYS).catch(() => ({}))) || {};
        const synced = (await SYNC.get(null).catch(() => ({}))) || {};
        const report = { uploaded: [], kept: [], failed: [] };

        for (const key of ALL_KEYS) {
            const value = local[key];
            if (value === undefined) continue;
            // A promoted key normally has no local copy at all, so one that exists is either
            // pre-migration data or a write that failed on quota: it is the newest value and
            // must win. A mirrored key always has a local copy, so sync wins unless forced.
            const preferLocal = PROMOTED.indexOf(key) !== -1;
            if (!force && !preferLocal && has(synced, key)) { report.kept.push(key); continue; }
            try {
                await setValue(key, value);
                report.uploaded.push(key);
            } catch (e) {
                report.failed.push({ key, error: String((e && e.message) || e) });
            }
        }

        if (withPrefixes) {
            const prefixed = await scanPrefixed();
            const moved = [];
            for (const key of Object.keys(prefixed)) {
                // Same reasoning as above: these were local-only before, so a local copy is
                // the truth, not something to discard in favour of what sync already has.
                try {
                    await setValue(key, prefixed[key]);
                    report.uploaded.push(key);
                    moved.push(key);
                } catch (e) {
                    report.failed.push({ key, error: String((e && e.message) || e) });
                }
            }
            if (moved.length) {
                try { await LOCAL.remove(moved); } catch (e) { /* best effort */ }
            }
        }

        if (report.uploaded.length) {
            // Promoted keys must have a single source of truth from now on. A mirrored
            // key keeps its local copy: it is rewritten on every keystroke.
            const promotedDone = PROMOTED.filter(key => report.uploaded.indexOf(key) !== -1);
            if (promotedDone.length) {
                try { await LOCAL.remove(promotedDone); } catch (e) { /* best effort */ }
            }
        }
        return report;
    }

    function isEmptyValue(value) {
        if (value === undefined || value === null || value === "") return true;
        if (Array.isArray(value)) return value.length === 0;
        if (typeof value === "object") return Object.keys(value).length === 0;
        return false;
    }

    /**
     * Fill in mirrored data this device has never had. Only empty local slots are touched,
     * so a device that already has its own themes or CSS is never overwritten.
     */
    async function adopt() {
        let synced;
        try { synced = await read(null); } catch (e) { return []; }
        const local = (await LOCAL.get(MIRRORED).catch(() => ({}))) || {};
        const filled = [];
        for (const key of MIRRORED) {
            const incoming = synced[key];
            if (isEmptyValue(incoming)) continue;
            // Only a key this device has never stored is filled in. An explicitly emptied
            // value ({} after deleting the last theme) is the user's choice and stays.
            if (local[key] !== undefined) continue;
            try {
                await LOCAL.set({ [key]: incoming });
                filled.push(key);
            } catch (e) { /* quota or gone: keep going */ }
        }
        return filled;
    }

    // Snapshot for the Report issue > Sync panel.
    async function summary() {
        const synced = (await SYNC.get(null).catch(() => ({}))) || {};
        const used = await bytesInUse(SYNC);
        const chunked = [];
        Object.keys(synced).forEach(k => {
            if (k.slice(-CHUNK_INDEX_SUFFIX.length) !== CHUNK_INDEX_SUFFIX) return;
            const logical = k.slice(CHUNK_PREFIX.length, k.length - CHUNK_INDEX_SUFFIX.length);
            const idx = synced[k];
            chunked.push({ key: logical, chunks: (idx && idx.n) || 0, at: (idx && idx.at) || 0 });
        });
        const settings = Object.keys(synced).filter(k => !isChunkKey(k));
        const localMirror = (await LOCAL.get(MIRRORED).catch(() => ({}))) || {};
        const missing = MIRRORED.filter(key => synced[key] === undefined && !chunked.some(c => c.key === key));
        return {
            bytes: used,
            budget: TOTAL_BUDGET,
            settingKeys: settings.length,
            chunked: chunked,
            missingMirror: missing.filter(key => localMirror[key] !== undefined),
            notSynced: NOT_SYNCED,
        };
    }

    global.CRSync = {
        PROMOTED: PROMOTED,
        MIRRORED: MIRRORED,
        PREFIXED: PREFIXED,
        NOT_SYNCED: NOT_SYNCED,
        ALL_KEYS: ALL_KEYS,
        isChunkKey: isChunkKey,
        read: read,
        write: write,
        remove: remove,
        upload: upload,
        download: download,
        migrate: migrate,
        adopt: adopt,
        summary: summary,
        bytesInUse: bytesInUse,
    };
})(typeof globalThis !== "undefined" ? globalThis : self);
