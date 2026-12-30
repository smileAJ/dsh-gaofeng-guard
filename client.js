/* DSH-高峰守卫 · Client 侧（手写 __ModuleLoader__ bundle，无需构建工具）
 *  - conversation.session.header.actions  会话头部状态：本会话是否被高峰冻结（已放行的会话不显示）
 *  - conversation.input.overlay   输入卡片右上角上方：高峰横幅 + 状态胶囊（放行菜单）
 *  - sidebar.panellist + main   高峰守卫面板：暂存列表、会话放行/撤销
 *  - settings.section   设置页「高峰守卫」：时段、提前量、自动放行、模型范围、模拟、文案
 */
(function () {
  window.__ModuleLoader__.load({
    id: '@local/dsh-gaofeng-guard',
    factory(require) {
      const React = require('react');
      const h = React.createElement;
      const { useState, useEffect, useCallback, useMemo, useRef } = React;

      const API = '/api/gaofeng-guard';
      const PANEL_ID = 'gaofeng-guard';
      const PHASE_TEXT = { open: '闲时', warn: '临近高峰', gaofeng: '高峰' };
      const PHASE_COLOR = { open: '#16a34a', warn: '#d97706', gaofeng: '#dc2626' };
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
        const color = PHASE_COLOR[snap.phase] || '#64748b';
        return h('span', { className: 'gf-badge', style: { '--gf-color': color } },
          h('span', { className: 'gf-dot', style: { background: color } }),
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
            return { color: '#dc2626', text: '高峰冻结中' + (held > 0 ? ' · 暂存 ' + held + ' 条' : '') };
          }
          if (phase === 'warn') {
            if (exempt) return null;
            return { color: '#d97706', text: '临近高峰 · ' + nextText(snap) };
          }
          if (held > 0) return { color: '#dc2626', text: '待放行 ' + held + ' 条' };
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
          let color = '#64748b';
          let text = '峰谷守卫';
          if (!snap.enabled) text = '峰谷守卫 · 停用';
          else if (phase === 'warn') { color = '#d97706'; text = '距高峰 ' + (snap.minutesToNext == null ? '' : snap.minutesToNext + ' 分钟'); }
          else if (phase === 'gaofeng') {
            if (exemptAlways) { color = '#16a34a'; text = reviewDue ? '已永久放行 · 待复核' : '已永久放行'; }
            else if (exempt) { color = '#16a34a'; text = '已放行 · 到 ' + fmtHM(exemptUntil || snap.peakEndAt); }
            else { color = '#dc2626'; text = held > 0 ? '高峰暂存 ' + held : '高峰 · 已拦'; }
          } else text = '峰谷守卫 · 闲时';
          return {
            color: color, text: text, held: held, exempt: exempt, exemptAlways: exemptAlways, exemptUntil: exemptUntil,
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
            case 'config': return '更新配置';
            case 'error': return '出错（' + (e.where || '') + '）：' + (e.message || '');
            default: return String(e.type || '');
          }
        },
      };

      // ---- 样式 --------------------------------------------------------------
      const CSS = `
.gf-root{color:var(--dsw-alias-label-primary,#1f2329);font-size:13px;line-height:1.5}
.gf-page{height:100%;overflow:auto;background:var(--dsw-alias-bg-layer-1,#fff)}
.gf-inner{max-width:860px;margin:0 auto;padding:28px 24px 64px;display:flex;flex-direction:column;gap:16px}
.gf-card{border:1px solid rgba(128,128,128,.22);border-radius:12px;background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.04));padding:14px 16px}
.gf-title{font-size:18px;font-weight:650;margin:0}
.gf-sub{color:var(--dsw-alias-label-secondary,#5c6675);font-size:12px}
.gf-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.gf-between{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}
.gf-badge{display:inline-flex;align-items:center;gap:6px;padding:2px 10px;border-radius:999px;border:1px solid var(--gf-color,#64748b);color:var(--gf-color,#64748b);font-weight:600;font-size:12px;white-space:nowrap}
.gf-dot{width:8px;height:8px;border-radius:50%;display:inline-block;flex:none}
.gf-tag{display:inline-block;padding:1px 8px;border-radius:999px;font-size:11px;background:rgba(128,128,128,.14);color:var(--dsw-alias-label-secondary,#5c6675);white-space:nowrap}
.gf-tag.is-held{background:rgba(220,38,38,.12);color:#dc2626}
.gf-tag.is-ok{background:rgba(22,163,74,.12);color:#16a34a}
.gf-tag.is-warn{background:rgba(217,119,6,.14);color:#b45309}
.gf-btn{appearance:none;border:1px solid rgba(128,128,128,.35);background:transparent;color:inherit;border-radius:8px;padding:5px 12px;font-size:12px;cursor:pointer;white-space:nowrap}
.gf-btn:hover{border-color:rgba(128,128,128,.6)}
.gf-btn:disabled{opacity:.5;cursor:default}
.gf-btn-primary{background:#2563eb;border-color:#2563eb;color:#fff}
.gf-btn-primary:hover{background:#1d4ed8;border-color:#1d4ed8}
.gf-btn-danger{color:#dc2626;border-color:rgba(220,38,38,.45)}
.gf-btn-sm{padding:2px 9px;font-size:11px}
.gf-header-status{display:inline-flex;align-items:center;gap:5px;font-size:12px;line-height:20px;color:var(--dsw-alias-label-secondary,#5c6675);white-space:nowrap}
.gf-plan{border:1px solid rgba(128,128,128,.18);border-radius:10px;padding:8px 10px;display:flex;flex-direction:column;gap:4px}
.gf-plan-text{white-space:pre-wrap;word-break:break-word;font-size:12px;color:var(--dsw-alias-label-primary,#1f2329);max-height:72px;overflow:hidden}
.gf-session{border:1px solid rgba(128,128,128,.18);border-radius:10px;padding:8px 10px;display:flex;flex-direction:column;gap:6px}
.gf-name{font-weight:600;font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:420px}
.gf-empty{color:var(--dsw-alias-label-tertiary,#8a94a3);font-size:12px;padding:6px 0}
.gf-error{color:#dc2626;font-size:12px}
.gf-ok{color:#16a34a;font-size:12px}
.gf-field{display:flex;flex-direction:column;gap:4px;min-width:180px}
.gf-label{font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary,#5c6675)}
.gf-input{width:100%;box-sizing:border-box;border:1px solid rgba(128,128,128,.35);border-radius:8px;padding:5px 8px;font-size:12px;background:var(--dsw-alias-bg-layer-1,#fff);color:inherit;font-family:inherit}
textarea.gf-input{min-height:64px;resize:vertical;line-height:1.45}
.gf-check{display:inline-flex;align-items:center;gap:6px;font-size:12px;cursor:pointer;user-select:none}
.gf-window{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:6px 0;border-bottom:1px dashed rgba(128,128,128,.2)}
.gf-window:last-child{border-bottom:none}
.gf-day{display:inline-flex;align-items:center;gap:3px;font-size:12px;cursor:pointer}
.gf-mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;color:var(--dsw-alias-label-tertiary,#8a94a3)}
.gf-section-title{font-size:13px;font-weight:650;margin:0 0 8px}
.gf-split{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:12px}
details.gf-adv>summary{cursor:pointer;font-size:12px;color:var(--dsw-alias-label-secondary,#5c6675);font-weight:600}
.gf-models{display:flex;flex-direction:column;gap:8px;margin-top:6px}
.gf-mgroup{border:1px solid rgba(128,128,128,.18);border-radius:10px;padding:8px 10px}
.gf-mgroup-name{font-size:12px;font-weight:650;margin-bottom:6px}
.gf-models-row{display:flex;flex-wrap:wrap;gap:6px 14px}
.gf-mcheck{display:inline-flex;align-items:center;gap:5px;font-size:12px;cursor:pointer;user-select:none}
.gf-topbar{position:absolute;right:0;bottom:4px;z-index:40;display:flex;align-items:center;gap:8px;max-width:calc(100% - 24px)}
.gf-cap-wrap{position:relative;display:inline-flex;align-items:center;flex:none}
.gf-cap{display:inline-flex;align-items:center;gap:5px;padding:1px 8px;border-radius:999px;border:1px solid rgba(128,128,128,.28);background:transparent;color:var(--dsw-alias-label-secondary,#5c6675);font-size:11px;line-height:18px;cursor:pointer;white-space:nowrap}
.gf-cap:hover{border-color:rgba(128,128,128,.55);color:var(--dsw-alias-label-primary,#1f2329)}
.gf-cap-menu{position:absolute;bottom:calc(100% + 6px);right:0;z-index:90;min-width:200px;padding:4px;border-radius:10px;border:1px solid rgba(128,128,128,.3);background:var(--dsw-alias-bg-layer-2,#fff);box-shadow:0 6px 24px rgba(0,0,0,.18);display:flex;flex-direction:column;gap:2px}
.gf-cap-item{appearance:none;border:none;background:transparent;color:inherit;text-align:left;padding:5px 8px;border-radius:6px;font-size:12px;cursor:pointer;white-space:nowrap}
.gf-cap-item:hover{background:rgba(128,128,128,.14)}
.gf-cap-item:disabled{opacity:.45;cursor:default}
.gf-cap-note{padding:4px 8px;font-size:11px;color:var(--dsw-alias-label-tertiary,#8a94a3);white-space:normal;max-width:240px}
.gf-banner{display:flex;align-items:center;gap:8px;padding:2px 8px;border-radius:999px;border:1px solid rgba(220,38,38,.35);background:rgba(220,38,38,.07);font-size:11px;line-height:18px;color:var(--dsw-alias-label-primary,#1f2329);flex:0 1 auto;min-width:0;white-space:nowrap}
.gf-banner-text{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis}
.gf-today{margin-top:10px;padding-top:8px;border-top:1px dashed rgba(128,128,128,.22)}
.gf-today-grid{display:flex;flex-wrap:wrap;gap:6px;margin-top:6px}
.gf-today-cell{display:inline-flex;align-items:baseline;gap:4px;padding:2px 9px;border-radius:8px;border:1px solid rgba(128,128,128,.2);font-size:11px;color:var(--dsw-alias-label-tertiary,#8a94a3)}
.gf-today-cell.is-on{border-color:rgba(37,99,235,.45);color:var(--dsw-alias-label-primary,#1f2329)}
.gf-today-num{font-weight:650;font-size:13px}
.gf-today-label{font-size:11px}
.gf-group{border:1px solid rgba(128,128,128,.2);border-radius:10px;padding:8px 10px;margin-top:8px}
.gf-log{display:flex;gap:8px;align-items:baseline;padding:3px 0;font-size:12px;border-bottom:1px dashed rgba(128,128,128,.14)}
.gf-log:last-child{border-bottom:none}
.gf-log-text{flex:1;min-width:0;word-break:break-word}
.gf-adv-row{display:flex;flex-direction:column;gap:4px;margin-top:8px}
.gf-lead-row{gap:6px;align-items:center;flex-wrap:wrap}
.gf-lead-input{width:92px;padding:2px 6px;font-size:12px;height:24px}
`;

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
        return h('span', { className: 'gf-header-status', title: s.error || nextText(snap) },
          h('span', { className: 'gf-dot', style: { background: st.color } }),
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
        return h('div', { className: 'gf-session' },
          h('div', { className: 'gf-between' },
            h('div', { className: 'gf-row', style: { minWidth: 0 } },
              h('span', { className: 'gf-name', title: name }, name),
              tags),
            h('div', { className: 'gf-row' }, buttons)),
          h('div', { className: 'gf-row gf-lead-row' },
            h('span', { className: 'gf-sub' }, '提前收尾'),
            h('input', {
              className: 'gf-input gf-lead-input',
              type: 'number',
              min: 0,
              max: 180,
              placeholder: '跟随全局',
              value: lead,
              title: '这个会话单独提前多少分钟发收尾指令；留空 = 跟随全局',
              onChange: function (e) { setLead(e.target.value); },
              onKeyDown: function (e) { if (e.key === 'Enter') applyLead(); },
            }),
            h('span', { className: 'gf-sub' }, '分钟'),
            h('button', { className: 'gf-btn gf-btn-sm', disabled: busy, onClick: applyLead }, '设置'),
            row.leadMinutes != null
              ? h('button', { className: 'gf-btn gf-btn-sm', disabled: busy, onClick: function () { actions.run('lead:' + row.sessionId, '/session-lead', { sessionId: row.sessionId, minutes: null }); } }, '跟随全局')
              : null));
      }

      // ---- 面板（main） ------------------------------------------------------
      function Panel() {
        const s = useSnap();
        const actions = useActions();
        const [showAll, setShowAll] = useState(false);
        const snap = s.snap;
        if (!snap) {
          return h('div', { className: 'gf-root gf-page' },
            h('div', { className: 'gf-inner' },
              h('p', { className: 'gf-title' }, '高峰守卫'),
              s.error ? h('div', { className: 'gf-error' }, '读取状态失败：' + s.error) : h('div', { className: 'gf-empty' }, '读取状态中…')));
        }
        const busy = actions.busy !== '';
        const heldPlans = snap.plans.filter(function (p) { return p.status === 'held'; });
        const donePlans = snap.plans.filter(function (p) { return p.status !== 'held'; });
        const plansShown = showAll ? snap.plans.slice(0, 120) : snap.plans.slice(0, 20);
        const groups = logic.heldGroupsOf(snap);
        const reviewRows = snap.sessions.filter(function (r) { return r.exemptReviewDue; });
        const today = logic.todaySummaryOf(snap);
        const logs = (Array.isArray(snap.recentLogs) ? snap.recentLogs : []).slice(-15).reverse();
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
            snap.holidayWarning ? h('div', { className: 'gf-card', style: { borderColor: 'rgba(217,119,6,.5)' } },
              h('div', { className: 'gf-row' },
                h('span', { className: 'gf-tag is-warn' }, '节假日提醒'),
                h('span', { style: { fontSize: 12 } }, snap.holidayWarning),
                h('button', { className: 'gf-btn gf-btn-sm', disabled: actions.busy !== '', onClick: function () { actions.run('holidays-sync', '/holidays-sync', {}); } }, '自动获取节假日表'))) : null,
            h('div', { className: 'gf-card' },
              h('div', { className: 'gf-between' },
                h('div', null,
                  h('div', { className: 'gf-label' }, '当前状态'),
                  h('div', { style: { fontWeight: 600, marginTop: 2 } }, nextText(snap)),
                  h('div', { className: 'gf-sub' }, '暂存 ' + snap.counts.held + ' 条 · 会话 ' + snap.counts.sessions + ' 个 · 已放行 ' + snap.counts.exempt + ' 个')),
                h('div', { className: 'gf-row' },
                  h('button', {
                    className: 'gf-btn gf-btn-primary',
                    disabled: busy || snap.counts.held === 0,
                    onClick: function () { actions.run('all', '/release-all', {}); },
                  }, '全部放行'),
                  h('button', {
                    className: 'gf-btn',
                    disabled: busy,
                    title: '立刻给运行中的会话发收尾指令',
                    onClick: function () { actions.run('wrap', '/wrap-now', {}); },
                  }, '立即收尾'))),
              h('div', { className: 'gf-today' },
                h('div', { className: 'gf-label' }, '今日（' + (snap.today && snap.today.day ? snap.today.day : '—') + '）'),
                h('div', { className: 'gf-today-grid' },
                  today.map(function (t) {
                    return h('div', { key: t.key, className: 'gf-today-cell' + (t.value > 0 ? ' is-on' : '') },
                      h('span', { className: 'gf-today-num' }, String(t.value)),
                      h('span', { className: 'gf-today-label' }, t.label));
                  }))),
              s.error ? h('div', { className: 'gf-error', style: { marginTop: 6 } }, '状态刷新失败：' + s.error) : null,
              actions.error ? h('div', { className: 'gf-error', style: { marginTop: 6 } }, '操作失败：' + actions.error) : null),

            reviewRows.length > 0 ? h('div', { className: 'gf-card', style: { borderColor: 'rgba(217,119,6,.5)' } },
              h('p', { className: 'gf-section-title' }, '永久放行待复核（' + reviewRows.length + '）'),
              h('div', { className: 'gf-sub', style: { marginBottom: 6 } }, '这些会话已永久放行超过 ' + (snap.config && snap.config.alwaysReviewDays != null ? snap.config.alwaysReviewDays : 7) + ' 天，请确认还要不要继续放行。'),
              reviewRows.map(function (row) {
                const name = row.title || ('（未命名会话 ' + String(row.sessionId).slice(0, 12) + '）');
                return h('div', { key: row.sessionId, className: 'gf-plan', style: { marginTop: 8 } },
                  h('div', { className: 'gf-between' },
                    h('div', { className: 'gf-row' },
                      h('span', { className: 'gf-name', title: name }, name),
                      h('span', { className: 'gf-tag is-warn' }, '已放行 ' + durationText(snap.now - (row.exemptSetAt || snap.now)))),
                    h('div', { className: 'gf-row' },
                      h('button', { className: 'gf-btn gf-btn-primary gf-btn-sm', disabled: busy, onClick: function () { actions.run('review:' + row.sessionId, '/review', { sessionId: row.sessionId }); } }, '复核（重新计时）'),
                      h('button', { className: 'gf-btn gf-btn-sm', disabled: busy, onClick: function () { actions.run('revoke:' + row.sessionId, '/revoke', { sessionId: row.sessionId }); } }, '撤销放行'))));
              })) : null,

            h('div', { className: 'gf-card' },
              h('div', { className: 'gf-between' },
                h('p', { className: 'gf-section-title' }, '暂存消息（' + heldPlans.length + '）'),
                h('span', { className: 'gf-sub' }, '按会话分组；「放行此条并继续」只放这一条并在本高峰内放行该会话；多条「合并放行」合成 1 条送达')),
              heldPlans.length === 0
                ? h('div', { className: 'gf-empty' }, '当前没有暂存的消息')
                : groups.map(function (g) {
                    const gname = g.sessionTitle || ('会话 ' + String(g.sessionId).slice(0, 12));
                    return h('div', { key: g.sessionId, className: 'gf-group' },
                      h('div', { className: 'gf-between' },
                        h('div', { className: 'gf-row' },
                          h('span', { className: 'gf-name', title: gname }, gname),
                          h('span', { className: 'gf-tag is-held' }, '暂存 ' + g.plans.length + ' 条')),
                        g.plans.length > 1 ? h('button', {
                          className: 'gf-btn gf-btn-primary gf-btn-sm',
                          disabled: busy,
                          title: '把这个会话暂存的消息合并成 1 条送达，并在本高峰内放行该会话',
                          onClick: function () { actions.run('merged:' + g.sessionId, '/release-merged', { sessionId: g.sessionId }); },
                        }, '合并放行（' + g.plans.length + ' 条）') : null),
                      g.plans.map(function (p) {
                        return h('div', { className: 'gf-plan', key: p.itemId, style: { marginTop: 8 } },
                          h('div', { className: 'gf-between' },
                            h('div', { className: 'gf-row' },
                              h('span', { className: 'gf-tag is-held' }, p.kind === 'steer' ? '追问' : '新消息'),
                              h('span', { className: 'gf-mono' }, fmtDate(p.heldAt) + ' ' + fmtClock(p.heldAt))),
                            h('div', { className: 'gf-row' },
                              h('button', {
                                className: 'gf-btn gf-btn-primary gf-btn-sm',
                                disabled: busy,
                                title: '只放这一条，并在本高峰内放行这个会话（不发继续指令）',
                                onClick: function () { actions.run('cont:' + p.itemId, '/release-item', { itemId: p.itemId, andContinue: true }); },
                              }, '放行此条并继续'),
                              h('button', {
                                className: 'gf-btn gf-btn-sm',
                                disabled: busy,
                                onClick: function () { actions.run('item:' + p.itemId, '/release-item', { itemId: p.itemId }); },
                              }, '放行此条'),
                              h('button', {
                                className: 'gf-btn gf-btn-danger gf-btn-sm',
                                disabled: busy,
                                onClick: function () { actions.run('rm:' + p.itemId, '/remove-item', { itemId: p.itemId }); },
                              }, '移除'))),
                          h('div', { className: 'gf-plan-text' }, p.text || '（空消息）'),
                          p.note ? h('div', { className: 'gf-error' }, p.note) : null);
                      }));
                  })),

            h('div', { className: 'gf-card' },
              h('div', { className: 'gf-between' },
                h('p', { className: 'gf-section-title' }, '最近操作'),
                h('span', { className: 'gf-sub' }, '最近 15 条')),
              logs.length === 0
                ? h('div', { className: 'gf-empty' }, '还没有操作记录')
                : logs.map(function (e, i) {
                    return h('div', { key: i, className: 'gf-log' },
                      h('span', { className: 'gf-mono' }, fmtHM(e.at) + ' ' + (e.at ? pad2(new Date(e.at).getSeconds()) : '')),
                      h('span', { className: 'gf-log-text' }, logic.logTextOf(e)));
                  })),

            h('div', { className: 'gf-card' },
              h('p', { className: 'gf-section-title' }, '会话（' + snap.sessions.length + '）'),
              snap.sessions.length === 0
                ? h('div', { className: 'gf-empty' }, '没有可见会话')
                : snap.sessions.map(function (row) {
                    return h(SessionRow, { key: row.sessionId, row: row, actions: actions });
                  })),

            donePlans.length > 0 ? h('div', { className: 'gf-card' },
              h('div', { className: 'gf-between' },
                h('p', { className: 'gf-section-title' }, '历史记录（' + snap.plans.length + '）'),
                snap.plans.length > 20 ? h('button', { className: 'gf-btn gf-btn-sm', onClick: function () { setShowAll(!showAll); } }, showAll ? '收起' : '显示全部') : null),
              plansShown.filter(function (p) { return p.status !== 'held'; }).map(function (p) {
                return h('div', { className: 'gf-plan', key: p.itemId, style: { marginTop: 8 } },
                  h('div', { className: 'gf-between' },
                    h('div', { className: 'gf-row' },
                      h('span', { className: 'gf-name', title: p.sessionTitle || p.sessionId }, p.sessionTitle || ('会话 ' + String(p.sessionId).slice(0, 12))),
                      p.status === 'released' ? h('span', { className: 'gf-tag is-ok' }, '已放行 ' + fmtClock(p.releasedAt)) : null,
                      p.status === 'removed' ? h('span', { className: 'gf-tag' }, '已移除 ' + fmtClock(p.removedAt)) : null,
                      p.status === 'failed' ? h('span', { className: 'gf-tag is-held' }, '入队失败') : null,
                      p.reason ? h('span', { className: 'gf-tag' }, p.reason) : null,
                      h('span', { className: 'gf-mono' }, fmtDate(p.heldAt) + ' ' + fmtClock(p.heldAt))),
                    null),
                  h('div', { className: 'gf-plan-text' }, p.text || '（空消息）'));
              })) : null,

            h('div', { className: 'gf-sub' }, '时段、提前量、自动放行、模拟开关在「设置 → 高峰守卫」里改。')));
      }

      // ---- 设置页（settings.section） -----------------------------------------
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

      function SettingsSection() {
        const s = useSnap();
        const actions = useActions();
        const [draft, setDraft] = useState(null);
        const [saved, setSaved] = useState('');
        const snap = s.snap;

        useEffect(function () {
          if (snap && draft === null) setDraft(defaultDraft(snap));
        }, [snap, draft]);

        if (!snap) {
          return h('div', { className: 'gf-root gf-page' },
            h('div', { className: 'gf-inner' }, s.error ? h('div', { className: 'gf-error' }, '读取状态失败：' + s.error) : h('div', { className: 'gf-empty' }, '读取配置中…')));
        }
        if (draft === null) return h('div', { className: 'gf-root gf-page' }, h('div', { className: 'gf-inner' }, '读取配置中…'));

        function patch(p) { setDraft(Object.assign({}, draft, p)); setSaved(''); }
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
          try {
            const data = await api('/config', buildConfig());
            store.snap = data;
            emit();
            setSaved('已保存 ' + fmtClock(Date.now()) + (data && data.holidayFileError ? '；' + data.holidayFileError : ''));
          } catch (e) {
            actions.error = errText(e);
            setSaved('');
          }
        }
        async function simulate(value) {
          patch({ simulate: value });
          try {
            const data = await api('/config', Object.assign(buildConfig(), { simulate: value }));
            store.snap = data;
            emit();
            setSaved(value ? '模拟已切换到「' + PHASE_TEXT[value] + '」' : '模拟已关闭');
          } catch (e) {
            setSaved('模拟切换失败：' + errText(e));
          }
        }
        const busy = actions.busy !== '';

        return h('div', { className: 'gf-root gf-page' },
          h('div', { className: 'gf-inner' },
            h('div', { className: 'gf-between' },
              h('div', null,
                h('p', { className: 'gf-title' }, '高峰守卫'),
                h('div', { className: 'gf-sub' }, '控制对话在 DeepSeek 高峰时段暂停、临近高峰收尾、闲时自动放行')),
              h('div', { className: 'gf-row' },
                phaseBadge(snap),
                snap.simulated ? h('span', { className: 'gf-tag is-warn' }, '模拟') : null)),

            h('div', { className: 'gf-card' },
              h('div', { className: 'gf-between' },
                h('div', null,
                  h('div', { className: 'gf-label' }, '当前状态'),
                  h('div', { style: { fontWeight: 600, marginTop: 2 } }, nextText(snap)),
                  h('div', { className: 'gf-sub' }, '暂存 ' + snap.counts.held + ' 条 · 会话 ' + snap.counts.sessions + ' 个 · 已放行 ' + snap.counts.exempt + ' 个')),
                h('div', { className: 'gf-row' },
                  h('button', {
                    className: 'gf-btn gf-btn-primary',
                    disabled: busy || snap.counts.held === 0,
                    onClick: function () { actions.run('all', '/release-all', {}); },
                  }, '全部放行'),
                  h('button', {
                    className: 'gf-btn',
                    disabled: busy,
                    onClick: function () { actions.run('wrap', '/wrap-now', {}); },
                  }, '立即收尾')))),

            h('div', { className: 'gf-card' },
              h('p', { className: 'gf-section-title' }, '开关与时段'),
              h('div', { className: 'gf-row', style: { gap: 18 } },
                h('label', { className: 'gf-check' },
                  h('input', { type: 'checkbox', checked: draft.enabled, onChange: function (e) { patch({ enabled: e.target.checked }); } }),
                  '启用高峰守卫'),
                h('label', { className: 'gf-check' },
                  h('input', { type: 'checkbox', checked: draft.autoResume, onChange: function (e) { patch({ autoResume: e.target.checked }); } }),
                  '闲时自动放行'),
                h('label', { className: 'gf-check' },
                  h('input', { type: 'checkbox', checked: draft.useOfficialHolidays, onChange: function (e) { patch({ useOfficialHolidays: e.target.checked }); } }),
                  logic.holidayLabelOf(snap))),
              h('div', { className: 'gf-split', style: { marginTop: 12 } },
                h('div', { className: 'gf-field' },
                  h('span', { className: 'gf-label' }, '提前收尾（分钟）'),
                  h('input', { className: 'gf-input', type: 'number', min: 0, max: 180, value: draft.leadMinutes, onChange: function (e) { patch({ leadMinutes: e.target.value }); } }),
                  h('span', { className: 'gf-sub' }, '高峰开始前这么多分钟给运行中的会话发收尾指令')),
                h('div', { className: 'gf-field' },
                  h('span', { className: 'gf-label' }, '永久放行复核周期（天，0 = 不提醒）'),
                  h('input', { className: 'gf-input', type: 'number', min: 0, max: 365, value: draft.alwaysReviewDays, onChange: function (e) { patch({ alwaysReviewDays: e.target.value }); } }),
                  h('span', { className: 'gf-sub' }, '永久放行满这么多天后在面板和设置里提醒复核'))),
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
                    : '已勾选 ' + draft.models.length + ' 个模型；只有勾选的模型会被高峰守卫拦截，其余模型不受影响。')),
              h('div', { style: { marginTop: 12 } },
                h('div', { className: 'gf-between' },
                  h('span', { className: 'gf-label' }, '高峰时段（北京时间）'),
                  h('button', { className: 'gf-btn gf-btn-sm', onClick: function () { patch({ windows: draft.windows.concat([{ days: [1, 2, 3, 4, 5], start: '09:00', end: '12:00' }]) }); } }, '+ 添加时段')),
                draft.windows.length === 0 ? h('div', { className: 'gf-empty' }, '没有配置高峰时段：守卫不会拦截') : null,
                draft.windows.map(function (w, i) {
                  return h('div', { className: 'gf-window', key: i },
                    h('input', { className: 'gf-input', type: 'time', style: { width: 110 }, value: w.start, onChange: function (e) { patchWindow(i, { start: e.target.value }); } }),
                    h('span', null, '至'),
                    h('input', { className: 'gf-input', type: 'time', style: { width: 110 }, value: w.end, onChange: function (e) { patchWindow(i, { end: e.target.value }); } }),
                    h('span', { className: 'gf-row', style: { gap: 6 } },
                      WEEKDAYS.map(function (d) {
                        return h('label', { className: 'gf-day', key: d.n },
                          h('input', { type: 'checkbox', checked: w.days.indexOf(d.n) >= 0, onChange: function () { toggleDay(i, d.n); } }),
                          d.label);
                      })),
                    h('button', { className: 'gf-btn gf-btn-danger gf-btn-sm', onClick: function () { patch({ windows: draft.windows.filter(function (_, j) { return j !== i; }) }); } }, '删除'));
                }))),

            h('div', { className: 'gf-card' },
              h('p', { className: 'gf-section-title' }, '模拟与节假日覆盖'),
              h('div', { className: 'gf-row' },
                h('span', { className: 'gf-label' }, '模拟阶段'),
                h('select', { className: 'gf-input', style: { width: 180 }, value: draft.simulate, onChange: function (e) { simulate(e.target.value); } },
                  h('option', { value: '' }, '关闭（按真实时间）'),
                  h('option', { value: 'open' }, '强制闲时'),
                  h('option', { value: 'warn' }, '强制临近高峰'),
                  h('option', { value: 'gaofeng' }, '强制高峰'))),
              h('div', { className: 'gf-sub', style: { marginTop: 4 } }, '模拟只改阶段判定，不改消息内容；用于验收，验收完记得关掉。'),
              h('div', { className: 'gf-split', style: { marginTop: 12 } },
                h('div', { className: 'gf-field' },
                  h('span', { className: 'gf-label' }, '额外节假日（' + draft.holYear + '，YYYY-MM-DD，一行一个）'),
                  h('textarea', { className: 'gf-input', value: draft.extraHolidays, placeholder: '2027-01-01', onChange: function (e) { patch({ extraHolidays: e.target.value }); } })),
                h('div', { className: 'gf-field' },
                  h('span', { className: 'gf-label' }, '调休工作日（' + draft.holYear + '，按周一处理）'),
                  h('textarea', { className: 'gf-input', value: draft.extraWorkdays, placeholder: '2027-02-14', onChange: function (e) { patch({ extraWorkdays: e.target.value }); } }))),
              h('div', { className: 'gf-field', style: { marginTop: 12 } },
                h('span', { className: 'gf-label' }, '外部节假日文件（可选，保存时读取并合并）'),
                h('input', { className: 'gf-input', value: draft.holidayFile, placeholder: '/path/holidays-2027.txt 或 .json', onChange: function (e) { patch({ holidayFile: e.target.value }); } }),
                h('span', { className: 'gf-sub' }, '文本每行「YYYY-MM-DD 休/班」，或 JSON：{"2027":{"holidays":["2027-01-01"],"workdays":["2027-02-14"]}}')),
              h('div', { className: 'gf-field', style: { marginTop: 12 } },
                h('div', { className: 'gf-row' },
                  h('button', { className: 'gf-btn gf-btn-sm', disabled: busy, onClick: function () { actions.run('holidays-sync', '/holidays-sync', {}); } }, '自动获取节假日表'),
                  snap.holidayAutoYears && snap.holidayAutoYears.length ? h('span', { className: 'gf-sub' }, '已自动获取：' + snap.holidayAutoYears.join('、')) : null,
                  snap.holidaySync && snap.holidaySync.at ? h('span', { className: snap.holidaySync.ok ? 'gf-ok' : 'gf-error' }, (snap.holidaySync.ok ? '最近同步 ' : '同步失败 ') + fmtClock(snap.holidaySync.at) + (snap.holidaySync.error ? '：' + snap.holidaySync.error : '')) : null),
                h('span', { className: 'gf-sub' }, '启动时、定时检查时自动从 holiday-cn 获取缺失年份的法定节假日表（含调休）；失败 6 小时后再试，也可点按钮手动获取。'))),
              h('div', { className: 'gf-field', style: { marginTop: 12 } },
                h('span', { className: 'gf-label' }, '当前生效节假日表（内置 < 自动获取 < 手动覆盖）'),
                snap.holidayEffective && snap.holidayEffective.length
                  ? h('div', { className: 'gf-holiday-list' }, snap.holidayEffective.map(function (y) {
                      return h('details', { key: y.year, className: 'gf-adv' },
                        h('summary', null, y.year + ' 年 · 休 ' + y.holidays.length + ' 天 · 班 ' + y.workdays.length + ' 天（' + ({ builtin: '内置', auto: '自动获取', manual: '手动/文件' }[y.source] || y.source) + '）'),
                        h('div', { className: 'gf-sub', style: { whiteSpace: 'pre-wrap', marginTop: 4 } },
                          '休：' + (y.holidays.join('、') || '无') + '\n班：' + (y.workdays.join('、') || '无')));
                    }))
                  : h('div', { className: 'gf-empty' }, '未启用法定节假日表'),
                h('span', { className: 'gf-sub' }, '这是已保存配置合并后的结果；外部节假日文件内容变化时会自动重读并写入日志。')),

            h('div', { className: 'gf-card' },
              h('details', { className: 'gf-adv' },
                h('summary', null, '文案（高级）'),
                h('div', { className: 'gf-field', style: { marginTop: 8 } },
                  h('span', { className: 'gf-label' }, '临近高峰收尾指令（{minutes} 剩余分钟，{time} 高峰开始时刻）'),
                  h('textarea', { className: 'gf-input', value: draft.wrapMessage, onChange: function (e) { patch({ wrapMessage: e.target.value }); } })),
                h('div', { className: 'gf-field', style: { marginTop: 8 } },
                  h('span', { className: 'gf-label' }, '闲时放行指令'),
                  h('textarea', { className: 'gf-input', value: draft.resumeMessage, onChange: function (e) { patch({ resumeMessage: e.target.value }); } })))),

            h('div', { className: 'gf-row' },
              h('button', { className: 'gf-btn gf-btn-primary', disabled: busy, onClick: save }, busy ? '保存中…' : '保存配置'),
              h('button', { className: 'gf-btn', onClick: function () { setDraft(defaultDraft(snap)); setSaved(''); } }, '恢复为已保存的值'),
              saved ? h('span', { className: 'gf-ok' }, saved) : null,
              actions.error ? h('span', { className: 'gf-error' }, actions.error) : null,
              s.error ? h('span', { className: 'gf-error' }, '状态刷新失败：' + s.error) : null)));
      }

      // ---- 设置页：模型勾选（从 DSH 模型目录实时读取） -------------------------
      function ModelsField(props) {
        const m = useModels();
        const data = m.data;
        const groups = data && Array.isArray(data.groups) ? data.groups : [];
        const failures = data && Array.isArray(data.failures) ? data.failures : [];
        const allKeys = [];
        groups.forEach(function (g) { (g.models || []).forEach(function (x) { allKeys.push(modelKey(g.id, x.id)); }); });
        const explicit = Array.isArray(props.models);
        const checked = explicit ? props.models.slice() : (deriveModels(props.pattern) || []);
        const checkedSet = {};
        checked.forEach(function (k) { checkedSet[k] = true; });
        function providerKeys(g) { return (g.models || []).map(function (x) { return modelKey(g.id, x.id); }); }
        function toggle(key, g) {
          const wc = logic.providerWildcard(g.id);
          if (checkedSet[wc]) {
            const base = checked.filter(function (k) { return k !== wc; }).concat(providerKeys(g).filter(function (k) { return k !== key; }));
            props.onChange(base);
            return;
          }
          const next = checkedSet[key] ? checked.filter(function (k) { return k !== key; }) : checked.concat([key]);
          props.onChange(next);
        }
        function toggleGroup(g) {
          props.onChange(logic.nextModelsAfterGroupToggle(checked, g.id, providerKeys(g)));
        }
        if (!data && m.loading) return h('div', { className: 'gf-empty' }, '正在读取 DSH 模型列表…');
        if (!data && m.error) {
          return h('div', { className: 'gf-row' },
            h('span', { className: 'gf-error' }, '读取 DSH 模型列表失败：' + m.error),
            h('button', { className: 'gf-btn gf-btn-sm', onClick: function () { loadModels(true); } }, '重试'));
        }
        if (groups.length === 0) {
          return h('div', { className: 'gf-empty' }, 'DSH 没有返回可用的模型' + (failures.length > 0 ? '（' + failures.map(function (f) { return f.name + '：' + f.message; }).join('；') + '）' : ''));
        }
        return h('div', { className: 'gf-models' },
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
            m.error ? h('span', { className: 'gf-error' }, '刷新失败：' + m.error) : null));
      }

      // ---- 输入区：峰谷守卫胶囊（conversation.input.overlay，悬浮在输入卡片右上角上方） ----
      function ComposerCapsule(props) {
        const s = useSnap();
        const actions = useActions();
        const [open, setOpen] = useState(false);
        const wrapRef = useRef(null);
        const topRef = useRef(null);
        const sid = props && props.sessionId;
        const snap = s.snap;
        useEffect(function () {
          if (!open) return undefined;
          const onDoc = function (e) { if (wrapRef.current && !wrapRef.current.contains(e.target)) setOpen(false); };
          document.addEventListener('mousedown', onDoc, true);
          return function () { document.removeEventListener('mousedown', onDoc, true); };
        }, [open]);
        // 悬浮簇默认贴卡片上沿上方 4px；卡片上方还有 dock 行（统计/计费）时量出它的位置再让上去
        useEffect(function () {
          const el = topRef.current;
          if (!el || typeof window === 'undefined' || !el.closest) return undefined;
          const collectAbove = function (card, cr) {
            const tops = [];
            try {
              const seat = (el.closest && el.closest('[data-composer-seat]')) || (card.closest && card.closest('[data-conversation-region="composer"]')) || card.parentElement;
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
        });
        if (!snap || !sid) return null;
        const cs = logic.capsuleStateOf(snap, sid);
        const color = cs.color;
        const text = cs.text;
        const held = cs.held;
        const exempt = cs.exempt;
        const phase = cs.phase;
        const busy = actions.busy !== '';
        const peakEnd = cs.peakEnd;
        const items = [];
        if (snap.enabled) {
          if (!exempt) {
            items.push(h('button', { key: 'w', type: 'button', className: 'gf-cap-item', disabled: busy, onClick: function () { setOpen(false); actions.run('release', '/release', { sessionId: sid, mode: 'window' }); } }, '放行到闲时' + (peakEnd ? '（到 ' + peakEnd + '）' : '')));
            items.push(h('button', { key: 't', type: 'button', className: 'gf-cap-item', disabled: busy, onClick: function () { setOpen(false); actions.run('release', '/release', { sessionId: sid, mode: 'today' }); } }, '放行到下次高峰前'));
            items.push(h('button', { key: 'a', type: 'button', className: 'gf-cap-item', disabled: busy, onClick: function () { setOpen(false); actions.run('release', '/release', { sessionId: sid, mode: 'always' }); } }, '永久放行'));
          }
          if (exempt) {
            if (logic.reviewVisibleOf({ exemptAlways: cs.exemptAlways, exemptReviewDue: cs.reviewDue })) items.push(h('button', { key: 'rv', type: 'button', className: 'gf-cap-item', disabled: busy, onClick: function () { setOpen(false); actions.run('review', '/review', { sessionId: sid }); } }, '复核永久放行'));
            items.push(h('button', { key: 'r', type: 'button', className: 'gf-cap-item', disabled: busy, onClick: function () { setOpen(false); actions.run('revoke', '/revoke', { sessionId: sid }); } }, '撤销放行'));
          }
          if (held > 0) {
            items.push(h('button', { key: 'merged', type: 'button', className: 'gf-cap-item', disabled: busy, onClick: function () { setOpen(false); actions.run('merged', '/release-merged', { sessionId: sid }); } }, held > 1 ? '合并放行暂存（' + held + ' 条）' : '放行暂存（1 条）'));
          }
          items.push(h('button', { key: 'wrap', type: 'button', className: 'gf-cap-item', disabled: busy, onClick: function () { setOpen(false); actions.run('wrap', '/wrap-now', {}); } }, '立即收尾（全部运行中会话）'));
        } else {
          items.push(h('div', { key: 'off', className: 'gf-cap-note' }, '高峰守卫未启用，在「设置 → 高峰守卫」打开'));
        }
        return h('div', { className: 'gf-topbar', ref: topRef },
          h(ComposerBanner, props),
          h('span', { className: 'gf-cap-wrap', ref: wrapRef },
            h('button', { type: 'button', className: 'gf-cap', title: nextText(snap), onClick: function () { setOpen(!open); } },
              h('span', { className: 'gf-dot', style: { background: color } }),
              h('span', null, text)),
            open ? h('div', { className: 'gf-cap-menu' },
              items,
              actions.error ? h('div', { className: 'gf-cap-note gf-error' }, actions.error) : null) : null));
      }

      // ---- 输入区：高峰暂停横幅（conversation.input.dock） --------------------
      function ComposerBanner(props) {
        const s = useSnap();
        const actions = useActions();
        const sid = props && props.sessionId;
        const snap = s.snap;
        if (!snap || !sid || !snap.enabled) return null;
        const bs = logic.bannerStateOf(snap, sid);
        if (!bs) return null;
        const paused = bs.paused;
        const text = bs.text;
        return h('div', { className: 'gf-banner' },
          h('span', { className: 'gf-dot', style: { background: '#dc2626' } }),
          h('span', { className: 'gf-banner-text' }, text),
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
        ctx.slots.inject('settings.section', function () {
          return ctx.slots.register({ name: 'settings.section', id: PANEL_ID, order: 47, label: function () { return '高峰守卫'; } }, function () {
            return h(Boundary, null, h(SettingsSection));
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
