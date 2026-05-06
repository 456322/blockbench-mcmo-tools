(function() {
    const PLUGIN_ID = 'visual_undo_backup_manager';
    const VERSION = '0.1.0';
    const STORAGE_KEY = 'visual_undo_backup_manager_settings';
    const BACKUP_FOLDER_NAME = 'blockbench-undo-backups';
    const MANIFEST_NAME = 'manifest.json';
    const GUARD_FOLDER_NAME = 'guard';
    const IGNORED_CONTENT_KEYS = {
        visibility: true,
        selected: true,
        primary_selected: true,
        isOpen: true
    };

    const TIMELINE_FILE = 'timeline.jsonl';
    const TIMELINE_ARCHIVE_DIR = 'timeline.archive';
    const TIMELINE_BUFFER_LIMIT = 32;
    const TIMELINE_FLUSH_DELAY_MS = 5000;
    const HISTORICAL_SESSION_FALLBACK = 'legacy';

    const defaultSettings = {
        enabled: true,
        backup_dir: '',
        backup_every: 20,
        retain: 50,
        ui_mode: 'idea',
        guard_enabled: true,
        guard_scan_interval: 3,
        ignore_rules: [],
        timeline_max_kb: 2048,
        timeline_archive_keep: 4,
        timeline_load_limit: 5000,
    };

    let state = loadSettings();
    let pathModule = null;
    let scopedFs = null;
    let actionOpenManager = null;
    let actionBackupNow = null;
    let compactPanel = null;
    let managerDialog = null;
    let listeners = [];
    let styleNode = null;
    let writeError = '';
    let lastKnownProjectUuid = '';
    let lastKnownProjectKey = '';
    let editsSinceBackup = {};
    let guardStates = {};
    let guardScanTimer = null;
    let guardScanBusy = false;
    let suppressGuardUntil = 0;
    let loadingGuardUntil = 0;
    let guardGeneration = 0;

    const sessionId = generateId('sess');
    let timelineBuffers = {};
    let timelineFlushTimer = null;
    let timelineCache = {};

    function loadSettings() {
        try {
            const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
            return Object.assign({}, defaultSettings, saved);
        } catch (err) {
            console.warn('[visual_undo_backup_manager] Failed to load settings', err);
            return Object.assign({}, defaultSettings);
        }
    }

    function saveSettings() {
        state.backup_every = Math.max(1, parseInt(state.backup_every) || defaultSettings.backup_every);
        state.retain = Math.max(1, parseInt(state.retain) || defaultSettings.retain);
        state.guard_scan_interval = Math.max(1, parseInt(state.guard_scan_interval) || defaultSettings.guard_scan_interval);
        if (!Array.isArray(state.ignore_rules)) state.ignore_rules = [];
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
        } catch (err) {
            console.warn('[visual_undo_backup_manager] Failed to save settings', err);
        }
        refreshViews();
        scheduleGuardScan(250);
    }

    function requirePath() {
        if (!pathModule && typeof require === 'function') {
            pathModule = require('path');
        }
        return pathModule;
    }

    function requireFs(optional) {
        if (!state.backup_dir || typeof require !== 'function') return null;
        if (!scopedFs) {
            scopedFs = require('fs', {
                scope: state.backup_dir,
                optional: optional !== false,
                message: '在选定目录中保存 Blockbench 撤销备份点。'
            });
        }
        return scopedFs;
    }

    function resetFsPermission() {
        scopedFs = null;
        writeError = '';
    }

    function showQuick(message, time) {
        if (typeof Blockbench !== 'undefined' && Blockbench.showQuickMessage) {
            Blockbench.showQuickMessage(message, time || 2200);
        }
    }

    function getProject() {
        return typeof Project !== 'undefined' ? Project : null;
    }

    function getUndoSystem() {
        const project = getProject();
        return project && project.undo ? project.undo : (typeof Undo !== 'undefined' ? Undo : null);
    }

    function getProjectUuid() {
        const project = getProject();
        if (!project) return '';
        return project.uuid || project.name || 'unnamed_project';
    }

    function getProjectKey() {
        const project = getProject();
        if (!project) return '';
        const savePath = project.save_path || '';
        const exportPath = project.export_path || '';
        if (savePath) return 'saved_' + hashString(normalizePathKey(savePath));
        if (exportPath) return 'exported_' + hashString(normalizePathKey(exportPath));
        return 'session_' + (project.uuid || 'unnamed');
    }

    function sanitizeSegment(value) {
        return String(value || 'unnamed')
            .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
            .replace(/\.+$/g, '_')
            .substring(0, 120) || 'unnamed';
    }

    function getSafeProjectName() {
        const project = getProject();
        return sanitizeSegment(project && project.name ? project.name : '未命名');
    }

    function formatDate(date) {
        try {
            return new Date(date || Date.now()).toLocaleString();
        } catch (err) {
            return '';
        }
    }

    function formatClock(date) {
        try {
            return new Date(date || Date.now()).toLocaleTimeString();
        } catch (err) {
            return '';
        }
    }

    function clonePlain(value, seen) {
        if (value === undefined || typeof value === 'function') return undefined;
        if (value === null || typeof value !== 'object') return value;
        seen = seen || (typeof WeakSet !== 'undefined' ? new WeakSet() : null);
        if (seen) {
            if (seen.has(value)) return '[Circular]';
            seen.add(value);
        }
        if (Array.isArray(value)) {
            return value.map(item => clonePlain(item, seen)).filter(item => item !== undefined);
        }
        const out = {};
        Object.keys(value).sort().forEach(key => {
            if (IGNORED_CONTENT_KEYS[key]) return;
            const child = clonePlain(value[key], seen);
            if (child !== undefined) out[key] = child;
        });
        return out;
    }

    function stableStringify(value) {
        if (value === undefined) return '';
        if (value === null || typeof value !== 'object') return JSON.stringify(value);
        if (Array.isArray(value)) {
            return '[' + value.map(stableStringify).join(',') + ']';
        }
        return '{' + Object.keys(value).sort().map(key => {
            return JSON.stringify(key) + ':' + stableStringify(value[key]);
        }).join(',') + '}';
    }

    function hashString(text) {
        let hash = 2166136261;
        for (let i = 0; i < text.length; i++) {
            hash ^= text.charCodeAt(i);
            hash += (hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24);
        }
        return ('00000000' + (hash >>> 0).toString(16)).slice(-8);
    }

    function generateId(prefix) {
        const rand = Math.floor(Math.random() * 0xfffff).toString(16);
        return (prefix || 'id') + '_' + Date.now().toString(36) + '_' + rand;
    }

    function normalizePathKey(p) {
        if (!p) return '';
        let out = String(p).replace(/\\/g, '/').trim();
        const isWin = (typeof process !== 'undefined' && process.platform === 'win32') ||
            (typeof navigator !== 'undefined' && /win/i.test(navigator.platform || ''));
        if (isWin) out = out.toLowerCase();
        out = out.replace(/\/+$/g, '');
        return out;
    }

    function objectLength(value) {
        if (!value) return 0;
        if (Array.isArray(value)) return value.length;
        if (typeof value === 'object') return Object.keys(value).length;
        return 1;
    }

    function sortByUuid(list) {
        return (list || []).slice().sort((a, b) => String(a && a.uuid || '').localeCompare(String(b && b.uuid || '')));
    }

    function safeCopy(obj, method, fallbackKeys) {
        try {
            if (obj && method && typeof obj[method] === 'function') {
                return clonePlain(obj[method]());
            }
        } catch (err) {}
        const copy = {};
        (fallbackKeys || []).forEach(key => {
            if (obj && obj[key] !== undefined && !IGNORED_CONTENT_KEYS[key]) copy[key] = clonePlain(obj[key]);
        });
        return copy;
    }

    function getCollection(name) {
        try {
            let ref = null;
            if (name === 'Group' && typeof Group !== 'undefined') ref = Group;
            if (name === 'Texture' && typeof Texture !== 'undefined') ref = Texture;
            if (name === 'Collection' && typeof Collection !== 'undefined') ref = Collection;
            if (name === 'Animation' && typeof Animation !== 'undefined') ref = Animation;
            if (name === 'AnimationController' && typeof AnimationController !== 'undefined') ref = AnimationController;
            if (ref && Array.isArray(ref.all)) return ref.all;
            const windowRef = typeof window !== 'undefined' ? window[name] : null;
            return windowRef && Array.isArray(windowRef.all) ? windowRef.all : [];
        } catch (err) {
            return [];
        }
    }

    function getProjectFingerprint() {
        const project = getProject();
        if (!project) return null;
        const payload = {
            format: typeof Format !== 'undefined' && Format ? Format.id : '',
            name: project.name || '',
            resolution: {
                width: project.texture_width,
                height: project.texture_height,
                box_uv: project.box_uv
            },
            elements: sortByUuid(project.elements || (typeof Outliner !== 'undefined' ? Outliner.elements : [])).map(el => safeCopy(el, 'getUndoCopy', ['uuid', 'type', 'name', 'origin', 'from', 'to', 'rotation', 'faces', 'children'])),
            groups: sortByUuid(getCollection('Group')).map(group => safeCopy(group, 'getChildlessCopy', ['uuid', 'name', 'origin', 'rotation', 'children'])),
            textures: sortByUuid(getCollection('Texture')).map(tex => safeCopy(tex, 'getUndoCopy', ['uuid', 'name', 'source', 'path', 'width', 'height', 'uv_width', 'uv_height', 'mode'])),
            collections: sortByUuid(getCollection('Collection')).map(collection => safeCopy(collection, 'getUndoCopy', ['uuid', 'name', 'children'])),
            animations: sortByUuid(getCollection('Animation')).map(animation => safeCopy(animation, 'getUndoCopy', ['uuid', 'name', 'length', 'animators', 'markers'])),
            animation_controllers: sortByUuid(getCollection('AnimationController')).map(controller => safeCopy(controller, 'getUndoCopy', ['uuid', 'name', 'states', 'transitions'])),
            display: clonePlain(project.display_settings || {})
        };
        const normalized = clonePlain(payload);
        const text = stableStringify(normalized);
        return {
            hash: hashString(text),
            text,
            payload: normalized,
            counts: {
                elements: payload.elements.length,
                groups: payload.groups.length,
                textures: payload.textures.length,
                collections: payload.collections.length,
                animations: payload.animations.length,
                animation_controllers: payload.animation_controllers.length
            }
        };
    }

    function getSaveFingerprint(save) {
        if (!save) return null;
        const payload = {};
        ['elements', 'outliner', 'groups', '_groups', 'collections', 'textures', 'texture_groups', 'layers', 'texture_order', 'settings', 'uv_mode', 'animations', 'keyframes', 'animation_controllers', 'animation_controller_state', 'display_slots', 'exploded_view'].forEach(key => {
            if (save[key] !== undefined) payload[key] = clonePlain(save[key]);
        });
        const text = stableStringify(payload);
        return {
            hash: hashString(text),
            text,
            payload
        };
    }

    function getChangedScopes(beforePayload, afterPayload) {
        const before = beforePayload || {};
        const after = afterPayload || {};
        const scopes = [];
        const keys = {};
        Object.keys(before).forEach(key => keys[key] = true);
        Object.keys(after).forEach(key => keys[key] = true);
        Object.keys(keys).sort().forEach(key => {
            if (stableStringify(before[key]) !== stableStringify(after[key])) scopes.push(key);
        });
        return scopes;
    }

    function getProjectGuardState() {
        const uuid = getProjectUuid();
        if (!uuid) return null;
        if (!guardStates[uuid]) {
            guardStates[uuid] = {
                baseline: null,
                last_hash: '',
                status: 'unknown',
                status_text: '等待基线',
                anomalies: [],
                chain: [],
                last_event_at: 0,
                last_scan_at: 0,
                pending_notice: false
            };
        }
        return guardStates[uuid];
    }

    function getGuardStatus() {
        const guard = getProjectGuardState();
        if (!getProject()) return '无项目';
        if (!state.guard_enabled) return '守护已暂停';
        if (Date.now() < loadingGuardUntil || guard && guard.status === 'loading') return '模型加载中';
        if (!guard || !guard.baseline) return '建立基线中';
        if (guard.anomalies.some(item => !item.ignored && !item.resolved)) return '发现未记录修改';
        if (guard.anomalies.some(item => item.ignored && !item.resolved)) return '已忽略异常';
        return '链路正常';
    }

    function getOpenAnomalies() {
        const guard = getProjectGuardState();
        if (!guard || !Array.isArray(guard.anomalies)) return [];
        return guard.anomalies
            .filter(item => item && !item.ignored && !item.resolved)
            .slice()
            .sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
    }

    function getIgnoreSignature(scopes, counts) {
        return stableStringify({
            scopes: (scopes || []).slice().sort(),
            counts: counts || {}
        });
    }

    function isIgnoredSignature(signature) {
        return Array.isArray(state.ignore_rules) && state.ignore_rules.some(rule => rule && rule.signature === signature);
    }

    function addIgnoreRule(anomaly) {
        if (!anomaly || !anomaly.signature) return;
        if (!Array.isArray(state.ignore_rules)) state.ignore_rules = [];
        if (!isIgnoredSignature(anomaly.signature)) {
            state.ignore_rules.push({
                signature: anomaly.signature,
                label: anomaly.summary || '未记录修改',
                created_at: Date.now()
            });
            saveSettings();
        }
        // Remove all existing matching anomalies from every project state — they should not
        // continue to clutter the list now that the signature is ignored.
        Object.keys(guardStates).forEach(uuid => {
            const g = guardStates[uuid];
            if (!g || !Array.isArray(g.anomalies)) return;
            g.anomalies = g.anomalies.filter(item => !item || item.signature !== anomaly.signature || item.repair_file);
        });
        // Advance the baseline so the just-ignored drift no longer keeps re-firing
        const guard = getProjectGuardState();
        if (guard) {
            const fp = getProjectFingerprint();
            if (fp) setGuardBaseline('ignore_rule', fp);
        }
        refreshViews();
        showQuick('已加入忽略规则。');
    }

    function clearIgnoreRules() {
        state.ignore_rules = [];
        saveSettings();
        showQuick('已清空忽略规则。');
    }

    function setGuardBaseline(reason, fingerprint) {
        const guard = getProjectGuardState();
        if (!guard) return;
        const fp = fingerprint || getProjectFingerprint();
        if (!fp) return;
        guard.baseline = fp;
        guard.last_hash = fp.hash;
        guard.status = 'ok';
        guard.status_text = '链路正常';
        guard.last_event_at = Date.now();
        guard.pending_notice = false;
        if (reason !== 'scan') refreshViews();
    }

    function enterLoadingGuard(reason, delay) {
        guardGeneration++;
        loadingGuardUntil = Date.now() + (delay || 3500);
        suppressGuardUntil = loadingGuardUntil;
        const guard = getProjectGuardState();
        if (guard) {
            guard.baseline = null;
            guard.last_hash = '';
            guard.status = 'loading';
            guard.status_text = '模型加载中';
            guard.pending_notice = false;
        }
        stopGuardScan();
        refreshViews();
        scheduleBaselineAfterLoading(guardGeneration, delay || 3500);
    }

    function scheduleBaselineAfterLoading(generation, delay) {
        setTimeout(() => {
            if (generation !== guardGeneration || !getProject() || !state.guard_enabled) return;
            const first = getProjectFingerprint();
            setTimeout(() => {
                if (generation !== guardGeneration || !getProject() || !state.guard_enabled) return;
                const second = getProjectFingerprint();
                if (!first || !second) return;
                if (first.hash === second.hash) {
                    setGuardBaseline('project_stable', second);
                    loadingGuardUntil = 0;
                    scheduleGuardScan(Math.max(1000, (parseInt(state.guard_scan_interval) || defaultSettings.guard_scan_interval) * 1000));
                } else {
                    loadingGuardUntil = Date.now() + 1500;
                    suppressGuardUntil = loadingGuardUntil;
                    scheduleBaselineAfterLoading(generation, 1500);
                }
            }, 500);
        }, delay || 3500);
    }

    function summarizeCounts(before, after) {
        const counts = {};
        const keys = {};
        Object.keys(before || {}).forEach(key => keys[key] = true);
        Object.keys(after || {}).forEach(key => keys[key] = true);
        Object.keys(keys).sort().forEach(key => {
            if ((before && before[key]) !== (after && after[key])) {
                counts[key] = {
                    before: before && before[key] || 0,
                    after: after && after[key] || 0
                };
            }
        });
        return counts;
    }

    function createAnomaly(current) {
        const guard = getProjectGuardState();
        if (!guard || !guard.baseline || !current) return null;
        const scopes = getChangedScopes(guard.baseline.payload, current.payload);
        const count_delta = summarizeCounts(guard.baseline.counts, current.counts);
        const signature = getIgnoreSignature(scopes, count_delta);
        if (isIgnoredSignature(signature)) {
            // Already ignored — just advance baseline, never create a record
            setGuardBaseline('scan_ignored', current);
            return null;
        }
        const existing = guard.anomalies.find(item => item && item.signature === signature && !item.resolved && !item.ignored);
        if (existing) {
            existing.current_hash = current.hash;
            existing.count_delta = count_delta;
            existing.scopes = scopes;
            existing.last_seen_at = Date.now();
            guard.status = 'anomaly';
            guard.status_text = '发现未记录修改';
            guard.last_hash = current.hash;
            return existing;
        }
        const undo = getUndoSystem();
        const anomaly = {
            id: 'anomaly_' + Date.now() + '_' + Math.floor(Math.random() * 10000),
            created_at: Date.now(),
            last_seen_at: Date.now(),
            type: 'untracked_patch',
            status: 'open',
            ignored: false,
            baseline_hash: guard.baseline.hash,
            current_hash: current.hash,
            undo_index: undo ? undo.index : 0,
            scopes,
            count_delta,
            signature,
            summary: scopes.length ? scopes.join(', ') : '模型内容',
            repair_file: ''
        };
        guard.anomalies.unshift(anomaly);
        const cap = 100;
        if (guard.anomalies.length > cap) {
            guard.anomalies = guard.anomalies.filter(item => item && item.repair_file).concat(
                guard.anomalies.filter(item => item && !item.repair_file).slice(0, cap)
            );
        }
        guard.status = 'anomaly';
        guard.status_text = '发现未记录修改';
        guard.last_hash = current.hash;
        writeGuardDiagnostics(anomaly, true);
        showQuick('发现未记录修改，已在撤销备份管理器标红。', 3200);
        return anomaly;
    }

    function getGuardDir() {
        const projectDir = getProjectBackupDir();
        return projectDir ? requirePath().join(projectDir, GUARD_FOLDER_NAME) : '';
    }

    function writeGuardDiagnostics(anomaly, includeCurrent) {
        if (!anomaly || !state.backup_dir || !getProject()) return;
        const fs = requireFs(true);
        if (!fs) return;
        try {
            const dir = getGuardDir();
            if (!dir) return;
            ensureDir(fs, getProjectBackupDir());
            ensureDir(fs, dir);
            const file = anomaly.id + '.json';
            const data = Object.assign({}, anomaly, {
                project_uuid: getProjectUuid(),
                project_name: getProject().name || '未命名',
                saved_at: Date.now()
            });
            if (includeCurrent) data.current_snapshot_hash = anomaly.current_hash;
            fs.writeFileSync(requirePath().join(dir, file), JSON.stringify(data, null, 2), 'utf-8');
        } catch (err) {
            console.warn('[visual_undo_backup_manager] Failed to write guard diagnostics', err);
        }
    }

    function buildRepairFileName(anomaly) {
        const date = new Date();
        const stamp = [
            date.getFullYear(),
            String(date.getMonth() + 1).padStart(2, '0'),
            String(date.getDate()).padStart(2, '0'),
            '_',
            String(date.getHours()).padStart(2, '0'),
            String(date.getMinutes()).padStart(2, '0'),
            String(date.getSeconds()).padStart(2, '0')
        ].join('');
        return 'repair_' + stamp + '_' + (anomaly ? anomaly.id : 'guard') + '_' + getSafeProjectName() + '.bbmodel';
    }

    function createRepairBackup(anomaly) {
        if (!anomaly) return false;
        if (!getProject()) {
            showQuick('当前没有打开项目。');
            return false;
        }
        if (!state.backup_dir) {
            showQuick('请先选择备份目录。');
            openSettingsDialog();
            return false;
        }
        const fs = requireFs(false);
        if (!fs) {
            writeError = '文件系统权限被拒绝。';
            refreshViews();
            return false;
        }
        const path = requirePath();
        try {
            const projectDir = getProjectBackupDir();
            ensureDir(fs, getBaseBackupDir());
            ensureDir(fs, projectDir);
            const manifest = readManifest();
            const safeEntry = manifest.backups.find(entry => {
                if (!entry || !entry.file || entry.reason === 'repair') return false;
                if (entry.anomaly_count && entry.anomaly_count > 0) return false;
                if (entry.guard_status === '发现未记录修改' || entry.guard_status === 'anomaly') return false;
                return true;
            });
            if (!safeEntry) {
                showQuick('没有可用的安全备份点，无法生成修复备份点。', 3200);
                return false;
            }
            if (safeEntry.file.includes('..') || path.isAbsolute(safeEntry.file)) {
                throw new Error('不安全的备份文件名');
            }
            const sourcePath = path.join(projectDir, safeEntry.file);
            const file = buildRepairFileName(anomaly);
            const targetPath = path.join(projectDir, file);
            const content = fs.readFileSync(sourcePath, 'utf-8');
            atomicWriteFile(fs, targetPath, content);

            const undo = getUndoSystem();
            const entry = {
                file,
                created_at: Date.now(),
                reason: 'repair',
                edit_count: undo && undo.history ? undo.history.length : 0,
                undo_index: undo ? undo.index : 0,
                action: '修复备份点',
                action_type: 'repair',
                guard_status: 'repair',
                anomaly_id: anomaly.id,
                source_file: safeEntry.file,
                blockbench_version: typeof Blockbench !== 'undefined' ? Blockbench.version : ''
            };
            manifest.project_uuid = getProjectUuid();
            manifest.project_key = getProjectKey();
            manifest.project_name = getProject().name || '未命名';
            manifest.backups.push(entry);
            manifest.backups.sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
            pruneBackups(fs, projectDir, manifest);
            writeManifest(fs, manifest);

            anomaly.repair_file = file;
            anomaly.status = anomaly.ignored ? 'ignored' : 'repair';
            writeGuardDiagnostics(anomaly, false);
            refreshViews();
            showQuick('已生成修复备份点。');
            return true;
        } catch (err) {
            writeError = '无法生成修复备份点：' + err;
            console.warn('[visual_undo_backup_manager] ' + writeError);
            refreshViews();
            showQuick('无法生成修复备份点。');
            return false;
        }
    }

    function handleUndoStart() {
        const guard = getProjectGuardState();
        if (!guard || !state.guard_enabled) return;
        const fp = getProjectFingerprint();
        if (fp) guard.edit_start_hash = fp.hash;
    }

    function handleFinishedEdit(event) {
        updateLastKnownProject();
        if (Date.now() < loadingGuardUntil) {
            setGuardBaseline('loading_edit');
            refreshViews();
            return;
        }
        const undo = getUndoSystem();
        const guard = getProjectGuardState();
        const entry = undo && undo.history && undo.index > 0 ? undo.history[undo.index - 1] : null;
        const before = entry && entry.before ? getSaveFingerprint(entry.before) : null;
        const post = entry && entry.post ? getSaveFingerprint(entry.post) : null;
        const meaningful = !!(before && post && before.hash !== post.hash);

        suppressGuardUntil = Date.now() + 1000;
        if (guard && meaningful) {
            guard.chain.push({
                created_at: Date.now(),
                undo_index: undo ? undo.index : 0,
                action: event && event.message || entry && entry.action || '未命名编辑',
                before_hash: before.hash,
                post_hash: post.hash,
                scopes: getChangedScopes(before.payload, post.payload)
            });
            if (guard.chain.length > 300) guard.chain.splice(0, guard.chain.length - 300);
        }

        const current = getProjectFingerprint();
        if (meaningful) {
            editsSinceBackup[getProjectKey()] = (editsSinceBackup[getProjectKey()] || 0) + 1;
            setGuardBaseline('finished_edit', current);
        } else if (current) {
            setGuardBaseline('ignored_edit', current);
        }

        let snapshotFile = '';
        if (meaningful && shouldBackupAfterEdit()) {
            snapshotFile = createBackup('automatic') || '';
        } else {
            refreshViews();
        }

        if (meaningful && before && post) {
            appendTimelineRecord(buildTimelineRecord({
                action: event && event.message || entry && entry.action || '未命名编辑',
                type: entry && entry.type || 'edit',
                before_hash: before.hash,
                post_hash: post.hash,
                scopes: getChangedScopes(before.payload, post.payload),
                snapshot_file: snapshotFile || undefined
            }));
        }

        scheduleGuardScan();
    }

    function handleKnownStateChange() {
        suppressGuardUntil = Date.now() + 1000;
        setTimeout(() => {
            setGuardBaseline('known_change');
            refreshViews();
            scheduleGuardScan();
        }, 80);
    }

    function runGuardScan() {
        if (guardScanBusy || !state.guard_enabled || !getProject()) return;
        if (Date.now() < loadingGuardUntil) {
            scheduleGuardScan(Math.max(1000, loadingGuardUntil - Date.now()));
            return;
        }
        if (Date.now() < suppressGuardUntil) {
            scheduleGuardScan();
            return;
        }
        guardScanBusy = true;
        try {
            const guard = getProjectGuardState();
            const current = getProjectFingerprint();
            if (!guard || !current) return;
            guard.last_scan_at = Date.now();
            if (!guard.baseline) {
                setGuardBaseline('scan', current);
                return;
            }
            if (current.hash === guard.baseline.hash) {
                guard.last_hash = current.hash;
                if (!guard.anomalies.some(item => !item.ignored && !item.resolved)) {
                    guard.status = 'ok';
                    guard.status_text = '链路正常';
                }
                refreshViews();
                return;
            }
            createAnomaly(current);
            refreshViews();
        } catch (err) {
            console.warn('[visual_undo_backup_manager] Guard scan failed', err);
        } finally {
            guardScanBusy = false;
            scheduleGuardScan();
        }
    }

    function scheduleGuardScan(delay) {
        if (guardScanTimer) clearTimeout(guardScanTimer);
        if (!state.guard_enabled) return;
        const seconds = Math.max(1, parseInt(state.guard_scan_interval) || defaultSettings.guard_scan_interval);
        guardScanTimer = setTimeout(runGuardScan, delay !== undefined ? delay : seconds * 1000);
    }

    function stopGuardScan() {
        if (guardScanTimer) clearTimeout(guardScanTimer);
        guardScanTimer = null;
    }

    function ensureDir(fs, dir) {
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, {recursive: true});
        }
    }

    function atomicWriteFile(fs, filePath, content) {
        const tmp = filePath + '.tmp';
        fs.writeFileSync(tmp, content, 'utf-8');
        try {
            fs.renameSync(tmp, filePath);
        } catch (err) {
            try {
                if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
                fs.renameSync(tmp, filePath);
            } catch (err2) {
                try { fs.unlinkSync(tmp); } catch (err3) {}
                throw err2;
            }
        }
    }

    function buildTimelineRecord(extra) {
        const undo = getUndoSystem();
        const base = {
            step_id: generateId('step'),
            session_id: sessionId,
            ts: Date.now(),
            undo_index: undo ? undo.index : 0
        };
        return Object.assign(base, extra || {});
    }

    function appendTimelineRecord(record) {
        if (!record) return;
        const key = getProjectKey();
        if (!key) return;
        if (!timelineBuffers[key]) timelineBuffers[key] = [];
        timelineBuffers[key].push(record);
        if (timelineBuffers[key].length >= TIMELINE_BUFFER_LIMIT) {
            flushTimeline(true);
        } else {
            scheduleTimelineFlush();
        }
    }

    function scheduleTimelineFlush() {
        if (timelineFlushTimer) return;
        timelineFlushTimer = setTimeout(() => {
            timelineFlushTimer = null;
            flushTimeline(false);
        }, TIMELINE_FLUSH_DELAY_MS);
    }

    function flushTimeline(force) {
        if (timelineFlushTimer) {
            clearTimeout(timelineFlushTimer);
            timelineFlushTimer = null;
        }
        if (!state.backup_dir) return;
        const fs = requireFs(true);
        if (!fs) return;
        const path = requirePath();
        const keys = Object.keys(timelineBuffers);
        for (const key of keys) {
            const buffer = timelineBuffers[key];
            if (!buffer || !buffer.length) {
                delete timelineBuffers[key];
                continue;
            }
            const dir = path.join(getBaseBackupDir(), sanitizeSegment(key));
            const filePath = path.join(dir, TIMELINE_FILE);
            try {
                ensureDir(fs, getBaseBackupDir());
                ensureDir(fs, dir);
                const lines = buffer.map(rec => JSON.stringify(rec)).join('\n') + '\n';
                fs.appendFileSync(filePath, lines, 'utf-8');
                if (timelineCache[key]) {
                    Array.prototype.push.apply(timelineCache[key], buffer);
                    const limit = Math.max(100, parseInt(state.timeline_load_limit) || defaultSettings.timeline_load_limit);
                    if (timelineCache[key].length > limit * 2) {
                        timelineCache[key] = timelineCache[key].slice(-limit);
                    }
                }
                delete timelineBuffers[key];
                maybeRotateTimeline(fs, dir, filePath);
            } catch (err) {
                writeError = '无法写入历史日志：' + err;
                console.warn('[visual_undo_backup_manager] timeline flush failed', err);
                if (!force) return;
            }
        }
    }

    function maybeRotateTimeline(fs, dir, filePath) {
        try {
            const maxBytes = Math.max(16, parseInt(state.timeline_max_kb) || defaultSettings.timeline_max_kb) * 1024;
            const stat = fs.statSync(filePath);
            if (stat.size < maxBytes) return;
            const path = requirePath();
            const archiveDir = path.join(dir, TIMELINE_ARCHIVE_DIR);
            ensureDir(fs, archiveDir);
            const archived = path.join(archiveDir, 'timeline.' + Date.now() + '.jsonl');
            fs.renameSync(filePath, archived);
            pruneTimelineArchive(fs, archiveDir);
        } catch (err) {
            console.warn('[visual_undo_backup_manager] timeline rotate failed', err);
        }
    }

    function pruneTimelineArchive(fs, archiveDir) {
        try {
            const keep = Math.max(1, parseInt(state.timeline_archive_keep) || defaultSettings.timeline_archive_keep);
            const entries = fs.readdirSync(archiveDir)
                .filter(name => /^timeline\.\d+\.jsonl$/.test(name))
                .sort();
            const path = requirePath();
            while (entries.length > keep) {
                const old = entries.shift();
                try { fs.unlinkSync(path.join(archiveDir, old)); } catch (err) {}
            }
        } catch (err) {
            console.warn('[visual_undo_backup_manager] timeline prune failed', err);
        }
    }

    function parseTimelineLines(text) {
        const records = [];
        if (!text) return records;
        const lines = text.split(/\r?\n/);
        for (const line of lines) {
            if (!line) continue;
            try {
                const obj = JSON.parse(line);
                if (obj && obj.step_id) records.push(obj);
            } catch (err) {
                // torn or malformed line — skip silently
            }
        }
        return records;
    }

    function loadTimeline(key) {
        if (!key) return [];
        if (timelineCache[key]) return timelineCache[key];
        const fs = requireFs(true);
        const path = requirePath();
        if (!fs || !state.backup_dir) {
            timelineCache[key] = [];
            return [];
        }
        const dir = path.join(getBaseBackupDir(), sanitizeSegment(key));
        const archiveDir = path.join(dir, TIMELINE_ARCHIVE_DIR);
        const filePath = path.join(dir, TIMELINE_FILE);
        const records = [];
        try {
            if (fs.existsSync(archiveDir)) {
                const archives = fs.readdirSync(archiveDir)
                    .filter(name => /^timeline\.\d+\.jsonl$/.test(name))
                    .sort();
                for (const name of archives) {
                    try {
                        const text = fs.readFileSync(path.join(archiveDir, name), 'utf-8');
                        Array.prototype.push.apply(records, parseTimelineLines(text));
                    } catch (err) {
                        console.warn('[visual_undo_backup_manager] failed reading archive', name, err);
                    }
                }
            }
            if (fs.existsSync(filePath)) {
                try {
                    const text = fs.readFileSync(filePath, 'utf-8');
                    Array.prototype.push.apply(records, parseTimelineLines(text));
                } catch (err) {
                    console.warn('[visual_undo_backup_manager] failed reading timeline', err);
                }
            }
        } catch (err) {
            console.warn('[visual_undo_backup_manager] loadTimeline failed', err);
        }
        const limit = Math.max(100, parseInt(state.timeline_load_limit) || defaultSettings.timeline_load_limit);
        const sliced = records.length > limit ? records.slice(-limit) : records;
        timelineCache[key] = sliced;
        return sliced;
    }

    function migrateProjectFolder(oldKey, newKey) {
        if (!oldKey || !newKey || oldKey === newKey) return;
        if (!state.backup_dir) return;
        const fs = requireFs(true);
        if (!fs) return;
        const path = requirePath();
        const oldDir = path.join(getBaseBackupDir(), sanitizeSegment(oldKey));
        const newDir = path.join(getBaseBackupDir(), sanitizeSegment(newKey));
        try {
            if (!fs.existsSync(oldDir)) return;
            if (!fs.existsSync(newDir)) {
                fs.renameSync(oldDir, newDir);
            } else {
                mergeTimelineFiles(fs, oldDir, newDir);
                try { fs.rmSync(oldDir, {recursive: true, force: true}); } catch (err) {
                    try { fs.rmdirSync(oldDir, {recursive: true}); } catch (err2) {}
                }
            }
            // remap in-memory state
            if (timelineBuffers[oldKey]) {
                if (!timelineBuffers[newKey]) timelineBuffers[newKey] = [];
                Array.prototype.push.apply(timelineBuffers[newKey], timelineBuffers[oldKey]);
                delete timelineBuffers[oldKey];
            }
            if (timelineCache[oldKey]) {
                timelineCache[newKey] = (timelineCache[newKey] || []).concat(timelineCache[oldKey]);
                delete timelineCache[oldKey];
            }
            if (editsSinceBackup[oldKey] !== undefined) {
                editsSinceBackup[newKey] = (editsSinceBackup[newKey] || 0) + editsSinceBackup[oldKey];
                delete editsSinceBackup[oldKey];
            }
        } catch (err) {
            console.warn('[visual_undo_backup_manager] migrateProjectFolder failed', err);
        }
    }

    function mergeTimelineFiles(fs, srcDir, dstDir) {
        const path = requirePath();
        const srcFile = path.join(srcDir, TIMELINE_FILE);
        const dstFile = path.join(dstDir, TIMELINE_FILE);
        try {
            if (fs.existsSync(srcFile)) {
                const text = fs.readFileSync(srcFile, 'utf-8');
                if (text) fs.appendFileSync(dstFile, text.endsWith('\n') ? text : text + '\n', 'utf-8');
            }
            const srcArch = path.join(srcDir, TIMELINE_ARCHIVE_DIR);
            const dstArch = path.join(dstDir, TIMELINE_ARCHIVE_DIR);
            if (fs.existsSync(srcArch)) {
                ensureDir(fs, dstArch);
                const names = fs.readdirSync(srcArch);
                for (const name of names) {
                    try { fs.renameSync(path.join(srcArch, name), path.join(dstArch, name)); } catch (err) {}
                }
            }
        } catch (err) {
            console.warn('[visual_undo_backup_manager] mergeTimelineFiles failed', err);
        }
    }

    function getBaseBackupDir() {
        if (!state.backup_dir) return '';
        return requirePath().join(state.backup_dir, BACKUP_FOLDER_NAME);
    }

    function getProjectBackupDir() {
        if (!state.backup_dir || !getProject()) return '';
        return requirePath().join(getBaseBackupDir(), sanitizeSegment(getProjectKey()));
    }

    function getManifestPath() {
        const projectDir = getProjectBackupDir();
        return projectDir ? requirePath().join(projectDir, MANIFEST_NAME) : '';
    }

    function getEmptyManifest() {
        const project = getProject();
        return {
            plugin: PLUGIN_ID,
            version: VERSION,
            project_uuid: getProjectUuid(),
            project_name: project && project.name ? project.name : '未命名',
            updated_at: Date.now(),
            backups: []
        };
    }

    function readManifest() {
        const fs = requireFs(true);
        if (!fs || !state.backup_dir || !getProject()) return getEmptyManifest();
        const manifestPath = getManifestPath();
        try {
            if (!fs.existsSync(manifestPath)) return getEmptyManifest();
            const data = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
            if (!data || !Array.isArray(data.backups)) return getEmptyManifest();
            data.backups.sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
            return Object.assign(getEmptyManifest(), data);
        } catch (err) {
            writeError = '无法读取备份清单：' + err;
            console.warn('[visual_undo_backup_manager] ' + writeError);
            return getEmptyManifest();
        }
    }

    function writeManifest(fs, manifest) {
        manifest.updated_at = Date.now();
        atomicWriteFile(fs, getManifestPath(), JSON.stringify(manifest, null, 2));
    }

    function getHistoryRows() {
        const undo = getUndoSystem();
        if (!undo || !Array.isArray(undo.history)) return [];
        const manifest = readManifest();
        const backupIndexes = {};
        const backupByFile = {};
        manifest.backups.forEach(entry => {
            backupIndexes[entry.undo_index] = entry;
            if (entry && entry.file) backupByFile[entry.file] = entry;
        });
        const rows = [];

        // Historical (cross-session) rows
        const key = getProjectKey();
        const historical = key ? (timelineCache[key] || []) : [];
        if (historical.length) {
            const bySession = {};
            historical.forEach(rec => {
                if (!rec || rec.session_id === sessionId) return;
                const sid = rec.session_id || HISTORICAL_SESSION_FALLBACK;
                if (!bySession[sid]) bySession[sid] = [];
                bySession[sid].push(rec);
            });
            const sessionIds = Object.keys(bySession).sort((a, b) => {
                const ta = bySession[a][0].ts || 0;
                const tb = bySession[b][0].ts || 0;
                return ta - tb;
            });
            sessionIds.forEach(sid => {
                const records = bySession[sid].slice().sort((a, b) => (a.ts || 0) - (b.ts || 0));
                rows.push({
                    index: 'session_' + sid,
                    number: '·',
                    action: '历史会话 · ' + formatDate(records[0].ts) + ' · ' + records.length + ' 步',
                    type: 'session',
                    time: '',
                    current: false,
                    backed_up: false,
                    backup: null,
                    session_divider: true
                });
                records.forEach(rec => {
                    const backup = rec.snapshot_file ? backupByFile[rec.snapshot_file] || null : null;
                    rows.push({
                        index: 'hist_' + rec.step_id,
                        number: '~',
                        action: rec.action || '未命名编辑',
                        type: rec.type || 'edit',
                        time: rec.ts ? formatClock(rec.ts) : '',
                        current: false,
                        backed_up: !!backup,
                        backup,
                        historical: true,
                        snapshot_file: rec.snapshot_file || ''
                    });
                });
            });
        }

        rows.push({
            index: 0,
            number: 0,
            action: '初始状态',
            type: 'original',
            time: '',
            current: undo.index === 0,
            backed_up: !!backupIndexes[0],
            backup: backupIndexes[0] || null
        });
        undo.history.forEach((entry, i) => {
            const index = i + 1;
            rows.push({
                index,
                number: index,
                action: entry.action || '未命名编辑',
                type: entry.type || 'edit',
                time: entry.time ? formatClock(entry.time) : '',
                current: index === undo.index,
                backed_up: !!backupIndexes[index],
                backup: backupIndexes[index] || null
            });
        });
        getOpenAnomalies().forEach(anomaly => {
            rows.push({
                index: 'anomaly_' + anomaly.id,
                number: '!',
                action: anomaly.ignored ? '已忽略未记录修改' : '未记录补丁操作',
                type: anomaly.status === 'repair' ? 'repair' : (anomaly.ignored ? 'ignored' : 'guard'),
                time: anomaly.created_at ? formatClock(anomaly.created_at) : '',
                current: false,
                backed_up: !!anomaly.repair_file,
                backup: null,
                anomaly,
                anomaly_row: true
            });
        });
        return rows.reverse();
    }

    function getStats() {
        const project = getProject();
        const undo = getUndoSystem();
        const manifest = readManifest();
        return {
            has_project: !!project,
            project_name: project ? (project.name || '未命名') : '',
            undo_index: undo ? undo.index : 0,
            history_length: undo && undo.history ? undo.history.length : 0,
            backup_count: manifest.backups.length,
            backup_dir: state.backup_dir || '',
            enabled: !!state.enabled,
            backup_every: state.backup_every,
            retain: state.retain,
            write_error: writeError,
            guard_enabled: !!state.guard_enabled,
            guard_status: getGuardStatus(),
            anomaly_count: getOpenAnomalies().filter(item => !item.ignored && !item.resolved).length,
            ignored_count: getOpenAnomalies().filter(item => item.ignored && !item.resolved).length
        };
    }

    function updateLastKnownProject() {
        const uuid = getProjectUuid();
        const key = getProjectKey();
        if (uuid && uuid !== lastKnownProjectUuid) {
            lastKnownProjectUuid = uuid;
            if (editsSinceBackup[key] === undefined) editsSinceBackup[key] = 0;
        }
        if (key && key !== lastKnownProjectKey) {
            const previous = lastKnownProjectKey;
            lastKnownProjectKey = key;
            if (previous && previous.indexOf('session_') === 0 && key.indexOf('session_') !== 0) {
                flushTimeline(true);
                migrateProjectFolder(previous, key);
            }
            if (!timelineCache[key]) loadTimeline(key);
        }
    }

    function shouldBackupAfterEdit() {
        if (!state.enabled || !state.backup_dir || !getProject()) return false;
        const undo = getUndoSystem();
        if (!undo || !undo.history) return false;
        const key = getProjectKey();
        return undo.history.length > 0 && (editsSinceBackup[key] || 0) >= state.backup_every;
    }

    function buildBackupFileName() {
        const undo = getUndoSystem();
        const index = undo ? undo.index : 0;
        const date = new Date();
        const stamp = [
            date.getFullYear(),
            String(date.getMonth() + 1).padStart(2, '0'),
            String(date.getDate()).padStart(2, '0'),
            '_',
            String(date.getHours()).padStart(2, '0'),
            String(date.getMinutes()).padStart(2, '0'),
            String(date.getSeconds()).padStart(2, '0')
        ].join('');
        return 'checkpoint_' + stamp + '_idx' + index + '_' + getSafeProjectName() + '.bbmodel';
    }

    function createBackup(reason) {
        if (!getProject()) {
            showQuick('当前没有打开项目。');
            return '';
        }
        if (!state.backup_dir) {
            showQuick('请先选择备份目录。');
            openSettingsDialog();
            return '';
        }
        const fs = requireFs(false);
        if (!fs) {
            writeError = '文件系统权限被拒绝。';
            refreshViews();
            return '';
        }
        const path = requirePath();
        const undo = getUndoSystem();
        try {
            const baseDir = getBaseBackupDir();
            const projectDir = getProjectBackupDir();
            ensureDir(fs, baseDir);
            ensureDir(fs, projectDir);

            const file = buildBackupFileName();
            const filePath = path.join(projectDir, file);
            const content = Codecs.project.compile({compressed: true, backup: true, history: true});
            atomicWriteFile(fs, filePath, content);

            const manifest = readManifest();
            const lastEntry = undo && undo.history && undo.index > 0 ? undo.history[undo.index - 1] : null;
            const guard = getProjectGuardState();
            manifest.project_uuid = getProjectUuid();
            manifest.project_key = getProjectKey();
            manifest.project_name = getProject().name || '未命名';
            manifest.backups.push({
                file,
                created_at: Date.now(),
                reason: reason || 'manual',
                edit_count: undo && undo.history ? undo.history.length : 0,
                undo_index: undo ? undo.index : 0,
                action: lastEntry ? (lastEntry.action || '') : '初始状态',
                action_type: lastEntry ? (lastEntry.type || '') : 'original',
                guard_status: getGuardStatus(),
                content_hash: guard && guard.baseline ? guard.baseline.hash : '',
                anomaly_count: guard && guard.anomalies ? guard.anomalies.filter(item => !item.ignored && !item.resolved).length : 0,
                blockbench_version: typeof Blockbench !== 'undefined' ? Blockbench.version : ''
            });
            manifest.backups.sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
            pruneBackups(fs, projectDir, manifest);
            writeManifest(fs, manifest);

            editsSinceBackup[getProjectKey()] = 0;
            setGuardBaseline('backup');
            writeError = '';
            refreshViews();
            showQuick('已创建撤销备份点。');
            return file;
        } catch (err) {
            writeError = '无法创建备份：' + err;
            console.warn('[visual_undo_backup_manager] ' + writeError);
            refreshViews();
            showQuick('无法创建撤销备份。');
            return '';
        }
    }

    function pruneBackups(fs, projectDir, manifest) {
        const path = requirePath();
        const retain = Math.max(1, parseInt(state.retain) || defaultSettings.retain);
        while (manifest.backups.length > retain) {
            const old = manifest.backups.pop();
            if (!old || !old.file || old.file.includes('..') || path.isAbsolute(old.file)) continue;
            try {
                const target = path.join(projectDir, old.file);
                if (fs.existsSync(target)) fs.unlinkSync(target);
            } catch (err) {
                console.warn('[visual_undo_backup_manager] Failed to remove old backup', err);
            }
        }
    }

    function restoreBackup(entry) {
        if (!entry || !entry.file) return;
        if (!state.backup_dir || !getProject()) return;
        const fs = requireFs(false);
        if (!fs) return;
        const path = requirePath();
        try {
            if (entry.file.includes('..') || path.isAbsolute(entry.file)) {
                throw new Error('不安全的备份文件名');
            }
            const filePath = path.join(getProjectBackupDir(), entry.file);
            const content = fs.readFileSync(filePath, 'utf-8');
            if (typeof loadModelFile === 'function') {
                loadModelFile({path: filePath, name: entry.file, content});
                showQuick('已打开备份。');
            } else {
                throw new Error('loadModelFile 不可用');
            }
        } catch (err) {
            writeError = '无法恢复备份：' + err;
            refreshViews();
            showQuick('无法打开备份。');
        }
    }

    function jumpToHistoryIndex(index) {
        const undo = getUndoSystem();
        if (!undo) return;
        index = Math.max(0, Math.min(parseInt(index), undo.history.length));
        if (index === undo.index) return;

        const difference = index - undo.index;
        if (difference < 0) {
            for (let i = 0; i < -difference; i++) undo.undo();
        } else {
            for (let i = 0; i < difference; i++) undo.redo();
        }
        refreshViews();
    }

    function confirmJump(row) {
        if (!row) return;
        Blockbench.showMessageBox({
            title: '跳转编辑历史',
            message: '将当前撤销位置移动到“' + row.action + '”？',
            buttons: ['dialog.confirm', 'dialog.cancel'],
            cancelIndex: 1
        }, result => {
            if (result === 0) jumpToHistoryIndex(row.index);
        });
    }

    function chooseBackupDirectory() {
        if (typeof Blockbench === 'undefined' || !Blockbench.pickDirectory) {
            showQuick('选择目录仅桌面版可用。');
            return;
        }
        const selected = Blockbench.pickDirectory({
            title: '选择撤销备份目录',
            resource_id: 'backup'
        });
        if (selected) {
            state.backup_dir = selected;
            resetFsPermission();
            saveSettings();
            showQuick('已选择备份目录。');
        }
    }

    function getRecoveryHintText() {
        let interval = '';
        try {
            if (typeof settings !== 'undefined' && settings.recovery_save_interval && typeof settings.recovery_save_interval.value !== 'undefined') {
                interval = settings.recovery_save_interval.value + ' 秒';
            }
        } catch (err) {}
        const base = '本插件提供细粒度的跨会话历史，建议把 Blockbench 的『恢复保存间隔』调高（如 120 秒）以减少 IndexedDB 写入。';
        return interval ? base + '\n当前间隔：' + interval : base;
    }

    function openSettingsDialog() {
        const dialog = new Dialog({
            id: 'visual_undo_backup_manager_settings',
            title: '撤销备份管理器设置',
            form: {
                backup_dir_info: {
                    type: 'info',
                    text: state.backup_dir
                        ? '备份目录：`' + state.backup_dir.replace(/\\/g, '\\\\') + '`'
                        : '尚未选择备份目录。'
                },
                choose_dir: {
                    type: 'buttons',
                    buttons: ['选择目录'],
                    click() {
                        chooseBackupDirectory();
                        if (Dialog.open) Dialog.open.hide();
                    }
                },
                enabled: {
                    label: '自动备份',
                    type: 'checkbox',
                    value: !!state.enabled
                },
                backup_every: {
                    label: '每 N 次编辑备份',
                    type: 'number',
                    min: 1,
                    value: state.backup_every
                },
                retain: {
                    label: '每项目保留备份点数量',
                    type: 'number',
                    min: 1,
                    value: state.retain
                },
                timeline_max_kb: {
                    label: '历史日志单文件上限 (KB)',
                    type: 'number',
                    min: 16,
                    value: state.timeline_max_kb
                },
                timeline_archive_keep: {
                    label: '历史日志保留归档份数',
                    type: 'number',
                    min: 1,
                    value: state.timeline_archive_keep
                },
                timeline_load_limit: {
                    label: '历史时间线加载上限 (条)',
                    type: 'number',
                    min: 100,
                    value: state.timeline_load_limit
                },
                recovery_hint: {
                    type: 'info',
                    text: getRecoveryHintText()
                },
                guard_enabled: {
                    label: '启用未记录修改守护',
                    type: 'checkbox',
                    value: !!state.guard_enabled
                },
                guard_scan_interval: {
                    label: '扫描间隔（秒）',
                    type: 'number',
                    min: 1,
                    value: state.guard_scan_interval
                },
                ui_mode: {
                    label: '界面模式',
                    type: 'select',
                    value: state.ui_mode || 'idea',
                    options: {
                        idea: 'IDEA 风格列表',
                        ps: 'PS 风格历史列表'
                    }
                },
                ignore_rules_info: {
                    type: 'info',
                    text: '忽略规则：' + (Array.isArray(state.ignore_rules) ? state.ignore_rules.length : 0) + ' 条'
                },
                clear_ignore_rules: {
                    type: 'buttons',
                    buttons: ['清空忽略规则'],
                    click() {
                        clearIgnoreRules();
                        if (Dialog.open) Dialog.open.hide();
                    }
                }
            },
            onConfirm(formResult) {
                state.enabled = !!formResult.enabled;
                state.backup_every = Math.max(1, parseInt(formResult.backup_every) || defaultSettings.backup_every);
                state.retain = Math.max(1, parseInt(formResult.retain) || defaultSettings.retain);
                state.timeline_max_kb = Math.max(16, parseInt(formResult.timeline_max_kb) || defaultSettings.timeline_max_kb);
                state.timeline_archive_keep = Math.max(1, parseInt(formResult.timeline_archive_keep) || defaultSettings.timeline_archive_keep);
                state.timeline_load_limit = Math.max(100, parseInt(formResult.timeline_load_limit) || defaultSettings.timeline_load_limit);
                state.guard_enabled = !!formResult.guard_enabled;
                state.guard_scan_interval = Math.max(1, parseInt(formResult.guard_scan_interval) || defaultSettings.guard_scan_interval);
                state.ui_mode = formResult.ui_mode === 'ps' ? 'ps' : 'idea';
                if (!scopedFs) writeError = '';
                saveSettings();
                if (state.guard_enabled) {
                    setGuardBaseline('settings');
                    scheduleGuardScan(250);
                } else {
                    stopGuardScan();
                }
                if (state.ui_mode === 'ps') openCompactPanel();
                if (state.ui_mode === 'idea' && compactPanel) {
                    try {
                        compactPanel.delete();
                    } catch (err) {}
                    compactPanel = null;
                }
            }
        });
        dialog.show();
    }

    function openBackupListDialog() {
        if (!getProject()) {
            showQuick('当前没有打开项目。');
            return;
        }
        if (!state.backup_dir) {
            openSettingsDialog();
            return;
        }
        const manifest = readManifest();
        let selected = null;
        const dialog = new Dialog({
            id: 'visual_undo_backup_manager_restore',
            title: '撤销备份点',
            width: 720,
            buttons: ['dialog.confirm', 'dialog.cancel'],
            component: {
                data() {
                    return {
                        backups: manifest.backups,
                        selected: null
                    };
                },
                methods: {
                    select(entry) {
                        this.selected = selected = entry;
                    },
                    open(entry) {
                        selected = entry;
                        dialog.confirm();
                    },
                    displayDate(time) {
                        return formatDate(time);
                    }
                },
                template: `
                    <div class="vubm_restore_dialog">
                        <p v-if="!backups.length">当前项目没有备份点。</p>
                        <ul class="list" v-if="backups.length">
                            <li v-for="entry in backups" :key="entry.file" :class="{selected: selected == entry}" @click="select(entry)" @dblclick="open(entry)">
                                <i class="material-icons">{{ entry.reason == 'repair' ? 'build' : 'restore' }}</i>
                                <span>{{ entry.reason == 'repair' ? '修复备份点' : (entry.action || '备份点') }}</span>
                                <div>{{ displayDate(entry.created_at) }}</div>
                                <div>位置 {{ entry.undo_index }}</div>
                            </li>
                        </ul>
                    </div>
                `
            },
            onConfirm() {
                if (selected) restoreBackup(selected);
            }
        });
        dialog.show();
    }

    function refreshViews() {
        updateLastKnownProject();
        const rows = getHistoryRows();
        const stats = getStats();
        const backups = readManifest().backups;
        if (managerDialog && managerDialog.content_vue) {
            managerDialog.content_vue.rows = rows;
            managerDialog.content_vue.stats = stats;
            managerDialog.content_vue.backups = backups;
        }
        if (compactPanel && compactPanel.inside_vue) {
            compactPanel.inside_vue.rows = rows;
            compactPanel.inside_vue.stats = stats;
            compactPanel.inside_vue.backups = backups;
        }
    }

    function openManagerDialog() {
        if (state.ui_mode === 'ps') {
            openCompactPanel();
            return;
        }
        if (managerDialog && managerDialog.object) {
            managerDialog.show();
            refreshViews();
            return;
        }
        managerDialog = new Dialog({
            id: 'visual_undo_backup_manager',
            title: '撤销备份管理器',
            width: 820,
            buttons: ['dialog.close'],
            singleButton: true,
            onButton() {
                return true;
            },
            component: {
                data() {
                    return {
                        rows: getHistoryRows(),
                        stats: getStats(),
                        backups: readManifest().backups,
                        selected: null
                    };
                },
                methods: {
                    refresh() {
                        refreshViews();
                    },
                    chooseFolder() {
                        chooseBackupDirectory();
                    },
                    backupNow() {
                        createBackup('manual');
                    },
                    settings() {
                        openSettingsDialog();
                    },
                    restoreList() {
                        openBackupListDialog();
                    },
                    select(row) {
                        this.selected = row;
                    },
                    jump(row) {
                        if (row && (row.anomaly_row || row.historical || row.session_divider)) return;
                        confirmJump(row);
                    },
                    openSnapshot(row) {
                        if (row && row.backup) restoreBackup(row.backup);
                    },
                    ignoreAnomaly(row) {
                        if (row && row.anomaly) addIgnoreRule(row.anomaly);
                    },
                    repairAnomaly(row) {
                        if (row && row.anomaly) createRepairBackup(row.anomaly);
                    },
                    rowTitle(row) {
                        if (row.session_divider) return '历史会话';
                        if (row.anomaly_row && row.anomaly) {
                            return '差异范围：' + (row.anomaly.summary || '模型内容');
                        }
                        if (row.historical) {
                            return row.backup ? '历史会话步骤 · 备份：' + row.backup.file : '历史会话步骤（仅时间线，无快照）';
                        }
                        return row.backed_up && row.backup ? '备份：' + row.backup.file : '';
                    },
                    statusText() {
                        if (!this.stats.has_project) return '未打开项目';
                        if (this.stats.write_error) return this.stats.write_error;
                        if (!this.stats.backup_dir) return '未选择备份目录';
                        return this.stats.backup_count + ' 个备份点 · ' + this.stats.guard_status;
                    },
                    pillClass() {
                        if (!this.stats.has_project) return 'muted';
                        if (this.stats.write_error || this.stats.anomaly_count > 0) return 'warn';
                        if (!this.stats.backup_dir) return 'muted';
                        return 'ok';
                    },
                    pillText() {
                        if (!this.stats.has_project) return '无项目';
                        if (this.stats.write_error) return '写入失败';
                        if (!this.stats.backup_dir) return '未选目录';
                        if (this.stats.anomaly_count > 0) return this.stats.anomaly_count + ' 处未记录修改';
                        return this.stats.guard_status;
                    },
                    rowChips(row) {
                        const chips = [];
                        if (row.session_divider) return chips;
                        if (row.type) chips.push(row.type);
                        if (!row.session_divider && typeof row.number !== 'undefined') chips.push('#' + row.number);
                        if (row.time) chips.push(row.time);
                        if (row.backup) chips.push(row.backup.reason === 'repair' ? '修复' : '快照');
                        return chips;
                    }
                },
                template: `
                    <div class="vubm_manager">
                        <div class="vubm_manager_toolbar">
                            <div class="vubm_title">
                                <strong>{{ stats.project_name || '撤销备份管理器' }}</strong>
                                <span class="vubm_substatus">位置 {{ stats.undo_index }} / {{ stats.history_length }} · {{ statusText() }}</span>
                            </div>
                            <span class="vubm_pill" :class="pillClass()">{{ pillText() }}</span>
                            <div class="vubm_toolbar_actions">
                                <button class="tool" title="刷新" @click="refresh"><i class="material-icons">refresh</i></button>
                                <button class="tool" title="选择备份目录" @click="chooseFolder"><i class="material-icons">folder_open</i></button>
                                <button class="tool" title="创建备份点" @click="backupNow" :disabled="!stats.has_project"><i class="material-icons">save</i></button>
                                <button class="tool" title="恢复备份点" @click="restoreList" :disabled="!stats.has_project || !stats.backup_dir"><i class="material-icons">restore</i></button>
                                <button class="tool" title="设置" @click="settings"><i class="material-icons">settings</i></button>
                            </div>
                        </div>
                        <div v-if="!stats.has_project" class="vubm_empty">当前没有打开项目。</div>
                        <div v-else class="vubm_manager_list">
                            <template v-for="row in rows">
                                <div v-if="row.session_divider" :key="row.index" class="vubm_manager_row session_divider">
                                    <span class="vubm_session_label"><i class="material-icons">history</i>{{ row.action }}</span>
                                </div>
                                <div v-else :key="row.index" class="vubm_manager_row" :class="{current: row.current, backed: row.backed_up, selected: selected == row, anomaly: row.anomaly_row && !row.anomaly.ignored, ignored: (row.anomaly_row && row.anomaly.ignored) || (row.historical && !row.backup), historical: row.historical}" :title="rowTitle(row)" @click="select(row)" @dblclick="jump(row)">
                                    <span class="vubm_rail"></span>
                                    <i class="material-icons">{{ row.anomaly_row ? (row.anomaly.ignored ? 'visibility_off' : 'warning') : (row.current ? 'radio_button_checked' : (row.backed_up ? 'archive' : (row.historical ? 'schedule' : 'radio_button_unchecked'))) }}</i>
                                    <div class="vubm_row_main">
                                        <span class="vubm_row_title">{{ row.action }}</span>
                                        <div class="vubm_row_meta">
                                            <span v-for="(chip, ci) in rowChips(row)" :key="ci" class="vubm_chip">{{ chip }}</span>
                                        </div>
                                    </div>
                                    <div class="vubm_row_actions">
                                        <button v-if="row.historical && row.backup" class="tool" title="打开此快照" @click.stop="openSnapshot(row)"><i class="material-icons">restore</i></button>
                                        <button v-else-if="!row.anomaly_row && !row.historical" class="tool" title="跳转到此步骤" @click.stop="jump(row)"><i class="material-icons">subdirectory_arrow_left</i></button>
                                        <button v-if="row.anomaly_row && !row.anomaly.ignored" class="tool" title="生成修复备份点" @click.stop="repairAnomaly(row)"><i class="material-icons">build</i></button>
                                        <button v-if="row.anomaly_row && !row.anomaly.ignored" class="tool" title="加入忽略规则" @click.stop="ignoreAnomaly(row)"><i class="material-icons">visibility_off</i></button>
                                    </div>
                                    <div v-if="selected == row && row.anomaly_row" class="vubm_anomaly_inline">
                                        <span class="vubm_diff">差异范围：{{ row.anomaly.summary || '模型内容' }} · <code>{{ row.anomaly.baseline_hash }}</code> → <code>{{ row.anomaly.current_hash }}</code></span>
                                    </div>
                                </div>
                            </template>
                        </div>
                    </div>
                `
            }
        });
        managerDialog.show();
    }

    function openCompactPanel() {
        if (compactPanel && compactPanel.selectTab) {
            compactPanel.selectTab();
            refreshViews();
            return;
        }
        compactPanel = new Panel('visual_undo_backup_manager_compact', {
            name: '历史',
            icon: 'history',
            default_position: {
                slot: 'right_bar',
                height: 180
            },
            component: {
                data() {
                    return {
                        rows: getHistoryRows(),
                        stats: getStats(),
                        backups: readManifest().backups
                    };
                },
                methods: {
                    refresh() {
                        refreshViews();
                    },
                    chooseFolder() {
                        chooseBackupDirectory();
                    },
                    backupNow() {
                        createBackup('manual');
                    },
                    settings() {
                        openSettingsDialog();
                    },
                    restoreList() {
                        openBackupListDialog();
                    },
                    jump(row) {
                        if (row && (row.anomaly_row || row.historical || row.session_divider)) return;
                        confirmJump(row);
                    },
                    rowTitle(row) {
                        if (row.session_divider) return '历史会话';
                        if (row.anomaly_row && row.anomaly) {
                            return '差异范围：' + (row.anomaly.summary || '模型内容');
                        }
                        if (row.historical) {
                            return row.backup ? '历史步骤 · 备份：' + row.backup.file : '历史步骤（仅时间线）';
                        }
                        return row.backed_up && row.backup ? '备份：' + row.backup.file : '';
                    },
                    compactStatus() {
                        if (!this.stats.has_project) return '无项目';
                        if (this.stats.write_error) return '备份错误';
                        if (!this.stats.backup_dir) return '未选目录';
                        return this.stats.anomaly_count ? '发现未记录修改' : (this.stats.undo_index + ' / ' + this.stats.history_length);
                    }
                },
                template: `
                    <div class="vubm_compact">
                        <div class="vubm_compact_toolbar">
                            <span class="vubm_compact_status">{{ compactStatus() }}</span>
                            <button class="tool" title="刷新" @click="refresh"><i class="material-icons">refresh</i></button>
                            <button class="tool" title="选择备份目录" @click="chooseFolder"><i class="material-icons">folder_open</i></button>
                            <button class="tool" title="创建备份点" @click="backupNow" :disabled="!stats.has_project"><i class="material-icons">save</i></button>
                            <button class="tool" title="恢复备份点" @click="restoreList" :disabled="!stats.has_project || !stats.backup_dir"><i class="material-icons">restore</i></button>
                            <button class="tool" title="设置" @click="settings"><i class="material-icons">settings</i></button>
                        </div>
                        <div v-if="!stats.has_project" class="vubm_empty">无项目</div>
                        <template v-else>
                            <div v-if="!stats.backup_dir || stats.write_error" class="vubm_compact_notice">{{ stats.write_error || '请先选择备份目录' }}</div>
                            <div class="vubm_compact_history">
                                <template v-for="row in rows">
                                    <div v-if="row.session_divider" :key="row.index" class="vubm_compact_row session_divider">
                                        <span>{{ row.action }}</span>
                                    </div>
                                    <div v-else :key="row.index" class="vubm_compact_row" :class="{current: row.current, backed: row.backed_up, anomaly: row.anomaly_row && !row.anomaly.ignored, ignored: (row.anomaly_row && row.anomaly.ignored) || (row.historical && !row.backup), historical: row.historical}" :title="rowTitle(row)" @dblclick="jump(row)">
                                        <span class="vubm_rail"></span>
                                        <i class="material-icons">{{ row.anomaly_row ? (row.anomaly.ignored ? 'visibility_off' : 'warning') : (row.current ? 'radio_button_checked' : (row.backed_up ? 'archive' : (row.historical ? 'schedule' : 'radio_button_unchecked'))) }}</i>
                                        <span>{{ row.action }}</span>
                                        <span class="vubm_row_time">{{ row.time }}</span>
                                    </div>
                                </template>
                            </div>
                        </template>
                    </div>
                `
            }
        });
    }

    function addStyles() {
        styleNode = document.createElement('style');
        styleNode.textContent = `
            .vubm_manager { min-height: 380px; font-size: 12px; display: flex; flex-direction: column; gap: 10px; }
            .vubm_manager_toolbar { display: flex; align-items: center; gap: 8px; padding: 4px 6px; background: var(--color-back); border: 1px solid var(--color-border); border-radius: 4px; }
            .vubm_manager_toolbar .vubm_title { display: flex; flex-direction: column; min-width: 0; flex: 1; }
            .vubm_manager_toolbar .vubm_title strong { font-size: 13px; color: var(--color-text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
            .vubm_manager_toolbar .vubm_title .vubm_substatus { color: var(--color-subtle_text); font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
            .vubm_pill { display: inline-flex; align-items: center; gap: 4px; padding: 1px 8px; height: 18px; border-radius: 9px; background: var(--color-button); color: var(--color-subtle_text); font-size: 11px; line-height: 16px; white-space: nowrap; }
            .vubm_pill.ok { background: rgba(92,159,100,0.18); color: #8edc92; }
            .vubm_pill.warn { background: rgba(217,91,89,0.18); color: #ff8c8a; }
            .vubm_pill.muted { background: var(--color-button); color: var(--color-subtle_text); }
            .vubm_toolbar_actions { display: inline-flex; align-items: center; gap: 2px; }
            .vubm_manager_toolbar .tool, .vubm_manager_row .tool, .vubm_compact_toolbar .tool, .vubm_anomaly_inline .tool { width: 26px; height: 26px; min-width: 26px; padding: 0; display: inline-flex; align-items: center; justify-content: center; background: transparent; border: none; border-radius: 4px; color: var(--color-subtle_text); cursor: pointer; transition: background 0.12s ease, color 0.12s ease; }
            .vubm_manager_toolbar .tool:hover, .vubm_manager_row .tool:hover, .vubm_compact_toolbar .tool:hover, .vubm_anomaly_inline .tool:hover { background: var(--color-button); color: var(--color-text); }
            .vubm_manager_toolbar .tool:disabled, .vubm_compact_toolbar .tool:disabled, .vubm_manager_row .tool:disabled { opacity: 0.35; cursor: default; }

            .vubm_empty { padding: 28px 12px; color: var(--color-subtle_text); text-align: center; border: 1px dashed var(--color-border); border-radius: 4px; }

            .vubm_manager_list { display: flex; flex-direction: column; max-height: 460px; overflow-y: auto; border: 1px solid var(--color-border); border-radius: 4px; background: var(--color-back); }
            .vubm_manager_list::-webkit-scrollbar { width: 8px; }
            .vubm_manager_list::-webkit-scrollbar-thumb { background: var(--color-button); border-radius: 4px; }

            .vubm_manager_row { position: relative; display: grid; grid-template-columns: 4px 24px 1fr auto auto; column-gap: 8px; row-gap: 0; align-items: center; min-height: 36px; padding: 4px 8px 4px 0; border-bottom: 1px solid var(--color-border); cursor: default; }
            .vubm_manager_row:last-child { border-bottom: none; }
            .vubm_manager_row:hover:not(.session_divider) { background: rgba(255,255,255,0.03); }
            .vubm_manager_row > .vubm_rail { grid-column: 1; align-self: stretch; background: transparent; border-radius: 0 2px 2px 0; }
            .vubm_manager_row > i.material-icons { grid-column: 2; font-size: 18px; color: var(--color-subtle_text); justify-self: center; }
            .vubm_manager_row .vubm_row_main { grid-column: 3; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
            .vubm_manager_row .vubm_row_title { font-size: 12px; color: var(--color-text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
            .vubm_manager_row .vubm_row_meta { font-size: 10.5px; color: var(--color-subtle_text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; display: flex; gap: 8px; }
            .vubm_manager_row .vubm_row_meta .vubm_chip { display: inline-flex; align-items: center; gap: 2px; padding: 0 6px; height: 14px; border-radius: 7px; background: var(--color-button); color: var(--color-subtle_text); font-size: 10px; }
            .vubm_manager_row .vubm_row_actions { grid-column: 4 / span 2; display: inline-flex; align-items: center; gap: 2px; opacity: 0; transition: opacity 0.12s ease; }
            .vubm_manager_row:hover .vubm_row_actions, .vubm_manager_row.selected .vubm_row_actions, .vubm_manager_row.current .vubm_row_actions { opacity: 1; }

            .vubm_manager_row.current { background: var(--color-selected); }
            .vubm_manager_row.current .vubm_rail { background: var(--color-accent); }
            .vubm_manager_row.current .vubm_row_title { font-weight: 600; }
            .vubm_manager_row.current > i.material-icons { color: var(--color-accent); }
            .vubm_manager_row.selected:not(.current) { background: var(--color-ui); }
            .vubm_manager_row.backed:not(.current) .vubm_rail { background: #5c9f64; }
            .vubm_manager_row.backed:not(.current) > i.material-icons { color: #7ec486; }
            .vubm_manager_row.anomaly .vubm_rail { background: #d95b59; }
            .vubm_manager_row.anomaly > i.material-icons { color: #d95b59; }
            .vubm_manager_row.historical { color: var(--color-subtle_text); }
            .vubm_manager_row.historical .vubm_rail { background: #6f7c93; opacity: 0.7; }
            .vubm_manager_row.historical .vubm_row_title { color: var(--color-subtle_text); }
            .vubm_manager_row.ignored { opacity: 0.6; }

            .vubm_manager_row.session_divider { grid-template-columns: 1fr; min-height: 22px; padding: 2px 10px; background: var(--color-back); border-top: 1px solid var(--color-border); border-bottom: 1px solid var(--color-border); position: sticky; top: 0; z-index: 1; }
            .vubm_manager_row.session_divider .vubm_session_label { display: flex; align-items: center; gap: 6px; color: var(--color-subtle_text); font-size: 10.5px; text-transform: uppercase; letter-spacing: 0.5px; }
            .vubm_manager_row.session_divider .vubm_session_label i { font-size: 14px; opacity: 0.7; }

            .vubm_manager_row.anomaly { padding-bottom: 0; }
            .vubm_anomaly_inline { grid-column: 1 / -1; display: flex; align-items: center; gap: 8px; padding: 6px 10px 8px 36px; margin-top: 4px; background: rgba(217,91,89,0.06); border-top: 1px dashed rgba(217,91,89,0.4); }
            .vubm_anomaly_inline .vubm_diff { flex: 1; min-width: 0; color: var(--color-subtle_text); font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
            .vubm_anomaly_inline code { background: var(--color-button); padding: 0 4px; border-radius: 3px; font-size: 10.5px; color: var(--color-text); }

            .vubm_compact { padding: 6px; font-size: 12px; display: flex; flex-direction: column; gap: 6px; }
            .vubm_compact_toolbar { display: flex; align-items: center; gap: 4px; padding: 2px 4px; background: var(--color-back); border: 1px solid var(--color-border); border-radius: 4px; }
            .vubm_compact_toolbar .vubm_compact_status { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--color-subtle_text); font-size: 11px; padding: 0 4px; }
            .vubm_compact_notice { color: var(--color-subtle_text); font-size: 11px; padding: 4px 8px; background: rgba(217,91,89,0.08); border-left: 3px solid #d95b59; border-radius: 0 3px 3px 0; }
            .vubm_compact_history { display: flex; flex-direction: column; max-height: 360px; overflow-y: auto; border: 1px solid var(--color-border); border-radius: 4px; background: var(--color-back); }
            .vubm_compact_row { position: relative; display: grid; grid-template-columns: 3px 18px 1fr auto; column-gap: 6px; align-items: center; min-height: 24px; padding: 2px 6px 2px 0; border-bottom: 1px solid rgba(255,255,255,0.04); cursor: default; }
            .vubm_compact_row:last-child { border-bottom: none; }
            .vubm_compact_row:hover { background: rgba(255,255,255,0.03); }
            .vubm_compact_row > .vubm_rail { align-self: stretch; }
            .vubm_compact_row > i.material-icons { font-size: 14px; color: var(--color-subtle_text); justify-self: center; }
            .vubm_compact_row span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11.5px; }
            .vubm_compact_row .vubm_row_time { color: var(--color-subtle_text); font-size: 10px; }
            .vubm_compact_row.current { background: var(--color-selected); }
            .vubm_compact_row.current .vubm_rail { background: var(--color-accent); }
            .vubm_compact_row.current span { font-weight: 600; }
            .vubm_compact_row.current > i.material-icons { color: var(--color-accent); }
            .vubm_compact_row.backed:not(.current) .vubm_rail { background: #5c9f64; }
            .vubm_compact_row.anomaly .vubm_rail { background: #d95b59; }
            .vubm_compact_row.anomaly > i.material-icons { color: #d95b59; }
            .vubm_compact_row.historical { opacity: 0.62; }
            .vubm_compact_row.historical .vubm_rail { background: #6f7c93; }
            .vubm_compact_row.ignored { opacity: 0.55; }
            .vubm_compact_row.session_divider { grid-template-columns: 1fr; padding: 1px 8px; background: var(--color-back); border-top: 1px solid var(--color-border); border-bottom: 1px solid var(--color-border); pointer-events: none; }
            .vubm_compact_row.session_divider span { color: var(--color-subtle_text); font-size: 10px; text-transform: uppercase; letter-spacing: 0.4px; }

            .vubm_restore_dialog .list { max-height: 420px; overflow-y: auto; border: 1px solid var(--color-border); border-radius: 4px; }
            .vubm_restore_dialog .list li { display: grid; grid-template-columns: 28px 1fr 160px 70px; gap: 8px; align-items: center; padding: 6px 10px; border-bottom: 1px solid var(--color-border); cursor: pointer; }
            .vubm_restore_dialog .list li:last-child { border-bottom: none; }
            .vubm_restore_dialog .list li:hover { background: rgba(255,255,255,0.04); }
            .vubm_restore_dialog .list li.selected { background: var(--color-selected); }
        `;
        document.head.append(styleNode);
    }

    function registerActions() {
        actionOpenManager = new Action('visual_undo_backup_manager_open', {
            name: '撤销备份管理器',
            description: '打开可视化撤销历史与备份管理器',
            icon: 'history',
            category: 'edit',
            click() {
                openManagerDialog();
            }
        });
        actionBackupNow = new Action('visual_undo_backup_manager_backup_now', {
            name: '创建撤销备份点',
            description: '创建包含撤销历史的 .bbmodel 备份点',
            icon: 'save',
            category: 'file',
            condition: () => !!getProject(),
            click() {
                createBackup('manual');
            }
        });
        if (typeof MenuBar !== 'undefined' && MenuBar.addAction) {
            MenuBar.addAction(actionOpenManager, 'edit');
            MenuBar.addAction(actionBackupNow, 'file');
        }
    }

    function registerEvents() {
        function listen(name, cb) {
            const ref = Blockbench.on(name, cb);
            listeners.push(ref);
        }
        listen('init_edit', handleUndoStart);
        listen('finished_edit', handleFinishedEdit);
        listen('undo redo', handleKnownStateChange);
        listen('select_project setup_project new_project load_project', () => {
            updateLastKnownProject();
            enterLoadingGuard('project_change', 3500);
        });
        listen('unselect_project', () => {
            flushTimeline(true);
        });
        listen('save_project', () => {
            updateLastKnownProject();
        });
        listen('close_project', () => {
            flushTimeline(true);
            guardGeneration++;
            loadingGuardUntil = 0;
            suppressGuardUntil = Date.now() + 1000;
            stopGuardScan();
            refreshViews();
            scheduleGuardScan(1500);
        });
        listen('finished_selection_change', refreshViews);
    }

    function unregisterEvents() {
        listeners.forEach(ref => {
            try {
                if (ref && ref.delete) ref.delete();
            } catch (err) {}
        });
        listeners = [];
    }

    function unload() {
        try { flushTimeline(true); } catch (err) {}
        stopGuardScan();
        unregisterEvents();
        [actionOpenManager, actionBackupNow].forEach(action => {
            try {
                if (action && action.menus) {
                    action.menus.slice().forEach(entry => {
                        if (entry && entry.menu && entry.menu.deleteItem) entry.menu.deleteItem(action);
                    });
                }
                if (action && action.delete) action.delete();
            } catch (err) {}
        });
        actionOpenManager = actionBackupNow = null;
        try {
            if (compactPanel && compactPanel.delete) compactPanel.delete();
        } catch (err) {}
        compactPanel = null;
        try {
            if (managerDialog && managerDialog.delete) managerDialog.delete();
        } catch (err) {}
        managerDialog = null;
        if (styleNode) {
            styleNode.remove();
            styleNode = null;
        }
    }

    Plugin.register(PLUGIN_ID, {
        title: '可视化撤销备份管理器',
        author: 'AI Assistant',
        description: '可视化管理撤销/重做历史，并按编辑次数创建 .bbmodel 备份点。',
        icon: 'history',
        version: VERSION,
        variant: 'desktop',
        min_version: '4.0.0',
        onload() {
            addStyles();
            registerActions();
            registerEvents();
            setGuardBaseline('load');
            scheduleGuardScan(1000);
            refreshViews();
        },
        onunload: unload
    });
})();
