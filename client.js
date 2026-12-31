/* DSH-高峰守卫 · Client 侧（手写 __ModuleLoader__ bundle，无需构建工具）
 *  - conversation.session.header.actions  会话头部状态：本会话是否被高峰冻结（已放行的会话不显示）
 *  - conversation.input.overlay   输入卡片右上角上方：高峰横幅 + 状态胶囊（放行菜单）
 *  - sidebar.panellist + main   高峰守卫面板：状态 Hero、设置（时段、提前量、自动放行、模型范围、模拟、节假日、文案）、会话放行/撤销、暂存消息
 */
(function () {
  window.__ModuleLoader__.load({
    id: '@local/dsh-gaofeng-guard',
    factory(require) {
      const React = require('react');
      const h = React.createElement;
      const { useState, useEffect, useCallback, useRef } = React;

      const API = '/api/gaofeng-guard';
      const PANEL_ID = 'gaofeng-guard';
      const PHASE_TEXT = { open: '闲时', warn: '临近高峰', gaofeng: '高峰' };
      const PHASE_COLOR = { open: 'var(--gf-ok)', warn: 'var(--gf-warn)', gaofeng: 'var(--gf-danger)' };
      const WEEKDAYS = [
        { n: 1, label: '一' }, { n: 2, label: '二' }, { n: 3, label: '三' },
        { n: 4, label: '四' }, { n: 5, label: '五' }, { n: 6, label: '六' }, { n: 0, label: '日' },
      ];

      // ---- 小工具 -----------------------------------------------------------
      function pad2(n) { return String(n).padStart(2, '0'); }
      function fmtHM(ts) {
        if (!ts) return '';
        const d = new Date(ts);
        return pad2(d.getHours()) + ':' + pad2(d.getMinutes());
      }
      function fmtClock(ts) {
        if (!ts) return '';
        const d = new Date(ts);
        return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
      }
      function fmtDate(ts) {
        if (!ts) return '';
        const d = new Date(ts);
        return pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
      }
      function durationText(ms) {
        if (!(ms > 0)) return '不到 1 分钟';
        const totalMin = Math.floor(ms / 60000);
        if (totalMin < 1) return '不到 1 分钟';
        if (totalMin < 60) return totalMin + ' 分钟';
        const hours = Math.floor(totalMin / 60);
        const mins = totalMin % 60;
        if (hours < 24) return hours + ' 小时' + (mins > 0 ? ' ' + mins + ' 分' : '');
        const days = Math.floor(hours / 24);
        const rest = hours % 24;
        return days + ' 天' + (rest > 0 ? ' ' + rest + ' 小时' : '');
      }
      function nextText(snap) {
        if (!snap || !snap.enabled) return '已停用';
        if (snap.simulated) return '模拟中：' + (PHASE_TEXT[snap.phase] || snap.phase);
        if (!snap.nextChangeAt || !snap.nextPhase) return '无后续切换';
        const to = PHASE_TEXT[snap.nextPhase] || snap.nextPhase;
        const left = Math.max(0, snap.nextChangeAt - snap.now);
        if (snap.phase === 'gaofeng' && snap.nextPhase === 'open') return '高峰中 · ' + durationText(left) + '后自动放行（' + fmtHM(snap.nextChangeAt) + '）';
        return durationText(left) + '后进入「' + to + '」（' + fmtHM(snap.nextChangeAt) + '）';
      }
      function phaseBadge(snap) {
        const color = PHASE_COLOR[snap.phase] || 'var(--gf-text-3)';
        return h('span', { className: 'gf-badge', style: { color: color } },
          h('span', { className: 'gf-dot', style: { background: 'currentColor' } }),
          (snap.label || PHASE_TEXT[snap.phase] || snap.phase));
      }
      function errText(e) { return String((e && e.message) || e || '未知错误'); }

      // ---- 共享数据层（轮询 /state） -----------------------------------------
      const store = { snap: null, error: '', listeners: new Set(), timer: null, inFlight: false };

      function emit() { store.listeners.forEach(function (fn) { try { fn(); } catch (_) { /* ignore */ } }); }

      async function api(path, body) {
        const init = body === undefined
          ? { cache: 'no-store' }
          : {
              method: 'POST',
              cache: 'no-store',
              headers: { 'content-type': 'application/json', 'x-gaofeng-guard': '1' },
              body: JSON.stringify(body),
            };
        const res = await fetch(API + path, init);
        let json = null;
        try { json = await res.json(); } catch (_) { json = null; }
        if (!res.ok || !json || json.ok !== true) {
          const message = (json && json.error && json.error.message) || ('HTTP ' + res.status);
          throw new Error(message);
        }
        return json.data;
      }

      async function refresh() {
        if (store.inFlight) return;
        store.inFlight = true;
        try {
          store.snap = await api('/state');
          store.error = '';
        } catch (e) {
          store.error = errText(e);
        } finally {
          store.inFlight = false;
        }
        emit();
      }

      function ensurePolling() {
        if (store.timer) return;
        refresh();
        store.timer = setInterval(function () {
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
          refresh();
        }, 4000);
      }

      function useSnap() {
        const [, setTick] = useState(0);
        useEffect(function () {
          const listener = function () { setTick(function (t) { return t + 1; }); };
          store.listeners.add(listener);
          ensurePolling();
          return function () { store.listeners.delete(listener); };
        }, []);
        return store;
      }

      function useActions() {
        const [busy, setBusy] = useState('');
        const [error, setError] = useState('');
        const run = useCallback(async function (label, path, body) {
          setBusy(label);
          setError('');
          try {
            const data = await api(path, body || {});
            if (data) store.snap = data;
            store.error = '';
            emit();
          } catch (e) {
            setError(errText(e));
          } finally {
            setBusy('');
          }
        }, []);
        return { busy, error, run };
      }

      // ---- DSH 模型目录（GET /models，按需加载一次） ---------------------------
      const modelsStore = { data: null, error: '', loading: false, listeners: new Set() };
      function emitModels() { modelsStore.listeners.forEach(function (fn) { try { fn(); } catch (_) { /* ignore */ } }); }
      function loadModels(force) {
        if (modelsStore.loading) return;
        if (!force && modelsStore.data !== null) return;
        modelsStore.loading = true;
        modelsStore.error = '';
        emitModels();
        api('/models').then(function (d) {
          modelsStore.data = d || { groups: [], failures: [] };
          modelsStore.loading = false;
          emitModels();
        }, function (e) {
          modelsStore.error = errText(e);
          modelsStore.loading = false;
          emitModels();
        });
      }
      function useModels() {
        const [, setTick] = useState(0);
        useEffect(function () {
          const fn = function () { setTick(function (t) { return t + 1; }); };
          modelsStore.listeners.add(fn);
          loadModels(false);
          return function () { modelsStore.listeners.delete(fn); };
        }, []);
        return modelsStore;
      }
      function modelKey(providerId, modelId) { return providerId + '/' + modelId; }
      function patternMatch(key, name, pattern) {
        const p = String(pattern || '').trim().toLowerCase();
        if (p === '' || p === '*') return true;
        const text = (key + ' ' + name).toLowerCase();
        return p.split(',').map(function (t) { return t.trim(); }).filter(Boolean).some(function (t) { return t === '*' || text.indexOf(t) >= 0; });
      }
      function deriveModels(pattern) {
        const data = modelsStore.data;
        if (!data || !Array.isArray(data.groups)) return null;
        const out = [];
        data.groups.forEach(function (g) {
          (g.models || []).forEach(function (m) {
            const key = modelKey(g.id, m.id);
            if (patternMatch(key, m.name, pattern)) out.push(key);
          });
        });
        return out;
      }
      function sessionRowOf(snap, sid) {
        if (!snap || !sid || !Array.isArray(snap.sessions)) return null;
        for (let i = 0; i < snap.sessions.length; i++) if (snap.sessions[i].sessionId === sid) return snap.sessions[i];
        return null;
      }

      // ---- 纯逻辑（不碰 DOM，可单测：模块导出 __logic） ------------------------
      const logic = {
        sessionRowOf: sessionRowOf,
        // 工作区显示名：取路径最后一段；空路径归「未知工作区」
        workspaceLabelOf: function (path) {
          const clean = String(path || '').replace(/[\\/]+$/, '');
          if (clean === '') return '未知工作区';
          const parts = clean.split(/[\\/]/);
          return parts[parts.length - 1] || clean;
        },
        // 按最近使用排序（与工作区侧栏一致：activityAt 降序，相同保持原顺序）
        sortByRecent: function (rows) {
          return rows.slice().sort(function (a, b) { return (Number(b && b.activityAt) || 0) - (Number(a && a.activityAt) || 0); });
        },
        // 与工作区侧栏一致的可见会话：排除子代理/侧聊/空白/已归档；置顶在前，其余按最近使用降序
        sidebarRowsOf: function (snap) {
          const sb = snap && snap.sidebar;
          if (!sb || !Array.isArray(sb.sessions)) {
            return (snap && Array.isArray(snap.sessions)) ? snap.sessions.slice() : [];
          }
          const archived = {};
          (sb.archived || []).forEach(function (id) { archived[id] = true; });
          const pinnedRank = {};
          (sb.pinned || []).forEach(function (id, i) { pinnedRank[id] = i; });
          const gate = {};
          (Array.isArray(snap.sessions) ? snap.sessions : []).forEach(function (r) { if (r && r.sessionId) gate[r.sessionId] = r; });
          const rows = [];
          sb.sessions.forEach(function (s) {
            if (!s || !s.sessionId) return;
            if (s.origin === 'subagent' || s.origin === 'side') return;
            if (s.blank) return;
            if (archived[s.sessionId]) return;
            const g = gate[s.sessionId] || {};
            const pinned = Object.prototype.hasOwnProperty.call(pinnedRank, s.sessionId);
            rows.push({
              sessionId: s.sessionId,
              title: g.title || s.title || '',
              live: g.live != null ? g.live : !!s.live,
              status: g.status || 'offline',
              isSubagent: false,
              workspace: s.cwd || g.workspace || '',
              workspaceId: s.workspaceId || '',
              activityAt: Math.max(Number(s.updatedAt) || 0, Number(g.activityAt) || 0, Number(s.createdAt) || 0),
              modelText: g.modelText || '',
              heldCount: g.heldCount || 0,
              waitingRelease: g.waitingRelease === true,
              exempt: g.exempt === true,
              exemptAlways: g.exemptAlways === true,
              exemptUntil: g.exemptUntil || null,
              exemptSetAt: g.exemptSetAt || null,
              exemptMode: g.exemptMode || null,
              exemptReviewDue: g.exemptReviewDue === true,
              leadMinutes: g.leadMinutes != null ? g.leadMinutes : null,
              gated: g.gated === true,
              pinned: pinned,
              pinnedRank: pinned ? pinnedRank[s.sessionId] : 1e9,
            });
          });
          rows.sort(function (a, b) {
            if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
            if (a.pinned && b.pinned) return a.pinnedRank - b.pinnedRank;
            return b.activityAt - a.activityAt;
          });
          return rows;
        },
        // 分组：按工作区（与侧栏同源的工作区归属与顺序；无归属的归「未分组」）；组内保持侧栏顺序
        sessionGroupsOf: function (snap, mode) {
          const base = logic.sidebarRowsOf(snap);
          const rows = (snap && snap.sidebar) ? base : logic.sortByRecent(base);
          if (mode === 'status') {
            const pending = rows.filter(function (r) { return !(r && r.exempt); });
            const exempt = rows.filter(function (r) { return !!(r && r.exempt); });
            const out = [];
            if (pending.length > 0) out.push({ key: 'status:pending', path: '', label: '未放行', rows: pending });
            if (exempt.length > 0) out.push({ key: 'status:exempt', path: '', label: '已放行', rows: exempt });
            return out;
          }
          const sb = snap && snap.sidebar;
          if (sb && Array.isArray(sb.workspaces) && sb.workspaces.length > 0) {
            const byWs = {};
            rows.forEach(function (r) {
              const id = r.workspaceId || '';
              if (!byWs[id]) byWs[id] = [];
              byWs[id].push(r);
            });
            const groups = [];
            sb.workspaces.forEach(function (w) {
              const list = byWs[w.id];
              if (!list || list.length === 0) return;
              const path = String(w.path || '');
              groups.push({ key: 'ws:' + w.id, path: path, label: String(w.title || '') || logic.workspaceLabelOf(path), rows: list });
              delete byWs[w.id];
            });
            Object.keys(byWs).forEach(function (id) {
              if (byWs[id].length === 0) return;
              groups.push({ key: 'ws:__ungrouped__', path: '', label: '未分组', rows: byWs[id] });
            });
            return groups;
          }
          const index = {};
          const groups = [];
          rows.forEach(function (r) {
            const path = String((r && r.workspace) || '');
            if (!(path in index)) {
              index[path] = groups.length;
              groups.push({ key: 'ws:' + (path || '__unknown__'), path: path, label: logic.workspaceLabelOf(path), rows: [] });
            }
            groups[index[path]].rows.push(r);
          });
          groups.sort(function (a, b) {
            if (a.path === '' && b.path !== '') return 1;
            if (b.path === '' && a.path !== '') return -1;
            return a.label.localeCompare(b.label, 'zh');
          });
          return groups;
        },
        // 工作区模式每组默认只露前 5 条（与侧栏一致），其余折叠成「展开其余 N 个会话」
        groupRowsLimit: 5,
        visibleGroupRows: function (rows, mode, moreOpen, limit) {
          const list = Array.isArray(rows) ? rows : [];
          const max = limit == null ? logic.groupRowsLimit : limit;
          if (mode !== 'workspace' || moreOpen || list.length <= max) return { rows: list, rest: 0 };
          return { rows: list.slice(0, max), rest: list.length - max };
        },
        // 状态色调统一映射：颜色只做辅助，文字/图标才是主信号
        toneOf: function (kind) {
          const map = { open: 'ok', warn: 'warn', gaofeng: 'danger', ok: 'ok', exempt: 'accent', info: 'info' };
          return 'gf-tone-' + (map[kind] || 'info');
        },
        // 今日摘要 chips：只显示非零项（面板用）
        todayChipsOf: function (snap) {
          const c = (snap && snap.today && snap.today.counts) || {};
          const all = logic.todaySummaryOf(snap);
          return all.filter(function (t) { return (c[t.key] || 0) > 0; });
        },
        providerWildcard: function (providerId) { return providerId + '/*'; },
        modelMatchesList: function (models, key) {
          if (!Array.isArray(models) || models.length === 0 || !key) return false;
          return models.some(function (m) { return m === '*' || m === key || (m.slice(-2) === '/*' && key.indexOf(m.slice(0, -1)) === 0); });
        },
        nextModelsAfterGroupToggle: function (models, providerId, providerKeys) {
          const wc = providerId + '/*';
          const cur = Array.isArray(models) ? models.slice() : [];
          if (cur.indexOf(wc) >= 0) return cur.filter(function (m) { return m !== wc; }).concat(providerKeys || []);
          const drop = {};
          (providerKeys || []).forEach(function (k) { drop[k] = true; });
          return cur.filter(function (m) { return !drop[m]; }).concat([wc]);
        },
        headerStatusOf: function (snap, sid) {
          if (!snap || !sid || !snap.enabled) return null;
          const row = sessionRowOf(snap, sid);
          const held = row ? row.heldCount : 0;
          const exempt = !!(row && row.exempt);
          const phase = snap.phase;
          if (phase === 'gaofeng') {
            if (exempt) return null;
            return { color: 'var(--gf-danger-ink)', text: '高峰冻结中' + (held > 0 ? ' · 暂存 ' + held + ' 条' : '') };
          }
          if (phase === 'warn') {
            if (exempt) return null;
            return { color: 'var(--gf-warn-ink)', text: '临近高峰 · ' + nextText(snap) };
          }
          if (held > 0) return { color: 'var(--gf-danger-ink)', text: '待放行 ' + held + ' 条' };
          return null;
        },
        capsuleStateOf: function (snap, sid) {
          if (!snap || !sid) return null;
          const row = sessionRowOf(snap, sid);
          const held = row ? row.heldCount : 0;
          const exempt = !!(row && row.exempt);
          const exemptAlways = !!(row && row.exemptAlways);
          const exemptUntil = row ? row.exemptUntil : null;
          const reviewDue = !!(row && row.exemptReviewDue);
          const phase = snap.phase;
          let color = 'var(--gf-text-3)';
          let text = '峰谷守卫';
          if (!snap.enabled) text = '峰谷守卫 · 停用';
          else if (phase === 'warn') { color = 'var(--gf-warn-ink)'; text = '距高峰 ' + (snap.minutesToNext == null ? '' : snap.minutesToNext + ' 分钟'); }
          else if (phase === 'gaofeng') {
            if (exemptAlways) { color = 'var(--gf-ok-ink)'; text = reviewDue ? '已永久放行 · 待复核' : '已永久放行'; }
            else if (exempt) { color = 'var(--gf-ok-ink)'; text = '已放行 · 到 ' + fmtHM(exemptUntil || snap.peakEndAt); }
            else { color = 'var(--gf-danger-ink)'; text = held > 0 ? '高峰暂存 ' + held : '高峰 · 已拦'; }
          } else text = '峰谷守卫 · 闲时';
          const tone = !snap.enabled ? 'info' : phase === 'warn' ? 'warn' : phase === 'gaofeng' ? (exempt ? 'ok' : 'danger') : 'info';
          return {
            tone: tone, color: color, text: text, held: held, exempt: exempt, exemptAlways: exemptAlways, exemptUntil: exemptUntil,
            reviewDue: reviewDue, phase: phase, peakEnd: fmtHM(snap.peakEndAt),
            leadMinutes: row ? row.leadMinutes : null,
          };
        },
        bannerStateOf: function (snap, sid) {
          if (!snap || !sid || !snap.enabled) return null;
          const row = sessionRowOf(snap, sid);
          const held = row ? row.heldCount : 0;
          const exempt = !!(row && row.exempt);
          const paused = snap.phase === 'gaofeng' && !exempt;
          if (!paused && held === 0) return null;
          const until = fmtHM(snap.peakEndAt);
          let text;
          if (paused) text = '高峰时段 · 本会话已暂停' + (held > 0 ? '，暂存 ' + held + ' 条' : '') + (until ? ' · ' + until + ' 自动放行' : '');
          else text = '峰谷守卫 · 本会话暂存 ' + held + ' 条待放行';
          return { text: text, paused: paused, actionLabel: paused ? '立即放行' : '放行暂存' };
        },
        sessionTagsOf: function (row) {
          if (!row) return [];
          const tags = [];
          const statusText = row.status === 'running' ? '运行中' : row.status === 'idle' ? '空闲' : row.live ? row.status : '未打开';
          tags.push({ key: 'st', className: 'gf-tag', text: statusText });
          if (row.heldCount > 0) tags.push({ key: 'h', className: 'gf-tag is-held', text: '暂存 ' + row.heldCount + ' 条' });
          if (row.exempt) {
            let t = row.exemptAlways ? '已放行（永久）' : '已放行（至 ' + fmtHM(row.exemptUntil) + '）';
            if (row.exemptAlways && row.exemptReviewDue) t = '已放行（永久）· 待复核';
            tags.push({ key: 'e', className: row.exemptReviewDue ? 'gf-tag is-warn' : 'gf-tag is-ok', text: t });
          }
          if (row.waitingRelease) tags.push({ key: 'w', className: 'gf-tag is-warn', text: '等待放行' });
          if (row.frozenAt) tags.push({ key: 'f', className: 'gf-tag', text: '已冻结 ' + fmtHM(row.frozenAt) });
          if (row.modelText) tags.push({ key: 'm', className: 'gf-tag', text: row.modelText });
          return tags;
        },
        heldGroupsOf: function (snap) {
          const held = (snap && Array.isArray(snap.plans) ? snap.plans : []).filter(function (p) { return p.status === 'held'; });
          const groups = [];
          const index = {};
          held.forEach(function (p) {
            if (!(p.sessionId in index)) { index[p.sessionId] = groups.length; groups.push({ sessionId: p.sessionId, sessionTitle: p.sessionTitle || '', plans: [] }); }
            groups[index[p.sessionId]].plans.push(p);
          });
          return groups;
        },
        // 复核按钮只在「待复核」时出现；复核过或没到期就隐藏
        reviewVisibleOf: function (row) {
          return !!(row && row.exemptAlways && row.exemptReviewDue);
        },
        // 输入区悬浮簇的位置：卡片上方若还有其它行（dock / 统计 / 计费等），按最上面那一行的顶边再往上让，避免叠字
        topbarOffsetOf: function (cardRect, aboveTops) {
          if (!cardRect) return 4;
          let top = null;
          (Array.isArray(aboveTops) ? aboveTops : []).forEach(function (t) {
            if (typeof t === 'number' && isFinite(t) && t < cardRect.top && (top === null || t < top)) top = t;
          });
          if (top === null) return 4;
          return Math.max(4, Math.round(cardRect.top - top + 4));
        },
        holidayLabelOf: function (snap) {
          const years = (snap && Array.isArray(snap.holidayEffective) ? snap.holidayEffective : [])
            .map(function (x) { return String(x && x.year || ''); })
            .filter(Boolean);
          return years.length > 0
            ? '周末与法定节假日按闲时（含 ' + years.join('、') + ' 年表）'
            : '周末与法定节假日按闲时';
        },
        todaySummaryOf: function (snap) {
          const c = (snap && snap.today && snap.today.counts) || {};
          return [
            { key: 'wrap', label: '收尾指令', value: c.wrap || 0 },
            { key: 'freeze', label: '冻结会话', value: c.freeze || 0 },
            { key: 'hold', label: '暂存消息', value: c.hold || 0 },
            { key: 'release', label: '放行消息', value: c.release || 0 },
            { key: 'releaseSession', label: '放行会话', value: c.releaseSession || 0 },
            { key: 'resume', label: '闲时恢复', value: c.resume || 0 },
            { key: 'revoke', label: '收回放行', value: c.revoke || 0 },
            { key: 'review', label: '复核', value: c.review || 0 },
          ];
        },
        logTextOf: function (e) {
          if (!e || typeof e !== 'object') return '';
          const who = e.title || e.sessionId || '';
          switch (e.type) {
            case 'start': return '插件启动 · 阶段 ' + (PHASE_TEXT[e.phase] || e.phase || '');
            case 'transition': return '阶段切换：' + (PHASE_TEXT[e.from] || e.from) + ' → ' + (PHASE_TEXT[e.to] || e.to);
            case 'wrap': return '收尾指令 → ' + who + '（距高峰 ' + e.minutes + ' 分钟，' + e.time + ' 开始）';
            case 'wrap-now': return '立即收尾：' + e.count + ' 个会话';
            case 'freeze': return '冻结会话 ' + who + (e.subagent ? '（子代理）' : '');
            case 'hold': return '暂存消息 ← ' + who + '：' + String(e.preview || '').slice(0, 30);
            case 'release': return '放行消息 ' + String(e.itemId || '').slice(0, 8) + ' · ' + (e.sessionId || '') + (e.reason ? '（' + e.reason + '）' : '');
            case 'release-skip': return '暂存等待：会话未打开';
            case 'release-merged': return '合并放行 ' + e.count + ' 条 → ' + who;
            case 'release-continue': return '放行此条并继续：' + String(e.itemId || '').slice(0, 8);
            case 'release-merged-session': return '合并放行并继续 → ' + who + '（' + e.flushed + ' 条）';
            case 'release-session': return '手动放行会话 ' + who + '（' + e.mode + '）';
            case 'release-all': return '全部放行：' + e.released + ' 条';
            case 'resume': return '闲时恢复 → ' + who;
            case 'revoke': return '收回放行 ' + who + (e.canceled ? '（已冻结）' : '');
            case 'remove-item': return '移除暂存消息 ' + String(e.itemId || '').slice(0, 8);
            case 'review': return '复核永久放行 → ' + who;
            case 'lead': return '会话提前量 ' + (e.sessionId || '') + ' → ' + (e.leadMinutes == null ? '跟随全局' : e.leadMinutes + ' 分钟');
            case 'holiday-sync': return '自动获取节假日表' + (e.ok ? '成功' : '失败') + (e.years && e.years.length ? '：' + e.years.join('、') : '') + (e.error ? '（' + e.error + '）' : '');
            case 'holiday-sync-failed': return '节假日表同步失败：' + (e.error || '');
            case 'holiday-file-reload': return '节假日文件已重载：' + (e.years && e.years.length ? e.years.join('、') : '空');
            case 'goal-disarm': return '暂停 goal 自动续跑 → ' + who;
            case 'goal-resume': return '恢复 goal 自动续跑 → ' + who;
            case 'config': return '更新配置';
            case 'error': return '出错（' + (e.where || '') + '）：' + (e.message || '');
            default: return String(e.type || '');
          }
        },
      };

      // ---- 样式（v0.4.0：token 化，跟 DSH 主题亮/暗色；颜色必配文字/图标） ------
      const TOKENS = `
  --gf-bg:var(--dsw-alias-bg-layer-1,#fff);
  --gf-bg-2:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.05));
  --gf-bg-3:var(--dsw-alias-bg-layer-3,rgba(128,128,128,.1));
  --gf-border:var(--dsw-alias-border-l2,rgba(128,128,128,.22));
  --gf-border-strong:var(--dsw-alias-border-l3,rgba(128,128,128,.42));
  --gf-text:var(--dsw-alias-label-primary,#1f2329);
  --gf-text-2:var(--dsw-alias-label-secondary,#5c6675);
  --gf-text-3:color-mix(in srgb,var(--dsw-alias-label-tertiary,#8a94a3) 72%,var(--dsw-alias-label-primary,#1f2329));
  --gf-accent:var(--dsw-alias-button-primary-fill,#2563eb);
  --gf-accent-fg:var(--dsw-alias-label-primary-foreground,#fff);
  --gf-accent-hover:var(--dsw-alias-button-primary-hover,#1d4ed8);
  --gf-ok:var(--dsw-alias-state-success-primary,#22c55e);
  --gf-warn:var(--dsw-alias-state-warn-primary,#f59e0b);
  --gf-danger:var(--dsw-alias-state-error-primary,#dc2626);
  /* 文字用 ink：把状态色向主题主文字色混，亮/暗主题都能到 4.5:1；圆点/边框仍用原色 */
  --gf-ok-ink:color-mix(in srgb,var(--gf-ok) 55%,var(--gf-text));
  --gf-warn-ink:color-mix(in srgb,var(--gf-warn) 55%,var(--gf-text));
  --gf-danger-ink:color-mix(in srgb,var(--gf-danger) 60%,var(--gf-text));
  --gf-ok-soft:color-mix(in srgb,var(--gf-ok) 12%,transparent);
  --gf-warn-soft:color-mix(in srgb,var(--gf-warn) 14%,transparent);
  --gf-danger-soft:color-mix(in srgb,var(--gf-danger) 12%,transparent);
  --gf-r-sm:8px;--gf-r-md:10px;--gf-r-lg:12px;--gf-r-pill:999px;
  --gf-shadow:0 8px 28px rgba(0,0,0,.18);
  --gf-mono:ui-monospace,SFMono-Regular,Menlo,monospace;
`;
      const CSS = `
.gf-root,.gf-topbar,.gf-header-status{${TOKENS}}
.gf-root{color:var(--gf-text);font-size:13px;line-height:1.5;font-variant-numeric:tabular-nums}
.gf-root *{box-sizing:border-box}
.gf-root button:focus-visible,.gf-root input:focus-visible,.gf-root select:focus-visible,.gf-root textarea:focus-visible,.gf-root summary:focus-visible,.gf-cap:focus-visible,.gf-cap-item:focus-visible,.gf-banner button:focus-visible{outline:2px solid var(--gf-accent);outline-offset:2px}
.gf-page{height:100%;overflow:auto;background:var(--gf-bg)}
.gf-inner{max-width:880px;margin:0 auto;padding:24px 20px 64px;display:flex;flex-direction:column;gap:14px}
.gf-card{border:1px solid var(--gf-border);border-radius:var(--gf-r-lg);background:var(--gf-bg-2);padding:14px 16px}
.gf-hero{border:1px solid var(--gf-border);border-radius:var(--gf-r-lg);background:var(--gf-bg-2);padding:14px 16px;display:flex;flex-direction:column;gap:12px}
.gf-title{font-size:18px;font-weight:650;margin:0;letter-spacing:-.1px}
.gf-hero-line{font-size:15px;font-weight:600;line-height:1.4}
.gf-section-title{font-size:13px;font-weight:650;margin:0}
.gf-sub{color:var(--gf-text-2);font-size:12px;line-height:1.5}
.gf-muted{color:var(--gf-text-3);font-size:12px}
.gf-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.gf-between{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}
.gf-col{display:flex;flex-direction:column;gap:8px}
.gf-dot{width:8px;height:8px;border-radius:50%;display:inline-block;flex:none}
.gf-badge{display:inline-flex;align-items:center;gap:6px;padding:2px 10px;border-radius:var(--gf-r-pill);border:1px solid currentColor;font-weight:600;font-size:12px;white-space:nowrap}
.gf-tag{display:inline-flex;align-items:center;gap:4px;padding:1px 8px;border-radius:var(--gf-r-pill);font-size:11px;line-height:18px;background:var(--gf-bg-3);color:var(--gf-text-2);white-space:nowrap;max-width:100%;overflow:hidden;text-overflow:ellipsis}
.gf-tag.is-held{background:var(--gf-danger-soft);color:var(--gf-danger-ink)}
.gf-tag.is-ok{background:var(--gf-ok-soft);color:var(--gf-ok-ink)}
.gf-tag.is-warn{background:var(--gf-warn-soft);color:var(--gf-warn-ink)}
.gf-tone-ok{color:var(--gf-ok-ink)}
.gf-tone-warn{color:var(--gf-warn-ink)}
.gf-tone-danger{color:var(--gf-danger-ink)}
.gf-tone-accent{color:var(--gf-accent)}
.gf-tone-info{color:var(--gf-text-2)}
.gf-btn{appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:5px;min-height:30px;border:1px solid var(--gf-border-strong);background:transparent;color:var(--gf-text);border-radius:var(--gf-r-sm);padding:5px 12px;font-size:12px;line-height:1.2;cursor:pointer;white-space:nowrap;font-family:inherit;transition:background .15s ease,border-color .15s ease,color .15s ease}
.gf-btn:hover:not(:disabled){border-color:var(--gf-text-3);background:var(--gf-bg-3)}
.gf-btn:active:not(:disabled){background:var(--gf-bg-3)}
.gf-btn:disabled{opacity:.45;cursor:default}
.gf-btn-primary{background:var(--gf-accent);border-color:var(--gf-accent);color:var(--gf-accent-fg)}
.gf-btn-primary:hover:not(:disabled){background:var(--gf-accent-hover);border-color:var(--gf-accent-hover)}
.gf-btn-primary:active:not(:disabled){filter:brightness(.94)}
.gf-btn-ghost{border-color:transparent;color:var(--gf-text-2)}
.gf-btn-ghost:hover:not(:disabled){color:var(--gf-text);border-color:transparent;background:var(--gf-bg-3)}
.gf-btn-danger{color:var(--gf-danger-ink);border-color:color-mix(in srgb,var(--gf-danger) 45%,transparent)}
.gf-btn-danger:hover:not(:disabled){border-color:var(--gf-danger);background:var(--gf-danger-soft)}
.gf-btn-sm{min-height:26px;padding:3px 9px;font-size:12px}
.gf-header-status{display:inline-flex;align-items:center;gap:5px;font-size:12px;line-height:20px;color:var(--gf-text-2);white-space:nowrap}
.gf-header-status.gf-tone-ok{color:var(--gf-ok-ink)}
.gf-header-status.gf-tone-warn{color:var(--gf-warn-ink)}
.gf-header-status.gf-tone-danger{color:var(--gf-danger-ink)}
.gf-header-status.gf-tone-accent{color:var(--gf-accent)}
.gf-header-status.gf-tone-info{color:var(--gf-text-2)}
.gf-plan{border:1px solid var(--gf-border);border-radius:var(--gf-r-md);padding:8px 10px;display:flex;flex-direction:column;gap:4px;background:var(--gf-bg)}
.gf-plan-text{white-space:pre-wrap;word-break:break-word;font-size:12px;color:var(--gf-text);max-height:72px;overflow:hidden}
.gf-session{border:1px solid var(--gf-border);border-radius:var(--gf-r-md);padding:10px 12px;display:flex;flex-direction:column;gap:8px;background:var(--gf-bg)}
.gf-session.is-exempt{opacity:.82}
.gf-session>summary{list-style:none;cursor:pointer;display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;min-height:28px}
.gf-session>summary::-webkit-details-marker{display:none}
.gf-session>summary::marker{content:''}
.gf-chev{display:inline-flex;align-items:center;color:var(--gf-text-3);flex:none;transition:transform .15s ease}
.gf-session[open]>summary .gf-chev,.gf-ws[open]>summary .gf-chev{transform:rotate(90deg)}
.gf-session-body{border-top:1px dashed var(--gf-border);margin-top:8px;padding-top:8px;display:flex;flex-direction:column;gap:6px}
.gf-ws{border:1px solid var(--gf-border);border-radius:var(--gf-r-md);background:var(--gf-bg-2)}
.gf-ws>summary{list-style:none;cursor:pointer;display:flex;align-items:center;gap:8px;padding:8px 12px;min-height:36px;font-size:12px;font-weight:650;color:var(--gf-text)}
.gf-ws>summary::-webkit-details-marker{display:none}
.gf-ws>summary::marker{content:''}
.gf-ws-path{font-family:var(--gf-mono);font-weight:400;color:var(--gf-text-3);font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;flex:1 1 120px}
.gf-ws-body{padding:0 10px 10px}
.gf-ws-body .gf-session{background:var(--gf-bg)}
.gf-sessions-card{padding-top:10px}
.gf-sec-toggle{appearance:none;border:none;background:transparent;color:inherit;font-family:inherit;display:inline-flex;align-items:center;gap:6px;padding:2px 4px;margin-left:-4px;border-radius:var(--gf-r-sm);cursor:pointer;min-height:28px}
.gf-sec-toggle:hover{background:var(--gf-bg-3)}
.gf-chev.is-open{transform:rotate(90deg)}
.gf-icon-btn{appearance:none;border:1px solid transparent;background:transparent;color:var(--gf-text-2);display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;border-radius:var(--gf-r-sm);cursor:pointer;padding:0}
.gf-icon-btn:hover{color:var(--gf-text);background:var(--gf-bg-3)}
.gf-icon-btn:disabled{opacity:.6;cursor:default}
.gf-icon-btn.is-spinning svg{animation:gf-spin .8s linear infinite}
@keyframes gf-spin{to{transform:rotate(360deg)}}
.gf-seg{display:inline-flex;border:1px solid var(--gf-border-strong);border-radius:var(--gf-r-sm);overflow:hidden}
.gf-seg-btn{appearance:none;border:none;background:transparent;color:var(--gf-text-2);font-family:inherit;font-size:12px;padding:3px 10px;min-height:26px;cursor:pointer;white-space:nowrap}
.gf-seg-btn+.gf-seg-btn{border-left:1px solid var(--gf-border-strong)}
.gf-seg-btn:hover{color:var(--gf-text);background:var(--gf-bg-3)}
.gf-seg-btn.is-on{background:var(--gf-accent);color:var(--gf-accent-fg)}
.gf-seg-btn.is-on:hover{background:var(--gf-accent-hover);color:var(--gf-accent-fg)}
.gf-name{font-weight:600;font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:100%;min-width:0}
.gf-name-wrap{display:flex;align-items:center;gap:8px;min-width:0;flex:1 1 220px}
.gf-empty{color:var(--gf-text-3);font-size:12px;padding:6px 0}
.gf-error{color:var(--gf-danger-ink);font-size:12px}
.gf-ok{color:var(--gf-ok-ink);font-size:12px}
.gf-field{display:flex;flex-direction:column;gap:4px;min-width:180px}
.gf-label{font-size:12px;font-weight:600;color:var(--gf-text-2)}
.gf-input{width:100%;min-height:30px;border:1px solid var(--gf-border-strong);border-radius:var(--gf-r-sm);padding:5px 8px;font-size:13px;background:var(--gf-bg);color:var(--gf-text);font-family:inherit}
.gf-input:hover{border-color:var(--gf-text-3)}
textarea.gf-input{min-height:68px;resize:vertical;line-height:1.45}
.gf-check{display:inline-flex;align-items:center;gap:6px;font-size:12px;cursor:pointer;user-select:none;min-height:24px}
.gf-check input{accent-color:var(--gf-accent);width:14px;height:14px;margin:0}
.gf-switch{display:inline-flex;align-items:center;gap:8px;font-size:12px;cursor:pointer;user-select:none}
.gf-switch input{accent-color:var(--gf-accent);width:16px;height:16px;margin:0}
.gf-window{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:8px 0;border-bottom:1px dashed var(--gf-border)}
.gf-window:last-child{border-bottom:none}
.gf-day{display:inline-flex;align-items:center;gap:3px;font-size:12px;cursor:pointer;min-width:22px;justify-content:center}
.gf-mono{font-family:var(--gf-mono);font-size:11px;color:var(--gf-text-3)}
.gf-split{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:12px}
details.gf-adv>summary,.gf-details>summary{cursor:pointer;font-size:12px;color:var(--gf-text-2);font-weight:600;min-height:24px;display:flex;align-items:center}
details.gf-adv>summary:hover,.gf-details>summary:hover{color:var(--gf-text)}
.gf-models{display:flex;flex-direction:column;gap:8px;margin-top:6px}
.gf-mgroup{border:1px solid var(--gf-border);border-radius:var(--gf-r-md);padding:8px 10px;background:var(--gf-bg)}
.gf-mgroup-name{font-size:12px;font-weight:650;margin-bottom:6px}
.gf-models-row{display:flex;flex-wrap:wrap;gap:6px 14px}
.gf-mcheck{display:inline-flex;align-items:center;gap:6px;font-size:12px;cursor:pointer;user-select:none;min-height:24px}
.gf-today{margin-top:10px;padding-top:8px;border-top:1px dashed var(--gf-border)}
.gf-today-grid{display:flex;flex-wrap:wrap;gap:6px;margin-top:6px}
.gf-chip{display:inline-flex;align-items:baseline;gap:4px;padding:2px 9px;border-radius:var(--gf-r-sm);border:1px solid var(--gf-border);font-size:11px;color:var(--gf-text-2);white-space:nowrap}
.gf-chip-num{font-weight:650;font-size:13px;color:var(--gf-text)}
.gf-chip-label{font-size:11px}
.gf-group{border:1px solid var(--gf-border);border-radius:var(--gf-r-md);padding:10px 12px;margin-top:8px;background:var(--gf-bg);display:flex;flex-direction:column;gap:8px}
.gf-log{display:flex;gap:8px;align-items:baseline;padding:3px 0;font-size:12px;border-bottom:1px dashed var(--gf-border)}
.gf-log:last-child{border-bottom:none}
.gf-log-text{flex:1;min-width:0;word-break:break-word}
.gf-remind{border:1px solid color-mix(in srgb,var(--gf-warn) 50%,transparent);background:var(--gf-warn-soft);border-radius:var(--gf-r-lg);padding:10px 14px;display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.gf-remind-text{flex:1 1 240px;font-size:12px;color:var(--gf-text)}
.gf-lead-row{gap:6px;align-items:center;flex-wrap:wrap}
.gf-lead-input{width:84px;min-height:26px;padding:2px 6px;font-size:12px}
.gf-savebar{position:sticky;top:0;z-index:5;background:var(--gf-bg);padding:10px 0 12px;border-bottom:1px solid var(--gf-border);display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}
.gf-savebar-embed{position:static;background:transparent;padding:0 0 10px;border-bottom:1px solid var(--gf-border)}
.gf-embed{gap:12px}
.gf-settings-card{padding-top:12px}
.gf-fold>summary{list-style:none}
.gf-fold>summary::-webkit-details-marker{display:none}
.gf-fold-sum{cursor:pointer;margin-bottom:0;min-height:26px;align-items:center}
.gf-fold[open]>summary{margin-bottom:10px}
.gf-fold[open]>summary .gf-chev{transform:rotate(90deg)}
.gf-fold-body{padding-top:2px}
.gf-cardhead{display:flex;align-items:baseline;gap:8px;margin-bottom:10px}
.gf-step{display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;border-radius:50%;background:var(--gf-bg-3);color:var(--gf-text-2);font-size:11px;font-weight:650;flex:none}
.gf-details{border:1px solid var(--gf-border);border-radius:var(--gf-r-md);background:var(--gf-bg);padding:8px 12px}
.gf-details>summary:hover{color:var(--gf-text)}
.gf-topbar{position:absolute;right:0;bottom:4px;z-index:40;display:flex;align-items:center;gap:8px;max-width:calc(100% - 24px);font-variant-numeric:tabular-nums}
.gf-cap-wrap{position:relative;display:inline-flex;align-items:center;flex:none}
.gf-cap{display:inline-flex;align-items:center;gap:5px;min-height:24px;padding:1px 9px;border-radius:var(--gf-r-pill);border:1px solid var(--gf-border-strong);background:color-mix(in srgb,var(--gf-bg) 42%,transparent);-webkit-backdrop-filter:blur(12px) saturate(1.4);backdrop-filter:blur(12px) saturate(1.4);color:var(--gf-text-2);font-size:11px;line-height:18px;cursor:pointer;white-space:nowrap;font-family:inherit;transition:border-color .15s ease,color .15s ease,background .15s ease}
.gf-cap:hover{border-color:var(--gf-text-3);color:var(--gf-text)}
.gf-cap .gf-dot{background:currentColor}
.gf-cap-menu{position:absolute;bottom:calc(100% + 6px);right:0;z-index:90;min-width:208px;padding:4px;border-radius:var(--gf-r-md);border:1px solid var(--gf-border-strong);background:var(--gf-bg);box-shadow:var(--gf-shadow);display:flex;flex-direction:column;gap:2px}
.gf-cap-sep{height:1px;background:var(--gf-border);margin:3px 4px}
.gf-cap-group{padding:4px 8px 2px;font-size:11px;color:var(--gf-text-3)}
.gf-cap-item{appearance:none;border:none;background:transparent;color:var(--gf-text);text-align:left;padding:6px 8px;min-height:28px;border-radius:var(--gf-r-sm);font-size:12px;cursor:pointer;white-space:nowrap;font-family:inherit;display:flex;align-items:center;gap:6px}
.gf-cap-item:hover{background:var(--gf-bg-3)}
.gf-cap-item:disabled{opacity:.45;cursor:default}
.gf-cap-note{padding:4px 8px;font-size:11px;color:var(--gf-text-3);white-space:normal;max-width:240px}
.gf-banner{display:flex;align-items:center;gap:6px;padding:2px 4px 2px 9px;border-radius:var(--gf-r-pill);border:1px solid color-mix(in srgb,var(--gf-danger) 40%,transparent);background:var(--gf-danger-soft);font-size:11px;line-height:18px;color:var(--gf-text);flex:0 1 auto;min-width:0;white-space:nowrap}
.gf-banner.is-held{border-color:color-mix(in srgb,var(--gf-warn) 45%,transparent);background:var(--gf-warn-soft)}
.gf-banner-text{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis}
.gf-banner-ico{display:inline-flex;align-items:center;color:var(--gf-danger-ink);flex:none}
.gf-banner.is-held .gf-banner-ico{color:var(--gf-warn-ink)}
.gf-banner .gf-btn{min-height:20px;padding:1px 8px;font-size:11px;border-radius:var(--gf-r-pill)}
@media (max-width:520px){.gf-inner{padding:16px 12px 48px}.gf-name-wrap{flex-basis:100%}}
@media (prefers-reduced-motion:reduce){.gf-root *,.gf-cap,.gf-btn{transition:none!important;animation:none!important}}
`;

      // ---- 图标（内联 SVG，不用 emoji） ---------------------------------------
      function Ico(props) {
        return h('svg', { width: props.size || 14, height: props.size || 14, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', style: props.style },
          props.children);
      }
      function IcoChev() { return h(Ico, { size: 12 }, h('path', { d: 'M9 6l6 6-6 6' })); }
      function IcoRefresh() { return h(Ico, { size: 14 }, h('path', { d: 'M20 11a8 8 0 0 0-14.3-4.9L4 8' }), h('path', { d: 'M4 4v4h4' }), h('path', { d: 'M4 13a8 8 0 0 0 14.3 4.9L20 16' }), h('path', { d: 'M20 20v-4h-4' })); }
      function IcoPause() { return h(Ico, null, h('rect', { x: 7, y: 6, width: 3.5, height: 12, rx: 1 }), h('rect', { x: 13.5, y: 6, width: 3.5, height: 12, rx: 1 })); }
      function IcoClock() { return h(Ico, null, h('circle', { cx: 12, cy: 12, r: 9 }), h('path', { d: 'M12 7v5l3 2' })); }
      function IcoWarn() { return h(Ico, null, h('path', { d: 'M12 4l9 16H3z' }), h('path', { d: 'M12 10v4M12 17v.5' })); }

      // ---- 错误边界 ----------------------------------------------------------
      class Boundary extends React.Component {
        constructor(props) { super(props); this.state = { error: null }; }
        static getDerivedStateFromError(error) { return { error: error }; }
        render() {
          if (this.state.error) {
            return h('div', { className: 'gf-root gf-error', style: { padding: 12 } }, '高峰守卫界面出错：' + errText(this.state.error));
          }
          return this.props.children;
        }
      }

      // ---- 会话头部状态（conversation.session.header.actions） -----------------
      function HeaderStatus(props) {
        const s = useSnap();
        const snap = s.snap;
        const sid = props && props.sessionId;
        const st = logic.headerStatusOf(snap, sid);
        if (!st) return null;
        const tone = st.tone || (snap && snap.phase === 'warn' ? 'warn' : 'danger');
        return h('span', { className: 'gf-header-status ' + logic.toneOf(tone === 'warn' ? 'warn' : 'gaofeng'), title: s.error || nextText(snap), role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' },
          h('span', { className: 'gf-dot', style: { background: 'currentColor' } }),
          h('span', null, st.text));
      }

      // ---- 会话行 ------------------------------------------------------------
      function SessionRow(props) {
        const row = props.row;
        const actions = props.actions;
        const busy = actions.busy !== '';
        const [lead, setLead] = useState(row.leadMinutes == null ? '' : String(row.leadMinutes));
        useEffect(function () {
          setLead(row.leadMinutes == null ? '' : String(row.leadMinutes));
        }, [row.leadMinutes]);
        const applyLead = function () {
          const raw = String(lead).trim();
          const val = raw === '' ? null : Math.max(0, Math.min(180, Math.round(Number(raw))));
          if (val !== null && !Number.isFinite(val)) return;
          actions.run('lead:' + row.sessionId, '/session-lead', { sessionId: row.sessionId, minutes: val });
        };
        const name = row.title || ('（未命名会话 ' + String(row.sessionId).slice(0, 12) + '）');
        const tags = logic.sessionTagsOf(row).map(function (t) {
          return h('span', { key: t.key, className: t.className }, t.text);
        });
        const buttons = [];
        if (row.exempt) {
          if (logic.reviewVisibleOf(row)) {
            buttons.push(h('button', {
              key: 'review',
              className: 'gf-btn gf-btn-sm gf-btn-primary',
              disabled: busy,
              title: '复核：永久放行从此刻起重新计时',
              onClick: function () { actions.run('review:' + row.sessionId, '/review', { sessionId: row.sessionId }); },
            }, '复核'));
          }
          buttons.push(h('button', {
            key: 'revoke',
            className: 'gf-btn gf-btn-sm',
            disabled: busy,
            onClick: function () { actions.run('revoke:' + row.sessionId, '/revoke', { sessionId: row.sessionId }); },
          }, '撤销放行'));
        } else {
          buttons.push(h('button', {
            key: 'win',
            className: 'gf-btn gf-btn-primary gf-btn-sm',
            disabled: busy,
            title: '本次高峰 / 临近高峰期间放行，闲时恢复自动管理',
            onClick: function () { actions.run('win:' + row.sessionId, '/release', { sessionId: row.sessionId, mode: 'window' }); },
          }, '放行到闲时'));
          buttons.push(h('button', {
            key: 'today',
            className: 'gf-btn gf-btn-sm',
            disabled: busy,
            title: '今天剩下的闲时都放行，到下次高峰开始自动恢复管理',
            onClick: function () { actions.run('today:' + row.sessionId, '/release', { sessionId: row.sessionId, mode: 'today' }); },
          }, '放行到下次高峰前'));
          buttons.push(h('button', {
            key: 'always',
            className: 'gf-btn gf-btn-sm',
            disabled: busy,
            title: '永久放行这个会话，直到撤销；满复核周期会提醒',
            onClick: function () { actions.run('always:' + row.sessionId, '/release', { sessionId: row.sessionId, mode: 'always' }); },
          }, '永久放行'));
        }
        const stop = function (fn) { return function (e) { if (e) { e.preventDefault(); e.stopPropagation(); } fn(); }; };
        return h('details', { className: 'gf-session' + (row.exempt ? ' is-exempt' : '') },
          h('summary', null,
            h('div', { className: 'gf-name-wrap' },
              h('span', { className: 'gf-chev', 'aria-hidden': 'true' }, h(IcoChev)),
              h('span', { className: 'gf-name', title: name }, name),
              tags),
            h('div', { className: 'gf-row' }, buttons.map(function (b) {
              const orig = b.props.onClick;
              return React.cloneElement ? React.cloneElement(b, { onClick: stop(orig) }) : b;
            }))),
          h('div', { className: 'gf-session-body' },
            h('div', { className: 'gf-row gf-lead-row' },
              h('label', { className: 'gf-sub', htmlFor: 'gf-lead-' + row.sessionId }, '提前（分钟）'),
              h('input', {
                id: 'gf-lead-' + row.sessionId,
                className: 'gf-input gf-lead-input',
                type: 'number',
                min: 0,
                max: 180,
                placeholder: String(props.globalLead == null ? 10 : props.globalLead),
                value: lead,
                onChange: function (e) { setLead(e.target.value); },
              }),
              h('button', { className: 'gf-btn gf-btn-sm', disabled: busy, onClick: applyLead }, '设置'),
              h('button', { className: 'gf-btn gf-btn-sm gf-btn-ghost', disabled: busy || row.leadMinutes == null, onClick: function () { setLead(''); actions.run('lead:' + row.sessionId, '/session-lead', { sessionId: row.sessionId, minutes: null }); } }, '跟随全局'))));
      }

      // ---- 工作区折叠状态（localStorage，读失败就全部展开） -------------------
      const WS_KEY = 'gaofeng-guard-ws-closed';
      function readClosedWs() {
        try {
          const raw = window.localStorage.getItem(WS_KEY);
          const arr = raw ? JSON.parse(raw) : [];
          const m = {};
          if (Array.isArray(arr)) arr.forEach(function (k) { if (typeof k === 'string') m[k] = true; });
          return m;
        } catch (e) { return {}; }
      }
      function writeClosedWs(m) {
        try {
          window.localStorage.setItem(WS_KEY, JSON.stringify(Object.keys(m).filter(function (k) { return m[k]; })));
        } catch (e) { /* 忽略 */ }
      }
      const GROUP_MODE_KEY = 'gaofeng-guard-group-mode';
      function readGroupMode() {
        try { return window.localStorage.getItem(GROUP_MODE_KEY) === 'status' ? 'status' : 'workspace'; } catch (e) { return 'workspace'; }
      }
      function writeGroupMode(mode) {
        try { window.localStorage.setItem(GROUP_MODE_KEY, mode === 'status' ? 'status' : 'workspace'); } catch (e) { /* 忽略 */ }
      }

      // ---- 面板（main） ------------------------------------------------------
      function Panel() {
        const s = useSnap();
        const actions = useActions();
        const [showAll, setShowAll] = useState(false);
        const [closedWs, setClosedWs] = useState(readClosedWs);
        const [groupMode, setGroupMode] = useState(readGroupMode);
        const [sessionsOpen, setSessionsOpen] = useState(true);
        const [refreshing, setRefreshing] = useState(false);
        const [moreWs, setMoreWs] = useState({});
        const snap = s.snap;
        const wsGroups = snap ? logic.sessionGroupsOf(snap, groupMode) : [];
        const changeMode = function (mode) { setGroupMode(mode); writeGroupMode(mode); };
        const toggleWs = function (key, closed) {
          setClosedWs(function (prev) {
            const next = Object.assign({}, prev);
            if (closed) next[key] = true; else delete next[key];
            writeClosedWs(next);
            return next;
          });
        };
        const toggleMore = function (key, open) {
          setMoreWs(function (prev) {
            const next = Object.assign({}, prev);
            if (open) next[key] = true; else delete next[key];
            return next;
          });
        };
        const setAllWs = function (closed) {
          setClosedWs(function () {
            const next = {};
            if (closed) wsGroups.forEach(function (g) { next[g.key] = true; });
            writeClosedWs(next);
            return next;
          });
        };
        if (!snap) {
          return h('div', { className: 'gf-root gf-page' },
            h('div', { className: 'gf-inner' },
              h('p', { className: 'gf-title' }, '高峰守卫'),
              s.error ? h('div', { className: 'gf-error' }, '读取状态失败：' + s.error) : h('div', { className: 'gf-empty' }, '读取状态中…')));
        }
        const busy = actions.busy !== '';
        const heldPlans = snap.plans.filter(function (p) { return p.status === 'held'; });
        const donePlans = snap.plans.filter(function (p) { return p.status !== 'held'; });
        const plansShown = showAll ? donePlans.slice(0, 120) : donePlans.slice(0, 20);
        const groups = logic.heldGroupsOf(snap);
        const reviewRows = snap.sessions.filter(function (r) { return r.exemptReviewDue; });
        const chips = logic.todayChipsOf(snap);
        const logs = (Array.isArray(snap.recentLogs) ? snap.recentLogs : []).slice(-15).reverse();
        const phaseTone = snap.phase === 'gaofeng' ? 'danger' : snap.phase === 'warn' ? 'warn' : 'ok';
        return h('div', { className: 'gf-root gf-page' },
          h('div', { className: 'gf-inner' },
            h('div', { className: 'gf-between' },
              h('div', null,
                h('p', { className: 'gf-title' }, '高峰守卫'),
                h('div', { className: 'gf-sub' }, '高峰时段暂停对话、暂存消息，闲时自动放行；可手动放行任意会话')),
              h('div', { className: 'gf-row' },
                phaseBadge(snap),
                snap.simulated ? h('span', { className: 'gf-tag is-warn' }, '模拟') : null,
                !snap.enabled ? h('span', { className: 'gf-tag' }, '已停用') : null)),

            h('div', { className: 'gf-hero' },
              h('div', { className: 'gf-between' },
                h('div', { className: 'gf-col', style: { gap: 4, minWidth: 0, flex: '1 1 260px' } },
                  h('div', { className: 'gf-label' }, '当前状态'),
                  h('div', { className: 'gf-hero-line ' + logic.toneOf(phaseTone) }, nextText(snap)),
                  h('div', { className: 'gf-sub' }, '暂存 ' + snap.counts.held + ' 条 · 会话 ' + snap.counts.sessions + ' 个 · 已放行 ' + snap.counts.exempt + ' 个')),
                h('div', { className: 'gf-row' },
                  h('button', {
                    className: 'gf-btn gf-btn-primary',
                    disabled: busy || snap.counts.held === 0,
                    onClick: function () { actions.run('all', '/release-all', {}); },
                  }, busy === 'all' ? '放行中…' : '全部放行'),
                  h('button', {
                    className: 'gf-btn',
                    disabled: busy,
                    title: '立刻给运行中的会话发收尾指令',
                    onClick: function () { actions.run('wrap', '/wrap-now', {}); },
                  }, '立即收尾'))),
              chips.length > 0 ? h('div', { className: 'gf-today' },
                h('div', { className: 'gf-label' }, '今日（' + (snap.today && snap.today.day ? snap.today.day : '—') + '）'),
                h('div', { className: 'gf-today-grid' },
                  chips.map(function (t) {
                    return h('span', { key: t.key, className: 'gf-chip', title: t.label },
                      h('span', { className: 'gf-chip-num' }, String(t.value)),
                      h('span', { className: 'gf-chip-label' }, t.label));
                  }))) : null,
              s.error ? h('div', { className: 'gf-error' }, '状态刷新失败：' + s.error) : null,
              actions.error ? h('div', { className: 'gf-error' }, '操作失败：' + actions.error) : null),

            snap.holidayWarning ? h('div', { className: 'gf-remind' },
              h('span', { className: 'gf-banner-ico', style: { color: 'var(--gf-warn-ink)' } }, h(IcoWarn)),
              h('span', { className: 'gf-remind-text' }, snap.holidayWarning),
              h('button', { className: 'gf-btn gf-btn-sm', disabled: busy, onClick: function () { actions.run('holidays-sync', '/holidays-sync', {}); } }, busy === 'holidays-sync' ? '获取中…' : '自动获取节假日表')) : null,

            reviewRows.length > 0 ? h('div', { className: 'gf-card' },
              h('div', { className: 'gf-between', style: { marginBottom: 4 } },
                h('p', { className: 'gf-section-title' }, '永久放行待复核（' + reviewRows.length + '）'),
                h('span', { className: 'gf-sub' }, '已超过 ' + (snap.config && snap.config.alwaysReviewDays != null ? snap.config.alwaysReviewDays : 7) + ' 天，确认是否继续放行')),
              reviewRows.map(function (row) {
                const name = row.title || ('（未命名会话 ' + String(row.sessionId).slice(0, 12) + '）');
                return h('div', { key: row.sessionId, className: 'gf-plan', style: { marginTop: 8 } },
                  h('div', { className: 'gf-between' },
                    h('div', { className: 'gf-name-wrap' },
                      h('span', { className: 'gf-name', title: name }, name),
                      h('span', { className: 'gf-tag is-warn' }, '已放行 ' + durationText(snap.now - (row.exemptSetAt || snap.now)))),
                    h('div', { className: 'gf-row' },
                      h('button', { className: 'gf-btn gf-btn-primary gf-btn-sm', disabled: busy, onClick: function () { actions.run('review:' + row.sessionId, '/review', { sessionId: row.sessionId }); } }, '复核（重新计时）'),
                      h('button', { className: 'gf-btn gf-btn-sm', disabled: busy, onClick: function () { actions.run('revoke:' + row.sessionId, '/revoke', { sessionId: row.sessionId }); } }, '撤销放行'))));
              })) : null,

            h('details', { className: 'gf-card gf-settings-card gf-fold' },
              h('summary', { className: 'gf-cardhead gf-fold-sum' },
                h('span', { className: 'gf-chev', 'aria-hidden': 'true' }, h(IcoChev)),
                h('p', { className: 'gf-section-title' }, '设置'),
                h('span', { className: 'gf-sub' }, '开关、时间规则、节假日、文案；改完点「保存」生效')),
              h('div', { className: 'gf-fold-body' }, h(SettingsSection, { embedded: true }))),


            h('div', { className: 'gf-card gf-sessions-card' },
              h('div', { className: 'gf-between gf-sessions-head' },
                h('button', {
                  type: 'button',
                  className: 'gf-sec-toggle',
                  'aria-expanded': sessionsOpen ? 'true' : 'false',
                  onClick: function () { setSessionsOpen(!sessionsOpen); },
                },
                  h('span', { className: 'gf-chev' + (sessionsOpen ? ' is-open' : ''), 'aria-hidden': 'true' }, h(IcoChev)),
                  h('span', { className: 'gf-section-title' }, '会话（' + logic.sidebarRowsOf(snap).length + '）')),
                h('div', { className: 'gf-row' },
                  h('div', { className: 'gf-seg', role: 'group', 'aria-label': '会话分组方式' },
                    h('button', { type: 'button', className: 'gf-seg-btn' + (groupMode === 'workspace' ? ' is-on' : ''), 'aria-pressed': groupMode === 'workspace' ? 'true' : 'false', onClick: function () { changeMode('workspace'); } }, '按工作区'),
                    h('button', { type: 'button', className: 'gf-seg-btn' + (groupMode === 'status' ? ' is-on' : ''), 'aria-pressed': groupMode === 'status' ? 'true' : 'false', onClick: function () { changeMode('status'); } }, '按放行状态')),
                  wsGroups.length > 0 ? h('button', { type: 'button', className: 'gf-btn gf-btn-sm gf-btn-ghost', onClick: function () { setAllWs(false); } }, '全部展开') : null,
                  wsGroups.length > 0 ? h('button', { type: 'button', className: 'gf-btn gf-btn-sm gf-btn-ghost', onClick: function () { setAllWs(true); } }, '全部折叠') : null,
                  h('button', {
                    type: 'button',
                    className: 'gf-icon-btn' + (refreshing ? ' is-spinning' : ''),
                    title: '刷新会话列表',
                    'aria-label': '刷新会话列表',
                    'aria-busy': refreshing ? 'true' : 'false',
                    disabled: refreshing,
                    onClick: function () {
                      setRefreshing(true);
                      Promise.resolve(refresh()).then(function () { setRefreshing(false); }, function () { setRefreshing(false); });
                    },
                  }, h(IcoRefresh)))),
              !sessionsOpen ? null : (logic.sidebarRowsOf(snap).length === 0
                ? h('div', { className: 'gf-empty' }, '没有可见会话')
                : h('div', { className: 'gf-col', style: { marginTop: 8 } }, wsGroups.map(function (g) {
                    const closed = !!closedWs[g.key];
                    return h('details', {
                      key: g.key,
                      className: 'gf-ws',
                      open: !closed,
                      onToggle: function (e) { toggleWs(g.key, !e.currentTarget.open); },
                    },
                      h('summary', null,
                        h('span', { className: 'gf-chev', 'aria-hidden': 'true' }, h(IcoChev)),
                        h('span', null, g.label),
                        h('span', { className: 'gf-tag' }, g.rows.length + ' 个会话'),
                        g.path ? h('span', { className: 'gf-ws-path', title: g.path }, g.path) : null),
                      (function () {
                        const moreOpen = !!moreWs[g.key];
                        const view = logic.visibleGroupRows(g.rows, groupMode, moreOpen);
                        return h('div', { className: 'gf-ws-body gf-col' },
                          view.rows.map(function (row) {
                            return h(SessionRow, { key: row.sessionId, row: row, actions: actions, globalLead: snap.config ? snap.config.leadMinutes : 10 });
                          }),
                          view.rest > 0 || (moreOpen && groupMode === 'workspace' && g.rows.length > logic.groupRowsLimit)
                            ? h('button', {
                                type: 'button',
                                className: 'gf-btn gf-btn-sm gf-btn-ghost gf-more-btn',
                                'aria-expanded': moreOpen ? 'true' : 'false',
                                onClick: function () { toggleMore(g.key, !moreOpen); },
                              }, moreOpen ? '收起' : '展开其余 ' + view.rest + ' 个会话')
                            : null);
                      })());
                  })))),

            h('div', { className: 'gf-card' },
              h('div', { className: 'gf-between' },
                h('p', { className: 'gf-section-title' }, '暂存消息（' + heldPlans.length + '）'),
                heldPlans.length > 1 ? h('span', { className: 'gf-sub' }, '多条可合并放行；「放行此条并继续」只放这一条') : null),
              heldPlans.length === 0
                ? h('div', { className: 'gf-empty' }, '当前没有暂存的消息')
                : groups.map(function (g) {
                    const gname = g.sessionTitle || ('会话 ' + String(g.sessionId).slice(0, 12));
                    return h('div', { key: g.sessionId, className: 'gf-group' },
                      h('div', { className: 'gf-between' },
                        h('div', { className: 'gf-name-wrap' },
                          h('span', { className: 'gf-name', title: gname }, gname),
                          h('span', { className: 'gf-tag is-held' }, '暂存 ' + g.plans.length + ' 条')),
                        g.plans.length > 1 ? h('button', {
                          className: 'gf-btn gf-btn-primary gf-btn-sm',
                          disabled: busy,
                          title: '把这个会话暂存的消息合并成 1 条送达，并在本高峰内放行该会话',
                          onClick: function () { actions.run('merged:' + g.sessionId, '/release-merged', { sessionId: g.sessionId }); },
                        }, '合并放行（' + g.plans.length + ' 条）') : null),
                      g.plans.map(function (p) {
                        return h('div', { key: p.itemId, className: 'gf-plan' },
                          h('div', { className: 'gf-between' },
                            h('span', { className: 'gf-mono' }, fmtDate(p.heldAt) + ' ' + fmtClock(p.heldAt)),
                            h('div', { className: 'gf-row' },
                              h('button', { className: 'gf-btn gf-btn-primary gf-btn-sm', disabled: busy, title: '只放这一条，并在本高峰内放行该会话', onClick: function () { actions.run('continue:' + p.itemId, '/release-item', { itemId: p.itemId, andContinue: true }); } }, '放行此条并继续'),
                              h('button', { className: 'gf-btn gf-btn-sm', disabled: busy, title: '只放这一条', onClick: function () { actions.run('one:' + p.itemId, '/release-item', { itemId: p.itemId }); } }, '放行'),
                              h('button', { className: 'gf-btn gf-btn-sm gf-btn-danger', disabled: busy, onClick: function () { actions.run('rm:' + p.itemId, '/remove-item', { itemId: p.itemId }); } }, '移除'))),
                          h('div', { className: 'gf-plan-text' }, p.text || '（空消息）'));
                      }));
                  })),
            h('details', { className: 'gf-details' },
              h('summary', null, '最近操作（' + logs.length + '）'),
              logs.length === 0
                ? h('div', { className: 'gf-empty' }, '还没有操作记录')
                : logs.map(function (e, i) {
                    return h('div', { key: i, className: 'gf-log' },
                      h('span', { className: 'gf-mono' }, fmtHM(e.at) + ':' + (e.at ? pad2(new Date(e.at).getSeconds()) : '')),
                      h('span', { className: 'gf-log-text' }, logic.logTextOf(e)));
                  })),

            donePlans.length > 0 ? h('details', { className: 'gf-details' },
              h('summary', null, '历史记录（' + donePlans.length + '）'),
              donePlans.length > 20 ? h('div', { className: 'gf-row', style: { marginTop: 6 } },
                h('button', { className: 'gf-btn gf-btn-sm', onClick: function () { setShowAll(!showAll); } }, showAll ? '收起' : '显示全部')) : null,
              plansShown.map(function (p) {
                return h('div', { className: 'gf-plan', key: p.itemId, style: { marginTop: 8 } },
                  h('div', { className: 'gf-between' },
                    h('div', { className: 'gf-name-wrap' },
                      h('span', { className: 'gf-name', title: p.sessionTitle || p.sessionId }, p.sessionTitle || ('会话 ' + String(p.sessionId).slice(0, 12))),
                      p.status === 'released' ? h('span', { className: 'gf-tag is-ok' }, '已放行 ' + fmtClock(p.releasedAt)) : null,
                      p.status === 'removed' ? h('span', { className: 'gf-tag' }, '已移除 ' + fmtClock(p.removedAt)) : null,
                      p.status === 'failed' ? h('span', { className: 'gf-tag is-held' }, '入队失败') : null,
                      p.reason ? h('span', { className: 'gf-tag' }, p.reason) : null),
                    h('span', { className: 'gf-mono' }, fmtDate(p.heldAt) + ' ' + fmtClock(p.heldAt))),
                  h('div', { className: 'gf-plan-text' }, p.text || '（空消息）'));
              })) : null,

            h('div', { className: 'gf-muted' }, '设置已移到本页上方「设置」卡片；会话清单与左侧栏一致。')));
      }

      // ---- 设置（嵌入侧栏面板的「设置」卡片；不再单独占设置页一栏） ------------
      function defaultDraft(snap) {
        const cfg = snap && snap.config ? snap.config : {};
        const year = String(new Date(snap && snap.now ? snap.now : Date.now()).getFullYear());
        const hol = (cfg.holidays && cfg.holidays[year]) || { holidays: [], workdays: [] };
        return {
          enabled: cfg.enabled !== false,
          leadMinutes: Number(cfg.leadMinutes) || 0,
          autoResume: cfg.autoResume !== false,
          alwaysReviewDays: cfg.alwaysReviewDays == null ? 7 : Number(cfg.alwaysReviewDays),
          holidayFile: String(cfg.holidayFile || ''),
          modelPattern: String(cfg.modelPattern || ''),
          models: Array.isArray(cfg.models) ? cfg.models.slice() : null,
          simulate: cfg.simulate || '',
          useOfficialHolidays: cfg.useOfficialHolidays !== false,
          windows: (cfg.windows || []).map(function (w) { return { days: (w.days || [1, 2, 3, 4, 5]).slice(), start: w.start, end: w.end }; }),
          wrapMessage: String(cfg.wrapMessage || ''),
          resumeMessage: String(cfg.resumeMessage || ''),
          holidays: cfg.holidays || {},
          holYear: year,
          extraHolidays: (hol.holidays || []).join('\n'),
          extraWorkdays: (hol.workdays || []).join('\n'),
        };
      }

      function parseDateList(text) {
        return String(text || '').split(/[\s,，;；]+/).map(function (t) { return t.trim(); }).filter(function (t) { return /^\d{4}-\d{2}-\d{2}$/.test(t); });
      }

      function SettingsSection(props) {
        const embedded = !!(props && props.embedded);
        const s = useSnap();
        const actions = useActions();
        const [draft, setDraft] = useState(null);
        const [saved, setSaved] = useState('');
        const [saveErr, setSaveErr] = useState('');
        const [dirty, setDirty] = useState(false);
        const [saving, setSaving] = useState(false);
        const snap = s.snap;

        useEffect(function () {
          if (snap && draft === null) setDraft(defaultDraft(snap));
        }, [snap, draft]);

        if (!snap) {
          return h('div', { className: 'gf-root gf-page' },
            h('div', { className: 'gf-inner' }, s.error ? h('div', { className: 'gf-error' }, '读取状态失败：' + s.error) : h('div', { className: 'gf-empty' }, '读取配置中…')));
        }
        if (draft === null) return h('div', { className: 'gf-root gf-page' }, h('div', { className: 'gf-inner' }, h('div', { className: 'gf-empty' }, '读取配置中…')));

        function patch(p) { setDraft(Object.assign({}, draft, p)); setSaved(''); setSaveErr(''); setDirty(true); }
        function patchWindow(i, p) {
          const next = draft.windows.map(function (w, j) { return j === i ? Object.assign({}, w, p) : w; });
          patch({ windows: next });
        }
        function toggleDay(i, n) {
          const w = draft.windows[i];
          const has = w.days.indexOf(n) >= 0;
          const days = has ? w.days.filter(function (d) { return d !== n; }) : w.days.concat([n]);
          patchWindow(i, { days: days });
        }
        function buildConfig() {
          const holidays = Object.assign({}, draft.holidays);
          const hols = parseDateList(draft.extraHolidays);
          const works = parseDateList(draft.extraWorkdays);
          if (hols.length > 0 || works.length > 0) holidays[draft.holYear] = { holidays: hols, workdays: works };
          else delete holidays[draft.holYear];
          return {
            enabled: draft.enabled,
            leadMinutes: Math.max(0, Math.min(180, Math.round(Number(draft.leadMinutes) || 0))),
            autoResume: draft.autoResume,
            alwaysReviewDays: Math.max(0, Math.min(365, Math.round(Number(draft.alwaysReviewDays) || 0))),
            holidayFile: draft.holidayFile,
            modelPattern: draft.modelPattern,
            models: draft.models !== null ? draft.models : deriveModels(draft.modelPattern),
            simulate: draft.simulate,
            useOfficialHolidays: draft.useOfficialHolidays,
            windows: draft.windows,
            wrapMessage: draft.wrapMessage,
            resumeMessage: draft.resumeMessage,
            holidays: holidays,
          };
        }
        async function save() {
          setSaving(true); setSaveErr(''); setSaved('');
          try {
            const data = await api('/config', buildConfig());
            store.snap = data;
            emit();
            setDirty(false);
            setSaved('已保存 ' + fmtClock(Date.now()) + (data && data.holidayFileError ? '；' + data.holidayFileError : ''));
          } catch (e) {
            setSaveErr(errText(e));
          } finally {
            setSaving(false);
          }
        }
        async function simulate(value) {
          patch({ simulate: value });
          try {
            const data = await api('/config', Object.assign(buildConfig(), { simulate: value }));
            store.snap = data;
            emit();
            setDirty(false);
            setSaved(value ? '模拟已切换到「' + PHASE_TEXT[value] + '」' : '模拟已关闭');
          } catch (e) {
            setSaveErr('模拟切换失败：' + errText(e));
          }
        }
        const busy = actions.busy !== '';
        const eff = Array.isArray(snap.holidayEffective) ? snap.holidayEffective : [];
        const srcLabel = { builtin: '内置', auto: '自动获取', manual: '手动 / 文件' };
        const sync = snap.holidaySync || {};
        const leadId = 'gf-set-lead';
        const revId = 'gf-set-review';

        const inner = [
            h('div', { className: 'gf-savebar' + (embedded ? ' gf-savebar-embed' : '') },
              embedded ? null : h('div', { className: 'gf-col', style: { gap: 2 } },
                h('p', { className: 'gf-title' }, '高峰守卫'),
                h('div', { className: 'gf-sub' }, '控制对话在 DeepSeek 高峰时段暂停、临近高峰收尾、闲时自动放行')),
              h('div', { className: 'gf-row' },
                dirty ? h('span', { className: 'gf-tag is-warn' }, '有未保存改动') : null,
                saved ? h('span', { className: 'gf-ok', role: 'status' }, saved) : null,
                saveErr ? h('span', { className: 'gf-error', role: 'alert' }, '保存失败：' + saveErr) : null,
                h('button', { className: 'gf-btn gf-btn-primary', disabled: saving || busy, onClick: save }, saving ? '保存中…' : '保存'),
                h('button', { className: 'gf-btn gf-btn-ghost', disabled: saving, onClick: function () { setDraft(defaultDraft(snap)); setSaved(''); setSaveErr(''); setDirty(false); } }, '恢复为已保存的值'))),

            h('details', { className: 'gf-card gf-fold', open: true },
              h('summary', { className: 'gf-cardhead gf-fold-sum' },
                h('span', { className: 'gf-chev', 'aria-hidden': 'true' }, h(IcoChev)),
                h('span', { className: 'gf-step' }, '1'),
                h('p', { className: 'gf-section-title' }, '生效范围'),
                h('span', { className: 'gf-sub' }, '开关与参与守卫的模型')),
              h('label', { className: 'gf-switch' },
                h('input', { type: 'checkbox', role: 'switch', checked: draft.enabled, onChange: function (e) { patch({ enabled: e.target.checked }); } }),
                h('span', null, '启用高峰守卫'),
                h('span', { className: 'gf-tag' }, draft.enabled ? '已启用' : '已停用')),
              h('div', { style: { marginTop: 12 } },
                h('div', { className: 'gf-label' }, '生效的模型（勾选的参与守卫，未勾选的不参与）'),
                h(ModelsField, {
                  models: draft.models,
                  pattern: draft.modelPattern,
                  onChange: function (next) { patch({ models: next }); },
                }),
                h('div', { className: 'gf-sub', style: { marginTop: 4 } },
                  draft.models === null
                    ? '当前为旧规则：模型名包含「' + (draft.modelPattern || '*') + '」的参与；勾选任意一项后改为按勾选生效，保存后写入配置。'
                    : '已勾选 ' + draft.models.length + ' 个模型；只有勾选的模型会被高峰守卫拦截，其余模型不受影响。'))),

            h('details', { className: 'gf-card gf-fold', open: true },
              h('summary', { className: 'gf-cardhead gf-fold-sum' },
                h('span', { className: 'gf-chev', 'aria-hidden': 'true' }, h(IcoChev)),
                h('span', { className: 'gf-step' }, '2'),
                h('p', { className: 'gf-section-title' }, '时间规则'),
                h('span', { className: 'gf-sub' }, '北京时间；高峰时段外按闲时处理')),
              h('div', { className: 'gf-between' },
                h('span', { className: 'gf-label' }, '高峰时段'),
                h('button', { className: 'gf-btn gf-btn-sm', onClick: function () { patch({ windows: draft.windows.concat([{ days: [1, 2, 3, 4, 5], start: '09:00', end: '12:00' }]) }); } }, '+ 添加时段')),
              draft.windows.length === 0 ? h('div', { className: 'gf-empty' }, '没有配置高峰时段：守卫不会拦截') : null,
              draft.windows.map(function (w, i) {
                return h('div', { className: 'gf-window', key: i },
                  h('label', { className: 'gf-sub', htmlFor: 'gf-w-s-' + i }, '从'),
                  h('input', { id: 'gf-w-s-' + i, className: 'gf-input', type: 'time', style: { width: 112 }, value: w.start, onChange: function (e) { patchWindow(i, { start: e.target.value }); } }),
                  h('label', { className: 'gf-sub', htmlFor: 'gf-w-e-' + i }, '至'),
                  h('input', { id: 'gf-w-e-' + i, className: 'gf-input', type: 'time', style: { width: 112 }, value: w.end, onChange: function (e) { patchWindow(i, { end: e.target.value }); } }),
                  h('span', { className: 'gf-row', style: { gap: 6 } },
                    WEEKDAYS.map(function (d) {
                      return h('label', { className: 'gf-day', key: d.n },
                        h('input', { type: 'checkbox', checked: w.days.indexOf(d.n) >= 0, onChange: function () { toggleDay(i, d.n); } }),
                        d.label);
                    })),
                  h('button', { className: 'gf-btn gf-btn-danger gf-btn-sm', onClick: function () { patch({ windows: draft.windows.filter(function (_, j) { return j !== i; }) }); } }, '删除'));
              }),
              h('div', { className: 'gf-split', style: { marginTop: 12 } },
                h('div', { className: 'gf-field' },
                  h('label', { className: 'gf-label', htmlFor: leadId }, '提前收尾（分钟）'),
                  h('input', { id: leadId, className: 'gf-input', type: 'number', min: 0, max: 180, value: draft.leadMinutes, onChange: function (e) { patch({ leadMinutes: e.target.value }); } }),
                  h('span', { className: 'gf-sub' }, '高峰开始前这么多分钟给运行中的会话发收尾指令')),
                h('div', { className: 'gf-field' },
                  h('label', { className: 'gf-label', htmlFor: revId }, '永久放行复核周期（天，0 = 不提醒）'),
                  h('input', { id: revId, className: 'gf-input', type: 'number', min: 0, max: 365, value: draft.alwaysReviewDays, onChange: function (e) { patch({ alwaysReviewDays: e.target.value }); } }),
                  h('span', { className: 'gf-sub' }, '永久放行满这么多天后在面板和设置里提醒复核'))),
              h('div', { className: 'gf-row', style: { gap: 18, marginTop: 12 } },
                h('label', { className: 'gf-check' },
                  h('input', { type: 'checkbox', checked: draft.autoResume, onChange: function (e) { patch({ autoResume: e.target.checked }); } }),
                  '闲时自动放行（给暂停的会话发继续指令）')),
              h('div', { className: 'gf-field', style: { marginTop: 12, maxWidth: 320 } },
                h('label', { className: 'gf-label', htmlFor: 'gf-set-sim' }, '模拟阶段（仅调试，验收完记得关）'),
                h('select', { id: 'gf-set-sim', className: 'gf-input', value: draft.simulate, onChange: function (e) { simulate(e.target.value); } },
                  h('option', { value: '' }, '关闭（按真实时间）'),
                  h('option', { value: 'open' }, '强制闲时'),
                  h('option', { value: 'warn' }, '强制临近高峰'),
                  h('option', { value: 'gaofeng' }, '强制高峰')),
                h('span', { className: 'gf-sub' }, '只改阶段判定，不改消息内容'))),

            h('details', { className: 'gf-card gf-fold', open: true },
              h('summary', { className: 'gf-cardhead gf-fold-sum' },
                h('span', { className: 'gf-chev', 'aria-hidden': 'true' }, h(IcoChev)),
                h('span', { className: 'gf-step' }, '3'),
                h('p', { className: 'gf-section-title' }, '节假日'),
                h('span', { className: 'gf-sub' }, '法定节假日与调休按闲时 / 工作日处理')),
              h('div', { className: 'gf-row' },
                h('label', { className: 'gf-check' },
                  h('input', { type: 'checkbox', checked: draft.useOfficialHolidays, onChange: function (e) { patch({ useOfficialHolidays: e.target.checked }); } }),
                  logic.holidayLabelOf(snap)),
                h('button', { className: 'gf-btn gf-btn-sm', disabled: busy, onClick: function () { actions.run('holidays-sync', '/holidays-sync', {}); } }, busy === 'holidays-sync' ? '获取中…' : '自动获取节假日表')),
              h('div', { className: 'gf-sub', style: { marginTop: 4 } },
                sync.at ? ('最近同步 ' + fmtClock(Date.parse(sync.at)) + (sync.ok ? ' 成功' : ' 失败') + (sync.error ? '（' + sync.error + '）' : '') + (sync.years && sync.years.length ? ' · 年份 ' + sync.years.join('、') : '')) : (snap.holidayWarning ? '尚未同步过节假日表' : '当前年份表已齐，无需同步；点按钮可强制重新获取')),
              eff.length > 0 ? h('details', { className: 'gf-adv', style: { marginTop: 10 } },
                h('summary', null, '当前生效节假日表（' + eff.length + ' 个年份）'),
                eff.map(function (y) {
                  return h('div', { key: y.year, style: { marginTop: 8 } },
                    h('div', { className: 'gf-row' },
                      h('span', { className: 'gf-label' }, y.year + ' 年'),
                      h('span', { className: 'gf-tag' }, (srcLabel[y.source] || y.source || '')),
                      h('span', { className: 'gf-sub' }, '休 ' + (y.holidays || []).length + ' 天 · 班 ' + (y.workdays || []).length + ' 天')),
                    h('div', { className: 'gf-mono', style: { whiteSpace: 'pre-wrap', marginTop: 4 } },
                      '休：' + ((y.holidays || []).join('、') || '无') + '\n班：' + ((y.workdays || []).join('、') || '无')));
                })) : h('div', { className: 'gf-empty' }, '未启用法定节假日表'),
              h('div', { className: 'gf-split', style: { marginTop: 12 } },
                h('div', { className: 'gf-field' },
                  h('label', { className: 'gf-label', htmlFor: 'gf-hol-h' }, '额外节假日（' + draft.holYear + '，YYYY-MM-DD，一行一个）'),
                  h('textarea', { id: 'gf-hol-h', className: 'gf-input', value: draft.extraHolidays, placeholder: '2027-01-01', onChange: function (e) { patch({ extraHolidays: e.target.value }); } })),
                h('div', { className: 'gf-field' },
                  h('label', { className: 'gf-label', htmlFor: 'gf-hol-w' }, '调休工作日（' + draft.holYear + '，按周一处理）'),
                  h('textarea', { id: 'gf-hol-w', className: 'gf-input', value: draft.extraWorkdays, placeholder: '2027-02-14', onChange: function (e) { patch({ extraWorkdays: e.target.value }); } }))),
              h('div', { className: 'gf-field', style: { marginTop: 12 } },
                h('label', { className: 'gf-label', htmlFor: 'gf-hol-file' }, '外部节假日文件（可选，保存时读取并合并；文件变化会自动重读）'),
                h('input', { id: 'gf-hol-file', className: 'gf-input', value: draft.holidayFile, placeholder: '/path/holidays-2027.txt 或 .json', onChange: function (e) { patch({ holidayFile: e.target.value }); } }),
                h('span', { className: 'gf-sub' }, '文本每行「YYYY-MM-DD 休/班」，或 JSON：{"2027":{"holidays":["2027-01-01"],"workdays":["2027-02-14"]}}'),
                snap.holidayFileError ? h('span', { className: 'gf-error' }, '文件读取失败：' + snap.holidayFileError) : null)),

            h('details', { className: 'gf-card gf-fold', open: true },
              h('summary', { className: 'gf-cardhead gf-fold-sum' },
                h('span', { className: 'gf-chev', 'aria-hidden': 'true' }, h(IcoChev)),
                h('span', { className: 'gf-step' }, '4'),
                h('p', { className: 'gf-section-title' }, '消息文案'),
                h('span', { className: 'gf-sub' }, '插件发给会话的指令内容')),
              h('div', { className: 'gf-split' },
                h('div', { className: 'gf-field' },
                  h('label', { className: 'gf-label', htmlFor: 'gf-msg-wrap' }, '收尾指令（可用 {minutes}、{time}）'),
                  h('textarea', { id: 'gf-msg-wrap', className: 'gf-input', style: { minHeight: 88 }, value: draft.wrapMessage, onChange: function (e) { patch({ wrapMessage: e.target.value }); } })),
                h('div', { className: 'gf-field' },
                  h('label', { className: 'gf-label', htmlFor: 'gf-msg-resume' }, '继续指令'),
                  h('textarea', { id: 'gf-msg-resume', className: 'gf-input', style: { minHeight: 88 }, value: draft.resumeMessage, onChange: function (e) { patch({ resumeMessage: e.target.value }); } })))),
            s.error ? h('div', { className: 'gf-error' }, '状态刷新失败：' + s.error) : null];
        return embedded
          ? h('div', { className: 'gf-root gf-col gf-embed' }, inner)
          : h('div', { className: 'gf-root gf-page' }, h('div', { className: 'gf-inner' }, inner));
      }

      // ---- 设置页：模型勾选（从 DSH 模型目录实时读取） -------------------------
      function ModelsField(props) {
        const m = useModels();
        const models = props.models;
        const checkedSet = {};
        (Array.isArray(models) ? models : []).forEach(function (k) { checkedSet[k] = true; });
        const data = m.data;
        const groups = (data && Array.isArray(data.groups)) ? data.groups : [];
        const failures = (data && Array.isArray(data.failures)) ? data.failures : [];
        const allKeys = [];
        groups.forEach(function (g) { (g.models || []).forEach(function (x) { allKeys.push(modelKey(g.id, x.id)); }); });
        function toggle(key, g) {
          const cur = Array.isArray(models) ? models.slice() : [];
          const wc = logic.providerWildcard(g.id);
          const wild = cur.indexOf(wc) >= 0;
          if (wild) {
            const rest = cur.filter(function (k) { return k !== wc; });
            const keys = (g.models || []).map(function (x) { return modelKey(g.id, x.id); }).filter(function (k) { return k !== key; });
            props.onChange(rest.concat(keys));
            return;
          }
          const next = cur.indexOf(key) >= 0 ? cur.filter(function (k) { return k !== key; }) : cur.concat([key]);
          props.onChange(next);
        }
        function toggleGroup(g) {
          const keys = (g.models || []).map(function (x) { return modelKey(g.id, x.id); });
          props.onChange(logic.nextModelsAfterGroupToggle(models, g.id, keys));
        }
        if (m.loading && !data) return h('div', { className: 'gf-empty' }, '读取模型目录中…');
        return h('div', { className: 'gf-models' },
          groups.length === 0 ? h('div', { className: 'gf-empty' }, '没有读到模型目录') : null,
          groups.map(function (g) {
            const wc = logic.providerWildcard(g.id);
            const wild = !!checkedSet[wc];
            return h('div', { className: 'gf-mgroup', key: g.id },
              h('div', { className: 'gf-between' },
                h('div', { className: 'gf-mgroup-name' }, g.name, g.name !== g.id ? h('span', { className: 'gf-mono', style: { marginLeft: 6 } }, g.id) : null),
                h('label', { className: 'gf-check gf-mcheck', title: '整个提供方通配：以后新增的模型也自动参与' },
                  h('input', { type: 'checkbox', checked: wild, onChange: function () { toggleGroup(g); } }),
                  h('span', null, '整组通配'),
                  h('span', { className: 'gf-mono' }, wc))),
              h('div', { className: 'gf-models-row' },
                (g.models || []).map(function (x) {
                  const key = modelKey(g.id, x.id);
                  return h('label', { className: 'gf-check gf-mcheck', key: key, title: key },
                    h('input', { type: 'checkbox', checked: wild || !!checkedSet[key], onChange: function () { toggle(key, g); } }),
                    h('span', null, x.name),
                    x.name !== x.id ? h('span', { className: 'gf-mono' }, x.id) : null);
                })));
          }),
          failures.length > 0 ? h('div', { className: 'gf-sub' }, '以下提供方读取失败：' + failures.map(function (f) { return f.name + '（' + f.message + '）'; }).join('；')) : null,
          h('div', { className: 'gf-row', style: { marginTop: 6 } },
            h('button', { className: 'gf-btn gf-btn-sm', onClick: function () { props.onChange(allKeys.slice()); } }, '全选'),
            h('button', { className: 'gf-btn gf-btn-sm', onClick: function () { props.onChange([]); } }, '清空'),
            h('button', { className: 'gf-btn gf-btn-sm gf-btn-ghost', onClick: function () { loadModels(true); } }, m.loading ? '刷新中…' : '刷新'),
            m.error ? h('span', { className: 'gf-error' }, '刷新失败：' + m.error) : null));
      }

      // ---- 输入区：峰谷守卫胶囊（conversation.input.overlay，悬浮在输入卡片右上角上方） ----
      function ComposerCapsule(props) {
        const s = useSnap();
        const actions = useActions();
        const [open, setOpen] = useState(false);
        const wrapRef = useRef(null);
        const topRef = useRef(null);
        const btnRef = useRef(null);
        const sid = props && props.sessionId;
        const snap = s.snap;
        useEffect(function () {
          if (!open) return undefined;
          const onDoc = function (e) { if (wrapRef.current && !wrapRef.current.contains(e.target)) setOpen(false); };
          const onKey = function (e) {
            if (e.key === 'Escape') { setOpen(false); if (btnRef.current && btnRef.current.focus) btnRef.current.focus(); return; }
            if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Home' && e.key !== 'End') return;
            const box = wrapRef.current;
            if (!box) return;
            const items = Array.prototype.slice.call(box.querySelectorAll('.gf-cap-item:not(:disabled)'));
            if (items.length === 0) return;
            const idx = items.indexOf(document.activeElement);
            let next = 0;
            if (e.key === 'ArrowDown') next = idx < 0 ? 0 : (idx + 1) % items.length;
            else if (e.key === 'ArrowUp') next = idx < 0 ? items.length - 1 : (idx - 1 + items.length) % items.length;
            else if (e.key === 'End') next = items.length - 1;
            e.preventDefault();
            if (items[next] && items[next].focus) items[next].focus();
          };
          document.addEventListener('mousedown', onDoc, true);
          document.addEventListener('keydown', onKey);
          return function () { document.removeEventListener('mousedown', onDoc, true); document.removeEventListener('keydown', onKey); };
        }, [open]);
        useEffect(function () {
          if (!open || !wrapRef.current) return;
          const first = wrapRef.current.querySelector('.gf-cap-item:not(:disabled)');
          if (first && first.focus) first.focus();
        }, [open]);
        // 悬浮簇默认贴卡片上沿上方 4px；卡片上方还有 dock 行（统计/计费）时量出它的位置再让上去
        useEffect(function () {
          const el = topRef.current;
          if (!el || typeof window === 'undefined' || !el.closest) return undefined;
          const collectAbove = function (card, cr) {
            const tops = [];
            try {
              const seat = card.parentElement || card.parentNode;
              if (!seat || !seat.querySelectorAll) return tops;
              const nodes = seat.querySelectorAll('*');
              const limit = Math.min(nodes.length, 800);
              for (let i = 0; i < limit; i++) {
                const k = nodes[i];
                if (k === el || (k.contains && k.contains(el)) || (el.contains && el.contains(k))) continue;
                const r = k.getBoundingClientRect();
                // 只要卡片上方 240px 内、像一行文字（高度 <= 48）的可见元素
                if (r.height > 0 && r.height <= 48 && r.width > 0 && r.bottom <= cr.top + 2 && r.top >= cr.top - 240) tops.push(r.top);
              }
            } catch (e) { /* 量不到就忽略 */ }
            return tops;
          };
          const place = function () {
            try {
              const card = el.closest('[data-composer-card]');
              if (!card) return;
              const cr = card.getBoundingClientRect();
              const off = logic.topbarOffsetOf(cr, collectAbove(card, cr));
              el.style.bottom = off + 'px';
            } catch (e) { /* 量不到就保持默认位置 */ }
          };
          place();
          const t1 = setTimeout(place, 250);
          const t2 = setTimeout(place, 1200);
          window.addEventListener('resize', place);
          let ro = null;
          try {
            if (typeof ResizeObserver === 'function') {
              const card = el.closest('[data-composer-card]');
              if (card) {
                ro = new ResizeObserver(place);
                let n = card;
                for (let d = 0; d < 4 && n; d++) { ro.observe(n); n = n.parentElement; }
              }
            }
          } catch (e) { /* 忽略 */ }
          return function () { clearTimeout(t1); clearTimeout(t2); window.removeEventListener('resize', place); if (ro) ro.disconnect(); };
        }, [sid, snap !== null]);
        if (!snap || !sid) return null;
        const cs = logic.capsuleStateOf(snap, sid);
        const tone = cs.tone || 'info';
        const text = cs.text;
        const held = cs.held;
        const exempt = cs.exempt;
        const busy = actions.busy !== '';
        const peakEnd = cs.peakEnd;
        const run = function (label, path, body) { setOpen(false); if (btnRef.current && btnRef.current.focus) btnRef.current.focus(); actions.run(label, path, body); };
        const groups = [];
        if (snap.enabled) {
          if (!exempt) {
            groups.push({ key: 'release', title: '放行本会话', items: [
              { key: 'w', label: '放行到闲时' + (peakEnd ? '（到 ' + peakEnd + '）' : ''), run: function () { run('release', '/release', { sessionId: sid, mode: 'window' }); } },
              { key: 't', label: '放行到下次高峰前', run: function () { run('release', '/release', { sessionId: sid, mode: 'today' }); } },
              { key: 'a', label: '永久放行', run: function () { run('release', '/release', { sessionId: sid, mode: 'always' }); } },
            ] });
          }
          if (exempt) {
            const items = [];
            if (logic.reviewVisibleOf({ exemptAlways: cs.exemptAlways, exemptReviewDue: cs.reviewDue })) items.push({ key: 'rv', label: '复核永久放行', run: function () { run('review', '/review', { sessionId: sid }); } });
            items.push({ key: 'r', label: '撤销放行', run: function () { run('revoke', '/revoke', { sessionId: sid }); } });
            groups.push({ key: 'exempt', title: '本会话已放行', items: items });
          }
          if (held > 0) groups.push({ key: 'held', title: '暂存消息', items: [
            { key: 'merged', label: held > 1 ? '合并放行暂存（' + held + ' 条）' : '放行暂存（1 条）', run: function () { run('merged', '/release-merged', { sessionId: sid }); } },
          ] });
          groups.push({ key: 'maint', title: '维护', items: [
            { key: 'wrap', label: '立即收尾运行中会话', run: function () { run('wrap', '/wrap-now', {}); } },
          ] });
        } else {
          groups.push({ key: 'off', title: '', items: [{ key: 'off', label: '未启用，在侧栏「高峰守卫 → 设置」打开', disabled: true }] });
        }
        const menu = [];
        groups.forEach(function (g, gi) {
          if (gi > 0) menu.push(h('div', { key: 'sep' + gi, className: 'gf-cap-sep', role: 'separator' }));
          if (g.title) menu.push(h('div', { key: 't' + gi, className: 'gf-cap-group' }, g.title));
          g.items.forEach(function (it) {
            menu.push(h('button', { key: it.key, type: 'button', role: 'menuitem', tabIndex: -1, className: 'gf-cap-item', disabled: busy || !!it.disabled, onClick: it.run }, it.label));
          });
        });
        return h('div', { className: 'gf-topbar', ref: topRef },
          h(ComposerBanner, props),
          h('span', { className: 'gf-cap-wrap', ref: wrapRef },
            h('button', {
              ref: btnRef,
              type: 'button',
              className: 'gf-cap',
              title: s.error ? '状态刷新失败：' + s.error : nextText(snap),
              'aria-haspopup': 'menu',
              'aria-expanded': open ? 'true' : 'false',
              onClick: function () { setOpen(!open); },
            },
              h('span', { className: 'gf-dot ' + logic.toneOf(tone), 'aria-hidden': 'true' }),
              h('span', null, text)),
            open ? h('div', { className: 'gf-cap-menu', role: 'menu', 'aria-label': '高峰守卫操作' },
              menu,
              s.error ? h('div', { className: 'gf-cap-note gf-error' }, '状态刷新失败：' + s.error) : null,
              actions.error ? h('div', { className: 'gf-cap-note gf-error' }, actions.error) : null) : null));
      }

      // ---- 输入区：高峰暂停横幅（conversation.input.overlay 悬浮簇左侧） ---------
      function ComposerBanner(props) {
        const s = useSnap();
        const actions = useActions();
        const sid = props && props.sessionId;
        const snap = s.snap;
        if (!snap || !sid || !snap.enabled) return null;
        const bs = logic.bannerStateOf(snap, sid);
        if (!bs) return null;
        return h('div', { className: 'gf-banner' + (bs.paused ? '' : ' is-held'), role: 'status', 'aria-live': 'polite' },
          h('span', { className: 'gf-banner-ico' }, bs.paused ? h(IcoPause) : h(IcoClock)),
          h('span', { className: 'gf-banner-text', title: bs.text }, bs.text),
          h('button', {
            type: 'button',
            className: 'gf-btn gf-btn-primary gf-btn-sm',
            disabled: actions.busy !== '',
            onClick: function () { actions.run('release', '/release', { sessionId: sid, mode: 'window' }); },
          }, actions.busy === 'release' ? '放行中…' : bs.actionLabel));
      }

      // ---- 图标 --------------------------------------------------------------
      function GuardIcon() {
        return h('svg', { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
          h('circle', { cx: 12, cy: 12, r: 9 }),
          h('path', { d: 'M12 7v5l3 2' }));
      }

      // ---- 入口 --------------------------------------------------------------
      function apply(ctx) {
        ctx.effect(function () {
          const id = 'dsh-gaofeng-guard-styles';
          if (document.getElementById(id) === null) {
            const style = document.createElement('style');
            style.id = id;
            style.textContent = CSS;
            document.head.appendChild(style);
          }
          return function () {
            const el = document.getElementById(id);
            if (el !== null && el.parentNode !== null) el.parentNode.removeChild(el);
          };
        }, 'dsh-gaofeng-guard: styles');

        ctx.slots.inject('conversation.session.header.actions', function () {
          return ctx.slots.register({ name: 'conversation.session.header.actions', id: 'gaofeng-guard-status', order: 0 }, function (props) {
            return h(Boundary, null, h(HeaderStatus, props));
          });
        });
        ctx.slots.inject('sidebar.panellist', function () {
          return ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 30, label: function () { return '高峰守卫'; } }, GuardIcon);
        });
        ctx.slots.inject('main', function () {
          return ctx.slots.register({ name: 'main', key: PANEL_ID }, function () {
            return h(Boundary, null, h(Panel));
          });
        });
        ctx.slots.inject('conversation.input.overlay', function () {
          return ctx.slots.register({ name: 'conversation.input.overlay', id: 'gaofeng-guard', order: 5 }, function (props) {
            return h(Boundary, null, h(ComposerCapsule, props));
          });
        });
      }

      return {
        name: PANEL_ID,
        inject: ['slots'],
        apply: apply,
        __logic: logic,
      };
    },
  });
})();
