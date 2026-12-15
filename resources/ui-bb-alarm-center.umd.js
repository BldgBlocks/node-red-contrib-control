(function () {
  // NOTE: keep in sync with the "name" field in package.json.
  const PACKAGE_NAME = '@bldgblocks/node-red-contrib-control';
  const WIDGET_NAME = 'ui-bb-alarm-center';
  const COMPONENT_NAME = 'BBAlarmCenterWidget';
  const CSS_ID = 'bb-alarm-center-css';
  const STATE_POLL_MS = 5000;
  const AGE_REFRESH_MS = 30000;
  const CLEARED_WINDOW_MS = 60 * 60 * 1000;

  const PRIORITIES = ['urgent', 'high', 'normal', 'low'];
  const PRIORITY_COLORS = {
    urgent: '#ff5d5d',
    high: '#f2a54a',
    normal: '#4aa4f2',
    low: '#8b93a3'
  };
  // Escalation ladder step presets for the rule editor (minutes).
  const LADDER_STEP_PRESETS = [5, 10, 15, 30, 45, 60, 120];

  function fmtDelay(min) {
    if (min === 0) return 'now';
    if (min < 60) return '+' + min + 'm';
    const h = Math.floor(min / 60);
    const m = min % 60;
    return '+' + h + 'h' + (m > 0 ? ' ' + m + 'm' : '');
  }

  // A rule with no overrides is a floor-only rule.
  function emptyRule(n) {
    return {
      name: 'rule ' + n,
      match: '',
      minPriority: 'low',
      escalateTier: null,
      bypassQuietHours: false,
      ladder: null
    };
  }
  const PANELS = [
    { id: 'alarms', label: 'Alarms' },
    { id: 'prefs', label: 'Notification Rules' },
    { id: 'roster', label: 'People & Escalation' }
  ];

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) {
      node.className = className;
    }
    if (text !== undefined && text !== null) {
      node.textContent = text;
    }
    return node;
  }

  function cloneJson(value) {
    if (value === null || value === undefined) {
      return value;
    }
    try {
      return JSON.parse(JSON.stringify(value));
    } catch (_err) {
      return value;
    }
  }

  function timeText(ms) {
    if (!ms) {
      return '';
    }
    const d = new Date(ms);
    const h = d.getHours();
    const m = d.getMinutes();
    return (h < 10 ? '0' : '') + h + ':' + (m < 10 ? '0' : '') + m;
  }

  function ageText(ms) {
    if (!ms) {
      return '';
    }
    const mins = Math.max(0, Math.round((Date.now() - ms) / 60000));
    if (mins < 1) {
      return 'just now';
    }
    if (mins < 60) {
      return mins + 'm ago';
    }
    const hrs = Math.floor(mins / 60);
    return hrs + 'h ' + (mins % 60) + 'm ago';
  }

  function ensureCss() {
    if (document.getElementById(CSS_ID)) {
      return;
    }
    const style = document.createElement('style');
    style.id = CSS_ID;
    style.textContent = [
      // ---- theme tokens (shared language with the scheduler widget) ----
      // --bac-bg paints the Node-RED theme page background so the widget reads
      // as a page-level visual even when placed inside a dashboard group.
      '.bac-root { --bac-bg:rgb(var(--v-theme-background,18,22,31)); --bac-bg-2:rgb(var(--v-theme-surface,26,32,41)); --bac-text:rgb(var(--v-theme-on-background,232,236,244)); --bac-muted:rgba(var(--v-theme-on-background,232,236,244),0.52); --bac-border:rgba(var(--v-border-color,148,163,184), var(--v-border-opacity,0.22)); --bac-surface:rgba(var(--v-border-color,148,163,184), 0.10); --bac-accent:rgb(var(--v-theme-primary,74,164,242)); --bac-accent-2:#7c5cff; --bac-accent-soft:rgba(var(--v-theme-primary,74,164,242),0.16); --bac-ok:#3ecf8e; --bac-warn:#f2a54a; --bac-danger:#ff5d5d; --bac-glow:rgba(var(--v-theme-primary,74,164,242),0.35); --bac-card-shadow:0 2px 10px rgba(0,0,0,0.35); --bac-radius:12px; display:flex; flex-direction:column; gap:10px; width:100%; height:100%; min-height:0; color:var(--bac-text); font-variant-numeric:tabular-nums; background:radial-gradient(1200px 500px at 15% -10%, rgba(var(--v-theme-primary,74,164,242),0.10), transparent 60%), var(--bac-bg); border-radius:var(--bac-radius); padding:12px; }',
      '.bac-root * { box-sizing:border-box; }',
      // ---- header ----
      '.bac-header { display:flex; flex-wrap:wrap; align-items:center; gap:8px; }',
      '.bac-title { font-size:15px; font-weight:800; letter-spacing:0.01em; background:linear-gradient(90deg, var(--bac-accent), var(--bac-accent-2)); -webkit-background-clip:text; background-clip:text; -webkit-text-fill-color:transparent; }',
      '.bac-spacer { flex:1; }',
      '.bac-pill { display:inline-flex; align-items:center; gap:7px; border:1px solid var(--bac-border); border-radius:999px; background:var(--bac-bg-2); padding:3px 12px 3px 9px; box-shadow:var(--bac-card-shadow); }',
      '.bac-pill-dot { width:9px; height:9px; border-radius:50%; flex:none; background:var(--bac-ok); box-shadow:0 0 8px var(--bac-ok); }',
      '.bac-pill-dot.warn { background:var(--bac-warn); box-shadow:0 0 8px var(--bac-warn); }',
      '.bac-pill-dot.danger { background:var(--bac-danger); box-shadow:0 0 8px var(--bac-danger); animation:bac-pulse 1.6s ease-in-out infinite; }',
      '@keyframes bac-pulse { 0%,100% { opacity:1; } 50% { opacity:0.4; } }',
      '.bac-pill-label { font-size:10px; font-weight:700; text-transform:uppercase; letter-spacing:0.1em; color:var(--bac-muted); }',
      '.bac-pill-value { font-size:12px; font-weight:800; color:var(--bac-text); }',
      '.bac-pill.danger { border-color:rgba(255,93,93,0.5); }',
      '.bac-pill.danger .bac-pill-value { color:var(--bac-danger); }',
      // ---- segmented tabs (scheduler language) ----
      '.bac-segmented { display:inline-flex; border:1px solid var(--bac-border); border-radius:999px; overflow:hidden; background:var(--bac-surface); backdrop-filter:blur(6px); }',
      '.bac-segmented button { border:0; background:transparent; color:var(--bac-muted); font-size:11px; font-weight:700; padding:5px 14px; cursor:pointer; transition:background-color 150ms ease, color 150ms ease, box-shadow 150ms ease; }',
      '.bac-segmented button + button { border-left:1px solid var(--bac-border); }',
      '.bac-segmented button.active { background:linear-gradient(135deg, var(--bac-accent), var(--bac-accent-2)); color:#fff; box-shadow:0 0 12px var(--bac-glow); }',
      '.bac-segmented button:hover:not(.active) { color:var(--bac-text); background:var(--bac-accent-soft); }',
      '.bac-tab-count { display:inline-block; min-width:16px; margin-left:5px; padding:0 4px; border-radius:8px; background:var(--bac-danger); color:#fff; font-size:10px; font-weight:800; line-height:15px; }',
      // ---- body ----
      '.bac-body { flex:1; overflow-y:auto; min-height:0; display:flex; flex-direction:column; gap:8px; }',
      '.bac-section-title { font-size:10px; font-weight:700; text-transform:uppercase; letter-spacing:0.12em; color:var(--bac-muted); margin-top:6px; }',
      '.bac-section-hint { font-size:11.5px; color:var(--bac-muted); line-height:1.55; margin-bottom:4px; }',
      // ---- empty state: full-width mock alarm placeholders + notice ----
      '.bac-empty { display:flex; flex-direction:column; align-items:stretch; justify-content:center; gap:14px; padding:22px 16px; text-align:center; }',
      '.bac-mock { display:flex; flex-direction:column; gap:8px; width:100%; opacity:0.45; pointer-events:none; user-select:none; filter:saturate(0.85); }',
      '.bac-mock-row { display:flex; align-items:center; gap:10px; padding:10px 12px; border:1px solid var(--bac-border); border-left:4px solid var(--bac-mock-color, var(--bac-accent)); border-radius:10px; background:var(--bac-bg-2); box-shadow:var(--bac-card-shadow); text-align:left; }',
      '.bac-mock-main { flex:1; min-width:0; }',
      '.bac-mock-title { font-size:12.5px; font-weight:700; display:flex; align-items:center; gap:8px; }',
      '.bac-mock-meta { font-size:11px; color:var(--bac-muted); margin-top:2px; }',
      '.bac-mock-actions { display:flex; gap:6px; }',
      // Match the real alarm rows' fixed-width buttons so placeholder rows and
      // live rows keep their action buttons aligned.
      '.bac-mock-actions .bac-btn { width:112px; justify-content:center; }',
      '.bac-empty-title { font-size:13.5px; font-weight:700; color:var(--bac-text); align-self:center; }',
      '.bac-empty-text { font-size:11.5px; color:var(--bac-muted); line-height:1.6; max-width:380px; align-self:center; }',
      // ---- alarm rows (kept from the version the user liked) ----
      '.bac-alarm { display:flex; align-items:center; gap:10px; padding:10px 12px; border:1px solid var(--bac-border); border-left:4px solid var(--bac-muted); border-radius:10px; background:var(--bac-bg-2); box-shadow:var(--bac-card-shadow); transition:border-color 150ms ease, box-shadow 150ms ease; }',
      '.bac-alarm:hover { border-color:var(--bac-accent); }',
      '.bac-alarm.cleared { opacity:0.55; }',
      '.bac-alarm-main { flex:1; min-width:0; }',
      '.bac-alarm-title { font-weight:700; font-size:12.5px; display:flex; align-items:center; gap:8px; flex-wrap:wrap; }',
      '.bac-alarm-meta { color:var(--bac-muted); font-size:11px; margin-top:3px; line-height:1.5; }',
      '.bac-badge { display:inline-block; padding:1px 8px; border-radius:9px; color:#fff; font-size:9.5px; font-weight:800; text-transform:uppercase; letter-spacing:0.5px; }',
      '.bac-tag { display:inline-flex; align-items:center; gap:4px; font-size:10.5px; font-weight:600; padding:1px 8px; border-radius:9px; }',
      '.bac-tag.ok { color:var(--bac-ok); background:rgba(62,207,142,0.14); }',
      '.bac-tag.warn { color:var(--bac-warn); background:rgba(242,165,74,0.14); }',
      '.bac-alarm-actions { display:flex; gap:6px; white-space:nowrap; }',
      // Fixed-width action buttons so rows with different action sets (e.g.
      // "Silence 30m" vs "Silence 1h" vs "Unsilence") keep the Acknowledge
      // button from shifting horizontally as the alarm list changes.
      '.bac-alarm-actions .bac-btn { width:112px; justify-content:center; }',
      // ---- buttons (scheduler language) ----
      '.bac-btn { display:inline-flex; align-items:center; gap:5px; border:1px solid var(--bac-border); border-radius:8px; background:var(--bac-bg-2); color:var(--bac-text); font-size:12px; font-weight:600; padding:5px 11px; cursor:pointer; transition:background-color 150ms ease, border-color 150ms ease, box-shadow 150ms ease, transform 80ms ease; }',
      '.bac-btn:hover { border-color:var(--bac-accent); background:var(--bac-accent-soft); box-shadow:0 0 10px var(--bac-glow); }',
      '.bac-btn:active { transform:scale(0.97); }',
      '.bac-btn:disabled { opacity:0.45; cursor:not-allowed; box-shadow:none; }',
      '.bac-btn.primary { background:linear-gradient(135deg, var(--bac-accent), var(--bac-accent-2)); border-color:transparent; color:#fff; box-shadow:0 2px 10px var(--bac-glow); }',
      '.bac-btn.primary:hover { filter:brightness(1.1); box-shadow:0 4px 16px var(--bac-glow); }',
      '.bac-btn.primary:disabled { background:var(--bac-muted); box-shadow:none; }',
      '.bac-btn.danger:hover { border-color:var(--bac-danger); background:rgba(255,93,93,0.12); color:var(--bac-danger); box-shadow:0 0 10px rgba(255,93,93,0.3); }',
      // ---- chips ----
      '.bac-chip { border:1px solid var(--bac-border); background:var(--bac-bg-2); color:var(--bac-muted); border-radius:999px; padding:3px 11px; cursor:pointer; font-size:11px; font-weight:700; display:inline-flex; align-items:center; gap:4px; user-select:none; transition:all 150ms ease; }',
      '.bac-chip:hover { border-color:var(--bac-accent); color:var(--bac-text); }',
      '.bac-chip.on { background:linear-gradient(135deg, var(--bac-accent), var(--bac-accent-2)); border-color:transparent; color:#fff; box-shadow:0 0 10px var(--bac-glow); }',
      // ---- inputs ----
      '.bac-input { border:1px solid var(--bac-border); background:var(--bac-bg); color:var(--bac-text); border-radius:8px; padding:5px 9px; font-size:12px; transition:border-color 150ms ease, box-shadow 150ms ease; }',
      '.bac-input:focus { outline:none; border-color:var(--bac-accent); box-shadow:0 0 0 2px var(--bac-accent-soft); }',
      '.bac-input::placeholder { color:var(--bac-muted); opacity:0.8; }',
      // ---- selects ----
      'select.bac-input { appearance:none; -webkit-appearance:none; -moz-appearance:none; cursor:pointer; padding-right:26px;',
      '  background-image:url(\'data:image/svg+xml;charset=utf-8,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%2210%22 height=%226%22 viewBox=%220 0 10 6%22%3E%3Cpath d=%22M1 1l4 4 4-4%22 fill=%22none%22 stroke=%22%238b93a3%22 stroke-width=%221.6%22 stroke-linecap=%22round%22 stroke-linejoin=%22round%22/%3E%3C/svg%3E\');',
      '  background-repeat:no-repeat; background-position:right 9px center; background-size:10px 6px; }',
      'select.bac-input:hover { border-color:var(--bac-accent); }',
      'select.bac-input option { background:var(--bac-bg-2); color:var(--bac-text); }',
      // ---- prefs rows ----
      '.bac-pref-row { padding:10px 12px; border:1px solid var(--bac-border); border-radius:10px; background:var(--bac-bg-2); box-shadow:var(--bac-card-shadow); }',
      '.bac-pref-head { display:flex; align-items:center; gap:8px; margin-bottom:8px; }',
      '.bac-pref-topic { font-weight:700; font-size:12.5px; }',
      '.bac-pref-controls { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }',
      // ---- adaptive rule sentences ----
      '.bac-rule { padding:10px 12px; border:1px dashed var(--bac-border); border-radius:10px; margin-bottom:8px; background:var(--bac-bg); }',
      '.bac-rule-head { display:flex; align-items:center; gap:8px; margin-bottom:8px; }',
      '.bac-sentence { display:flex; align-items:center; gap:7px; flex-wrap:wrap; font-size:12px; color:var(--bac-text); }',
      '.bac-sentence-text { font-weight:600; color:var(--bac-muted); }',
      '.bac-sentence select { font-weight:700; }',
      '.bac-rule-chips { display:flex; gap:5px; flex-wrap:wrap; }',
      '.bac-rule-clause { display:flex; align-items:center; gap:7px; flex-wrap:wrap; margin-top:7px; padding-left:14px; font-size:12px; border-left:2px solid var(--bac-accent); }',
      '.bac-ladder { margin-top:8px; padding-left:14px; border-left:2px solid var(--bac-accent); display:flex; flex-direction:column; gap:6px; }',
      '.bac-ladder-steps { display:flex; flex-direction:column; gap:5px; }',
      '.bac-ladder-step { display:flex; align-items:center; gap:6px; flex-wrap:wrap; }',
      '.bac-ladder-step select { font-weight:700; }',
      // ---- roster ----
      '.bac-member { display:flex; align-items:center; gap:8px; padding:8px 12px; border:1px solid var(--bac-border); border-radius:10px; background:var(--bac-bg-2); box-shadow:var(--bac-card-shadow); flex-wrap:wrap; }',
      '.bac-esc-row { display:flex; align-items:center; gap:8px; padding:7px 2px; border-bottom:1px solid var(--bac-border); flex-wrap:wrap; }',
      '.bac-esc-priority { font-weight:800; font-size:11px; min-width:64px; text-transform:uppercase; letter-spacing:0.5px; }',
      '.bac-esc-step { font-size:11px; color:var(--bac-muted); background:var(--bac-surface); border:1px solid var(--bac-border); border-radius:999px; padding:2px 9px; }',
      // ---- footer ----
      '.bac-footer { display:flex; gap:8px; align-items:center; }',
      '.bac-save-state { font-size:11px; color:var(--bac-warn); font-weight:600; }',
      '.bac-footer-spacer { margin-left:auto; font-size:10.5px; color:var(--bac-muted); }'
    ].join('\n');
    document.head.appendChild(style);
  }

  // ---------------------------------------------------------------------------
  function componentFactory() {
    return {
      name: COMPONENT_NAME,
      inject: ['$socket'],
      props: {
        id: { type: String, required: true },
        props: { type: Object, default: function () { return {}; } },
        state: { type: Object, default: function () { return {}; } }
      },
      data: function () {
        return {
          activePanel: 'alarms',
          alarms: [],
          roster: [],
          prefs: {},
          escalation: {},
          user: 'dashboard',
          hasMaster: false,
          lastSync: null,
          topics: [],
          isReady: false,
          // Local editing buffers (panels 2 + 3). Committed via Save.
          editPrefs: {},
          editRoster: [],
          editEscalation: {},
          dirty: false
        };
      },
      created: function () {
        // Dashboard 2.0 delivers widget state only through the
        // widget-load response channel. Built-in widgets register via
        // useDataTracker (composition API); we register a direct socket
        // listener instead so the state argument reaches us immediately.
        const self = this;
        this._onWidgetLoad = function (msg, state) {
          self.onWidgetLoad(msg, state);
        };
        this.$socket.on('widget-load:' + this.id, this._onWidgetLoad);
        this.$socket.emit('widget-load', this.id);
      },
      methods: {
        onWidgetLoad: function (msg, state) {
          // widget-load:<id> delivers (msg, state). The state object is
          // what the backend stores for this widget; merge it into our
          // local view and re-render.
          if (state && typeof state === 'object') {
            this.syncFromState(state);
          }
          if (this.isReady) {
            this.render();
          }
        },
        emitAction: function (action, payload) {
          this.$socket.emit('widget-action', this.id, Object.assign({ action: action }, payload || {}));
          // Immediate feedback: re-render + pull fresh state right away.
          this.render();
          this.pollState();
        },
        pollState: function () {
          // Dashboard 2.0 delivers widget state only via the widget-load
          // response channel, so we periodically re-request it.
          this.$socket.emit('widget-load', this.id);
        },
        syncFromState: function (source) {
          const s = source || this.state;
          this.alarms = Array.isArray(s.alarms) ? s.alarms : this.alarms;
          this.roster = Array.isArray(s.roster) ? s.roster : this.roster;
          this.prefs = (s.prefs && typeof s.prefs === 'object') ? s.prefs : this.prefs;
          this.escalation = (s.escalation && typeof s.escalation === 'object') ? s.escalation : this.escalation;
          this.user = s.user || this.user;
          this.hasMaster = s.hasMaster !== undefined ? !!s.hasMaster : this.hasMaster;
          this.lastSync = s.lastSync || this.lastSync;
          this.topics = Array.isArray(s.topics) ? s.topics : this.topics;
          // Seed edit buffers when not dirty (avoid clobbering in-flight edits).
          if (!this.dirty) {
            this.editPrefs = cloneJson(this.prefs) || {};
            this.editRoster = cloneJson(this.roster) || [];
            this.editEscalation = cloneJson(this.escalation) || {};
          }
        },
        activeAlarms: function () {
          return this.alarms.filter(function (a) { return a.state === true; });
        },
        clearedAlarms: function () {
          const cutoff = Date.now() - CLEARED_WINDOW_MS;
          return this.alarms.filter(function (a) {
            return a.state !== true && a.clearedAt && a.clearedAt >= cutoff;
          });
        },
        // ---- Panel 1: alarms ----
        renderAlarms: function () {
          const root = this.bodyEl;
          root.innerHTML = '';
          const active = this.activeAlarms();
          const cleared = this.clearedAlarms();

          if (active.length === 0) {
            root.appendChild(this.buildEmptyState());
          } else {
            active.forEach(function (alarm) {
              root.appendChild(this.buildAlarmRow(alarm, false));
            }, this);
          }

          if (cleared.length > 0) {
            root.appendChild(el('div', 'bac-section-title', 'Recently cleared · last hour'));
            cleared.forEach(function (alarm) {
              root.appendChild(this.buildAlarmRow(alarm, true));
            }, this);
          }
        },
        buildEmptyState: function () {
          const wrap = el('div', 'bac-empty');

          // Full-width mock alarm rows — a quiet preview of how alarms
          // present, dimmed and inert.
          const mock = el('div', 'bac-mock');
          mock.appendChild(this.buildMockRow({
            title: 'Supply Air Temp High',
            priority: 'high',
            meta: 'Alarms_HVAC · 78.4°F · 14:32 (2m ago)',
            color: PRIORITY_COLORS.high,
            badge: 'high',
            actions: ['Acknowledge', 'Silence 30m']
          }));
          mock.appendChild(this.buildMockRow({
            title: 'Filter Replacement Due',
            priority: 'low',
            meta: 'Alarms_Ventilation · 12:05 (3h ago)',
            color: PRIORITY_COLORS.low,
            badge: 'low',
            actions: ['Acknowledge', 'Silence 1h']
          }));
          wrap.appendChild(mock);

          wrap.appendChild(el('div', 'bac-empty-title', 'All systems normal'));
          wrap.appendChild(el('div', 'bac-empty-text',
            'No active alarms. When a monitored point goes out of range it will appear here with acknowledge and silence controls. Notifications follow the rules on the Notification Rules tab.'));
          return wrap;
        },
        buildMockRow: function (spec) {
          const row = el('div', 'bac-mock-row');
          row.style.setProperty('--bac-mock-color', spec.color);
          row.style.borderLeftColor = spec.color;
          const main = el('div', 'bac-mock-main');
          const title = el('div', 'bac-mock-title');
          title.appendChild(document.createTextNode(spec.title));
          const badge = el('span', 'bac-badge', spec.badge);
          badge.style.background = spec.color;
          title.appendChild(badge);
          main.appendChild(title);
          main.appendChild(el('div', 'bac-mock-meta', spec.meta));
          row.appendChild(main);
          const actions = el('div', 'bac-mock-actions');
          spec.actions.forEach(function (label, i) {
            const btn = el('button', 'bac-btn' + (i === 0 ? ' primary' : ''), label);
            btn.tabIndex = -1;
            actions.appendChild(btn);
          });
          row.appendChild(actions);
          return row;
        },
        buildAlarmRow: function (alarm, isCleared) {
          const row = el('div', 'bac-alarm' + (isCleared ? ' cleared' : ''));
          row.style.borderLeftColor = PRIORITY_COLORS[alarm.priority] || '#8b93a3';

          const main = el('div', 'bac-alarm-main');
          const titleWrap = el('div', 'bac-alarm-title');
          titleWrap.appendChild(document.createTextNode(alarm.title || 'Alarm'));
          const badge = el('span', 'bac-badge', alarm.priority || 'normal');
          badge.style.background = PRIORITY_COLORS[alarm.priority] || '#8b93a3';
          titleWrap.appendChild(badge);
          if (isCleared) {
            titleWrap.appendChild(el('span', 'bac-tag ok', 'cleared ' + (alarm.clearedAt ? timeText(alarm.clearedAt) : '')));
          } else if (alarm.acknowledged) {
            titleWrap.appendChild(el('span', 'bac-tag ok', 'acked by ' + (alarm.ackBy || '?')));
          }
          main.appendChild(titleWrap);

          const metaParts = [];
          if (alarm.topic) metaParts.push(alarm.topic);
          if (alarm.value !== null && alarm.value !== undefined) metaParts.push(alarm.value + (alarm.units || ''));
          if (alarm.triggeredAt) metaParts.push(timeText(alarm.triggeredAt) + ' · ' + ageText(alarm.triggeredAt));
          main.appendChild(el('div', 'bac-alarm-meta', metaParts.join('  ·  ')));

          if (alarm.message) {
            main.appendChild(el('div', 'bac-alarm-meta', alarm.message));
          }
          if (!isCleared && alarm.silencedUntil && alarm.silencedUntil > Date.now()) {
            main.appendChild(el('span', 'bac-tag warn', 'silenced until ' + timeText(alarm.silencedUntil)));
          }
          row.appendChild(main);

          const actions = el('div', 'bac-alarm-actions');
          if (!isCleared) {
            if (!alarm.acknowledged) {
              const ackBtn = el('button', 'bac-btn primary', 'Acknowledge');
              ackBtn.addEventListener('click', function () {
                this.emitAction('ack', { context: 'ack', alarmKey: alarm.alarmKey });
              }.bind(this));
              actions.appendChild(ackBtn);
            }
            if (alarm.silencedUntil && alarm.silencedUntil > Date.now()) {
              const unsilBtn = el('button', 'bac-btn', 'Unsilence');
              unsilBtn.addEventListener('click', function () {
                this.emitAction('unsilence', { context: 'unsilence', alarmKey: alarm.alarmKey });
              }.bind(this));
              actions.appendChild(unsilBtn);
            } else {
              [30, 60].forEach(function (mins) {
                const silBtn = el('button', 'bac-btn', mins >= 60 ? 'Silence 1h' : 'Silence 30m');
                silBtn.addEventListener('click', function () {
                  this.emitAction('silence', { context: 'silence', alarmKey: alarm.alarmKey, minutes: mins });
                }.bind(this));
                actions.appendChild(silBtn);
              });
            }
          }
          row.appendChild(actions);
          return row;
        },
        // ---- Panel 2: notification rules ----
        renderPrefs: function () {
          const root = this.bodyEl;
          root.innerHTML = '';
          if (!this.hasMaster) {
            root.appendChild(this.buildNoMaster('configure notification rules'));
            return;
          }

          root.appendChild(el('div', 'bac-section-hint',
            'Each rule is a sentence: "When alarm [mentions a keyword] and is at least [priority] → ' +
            '[what happens]". An alarm matches the rule with the highest priority it meets; a keyword ' +
            'narrows it to alarms whose title contains that word. Add actions to escalate an extra tier ' +
            'immediately, bypass quiet hours, or use a custom escalation ladder. Topics without rules ' +
            'notify at all priorities.'));

          const topics = Object.keys(this.editPrefs);
          if (topics.length === 0) {
            root.appendChild(el('div', 'bac-section-hint', 'No rules yet — every alarm notifies at all priorities. Add a rule to tune delivery for a collector topic.'));
          }
          topics.forEach(function (topic) {
            root.appendChild(this.buildPrefRow(topic));
          }, this);

          const addRow = el('div', 'bac-pref-controls');
          let topicGetter;
          if (this.topics.length > 0) {
            // Dropdown of topics actually registered by collectors in the
            // flows — no guessing, no typos.
            const sel = document.createElement('select');
            sel.className = 'bac-input';
            sel.style.flex = '1';
            sel.style.minWidth = '180px';
            this.topics.forEach(function (t) {
              const opt = document.createElement('option');
              opt.value = t;
              opt.textContent = t;
              sel.appendChild(opt);
            });
            addRow.appendChild(sel);
            topicGetter = function () { return sel.value; };
          } else {
            // No collectors registered yet — fall back to free text.
            const input = el('input', 'bac-input');
            input.placeholder = 'Topic name, e.g. Alarms_HVAC';
            input.style.flex = '1';
            input.style.minWidth = '180px';
            addRow.appendChild(input);
            topicGetter = function () { return (input.value || '').trim(); };
          }
          const addBtn = el('button', 'bac-btn', '+ Add rule');
          addBtn.addEventListener('click', function () {
            const topic = topicGetter();
            if (!topic) return;
            if (!Array.isArray(this.editPrefs[topic])) {
              this.editPrefs[topic] = [];
            }
            const n = this.editPrefs[topic].length + 1;
            this.editPrefs[topic].push(emptyRule(n));
            this.dirty = true;
            this.renderPrefs();
            this.updateFooter();
          }.bind(this));
          addRow.appendChild(addBtn);
          root.appendChild(addRow);
        },
        buildNoMaster: function (what) {
          const wrap = el('div', 'bac-empty');
          wrap.appendChild(el('div', 'bac-empty-title', 'No alarm registry linked'));
          wrap.appendChild(el('div', 'bac-empty-text', 'Link an alarm-config node to this widget to ' + what + '.'));
          return wrap;
        },
        buildPrefRow: function (topic) {
          const rules = Array.isArray(this.editPrefs[topic]) ? this.editPrefs[topic] : [];
          const row = el('div', 'bac-pref-row');

          const head = el('div', 'bac-pref-head');
          head.appendChild(el('div', 'bac-pref-topic', topic));
          const delBtn = el('button', 'bac-btn danger', 'Remove topic');
          delBtn.style.marginLeft = 'auto';
          delBtn.addEventListener('click', function () {
            delete this.editPrefs[topic];
            this.dirty = true;
            this.renderPrefs();
            this.updateFooter();
          }.bind(this));
          head.appendChild(delBtn);
          row.appendChild(head);

          rules.forEach(function (rule, idx) {
            row.appendChild(this.buildPrefRule(topic, idx, rule));
          }, this);

          if (rules.length === 0) {
            row.appendChild(el('div', 'bac-section-hint', 'No rules for this topic yet.'));
          }
          return row;
        },
        buildPrefRule: function (topic, idx, rule) {
          const self = this;
          const wrap = el('div', 'bac-rule');

          // Header: rule name + remove.
          const head = el('div', 'bac-rule-head');
          const nameInput = el('input', 'bac-input');
          nameInput.value = rule.name || '';
          nameInput.placeholder = 'Rule name';
          nameInput.style.width = '140px';
          nameInput.style.flex = '0 1 140px';
          nameInput.addEventListener('change', function () {
            rule.name = (nameInput.value || '').trim() || ('rule ' + (idx + 1));
            nameInput.value = rule.name;
            self.dirty = true;
            self.updateFooter();
          });
          head.appendChild(nameInput);
          const delBtn = el('button', 'bac-btn danger', '✕');
          delBtn.title = 'Remove rule';
          delBtn.style.marginLeft = 'auto';
          delBtn.addEventListener('click', function () {
            const rules = self.editPrefs[topic] || [];
            rules.splice(idx, 1);
            if (rules.length === 0) {
              delete self.editPrefs[topic];
            }
            self.dirty = true;
            self.renderPrefs();
            self.updateFooter();
          });
          head.appendChild(delBtn);
          wrap.appendChild(head);

          // The adaptive sentence.
          const sentence = el('div', 'bac-sentence');

          // Clause 1: "When alarm mentions [keyword] and is at least [priority]"
          sentence.appendChild(el('span', 'bac-sentence-text', 'When alarm'));
          const kwInput = el('input', 'bac-input');
          kwInput.value = rule.match || '';
          kwInput.placeholder = 'mentions…';
          kwInput.title = 'Only match alarms whose title contains this keyword (leave empty to match any)';
          kwInput.style.width = '110px';
          kwInput.style.flex = '0 1 110px';
          kwInput.addEventListener('change', function () {
            rule.match = (kwInput.value || '').trim();
            self.dirty = true;
            self.updateFooter();
          });
          sentence.appendChild(kwInput);
          sentence.appendChild(el('span', 'bac-sentence-text', 'is at least'));
          const prioSel = document.createElement('select');
          prioSel.className = 'bac-input';
          PRIORITIES.slice().reverse().forEach(function (p) {
            const opt = document.createElement('option');
            opt.value = p;
            opt.textContent = p;
            if (rule.minPriority === p) opt.selected = true;
            prioSel.appendChild(opt);
          });
          prioSel.addEventListener('change', function () {
            rule.minPriority = prioSel.value;
            self.dirty = true;
            self.updateFooter();
          });
          sentence.appendChild(prioSel);
          sentence.appendChild(el('span', 'bac-sentence-text', '→'));

          // Action chips (adaptive — each toggles a clause).
          const chips = el('div', 'bac-rule-chips');
          const tierChip = el('span', 'bac-chip' + (rule.escalateTier ? ' on' : ''), 'Escalate tier');
          tierChip.title = 'Add a tier to the initial notification (tier 1 still notifies normally)';
          tierChip.addEventListener('click', function () {
            rule.escalateTier = rule.escalateTier ? null : 2;
            self.dirty = true;
            self.renderPrefs();
            self.updateFooter();
          });
          chips.appendChild(tierChip);

          const quietChip = el('span', 'bac-chip' + (rule.bypassQuietHours ? ' on' : ''), 'Bypass quiet hours');
          quietChip.title = 'Notify even during quiet hours';
          quietChip.addEventListener('click', function () {
            rule.bypassQuietHours = !rule.bypassQuietHours;
            self.dirty = true;
            self.renderPrefs();
            self.updateFooter();
          });
          chips.appendChild(quietChip);

          const ladderChip = el('span', 'bac-chip' + (rule.ladder ? ' on' : ''), 'Custom escalation');
          ladderChip.title = 'Use a custom escalation ladder for this rule';
          ladderChip.addEventListener('click', function () {
            rule.ladder = rule.ladder ? null : [{ tier: 1, afterMs: 0, repeatMs: 15 * 60 * 1000 }];
            self.dirty = true;
            self.renderPrefs();
            self.updateFooter();
          });
          chips.appendChild(ladderChip);
          sentence.appendChild(chips);
          wrap.appendChild(sentence);

          // Adaptive clause: escalate to tier.
          if (rule.escalateTier) {
            const clause = el('div', 'bac-rule-clause');
            clause.appendChild(el('span', 'bac-sentence-text', 'Escalate to tier'));
            const tierSel = document.createElement('select');
            tierSel.className = 'bac-input';
            [1, 2, 3].forEach(function (t) {
              const opt = document.createElement('option');
              opt.value = String(t);
              opt.textContent = 'Tier ' + t;
              if (rule.escalateTier === t) opt.selected = true;
              tierSel.appendChild(opt);
            });
            tierSel.addEventListener('change', function () {
              rule.escalateTier = parseInt(tierSel.value, 10);
              self.dirty = true;
              self.updateFooter();
            });
            clause.appendChild(tierSel);
            clause.appendChild(el('span', 'bac-sentence-text', 'immediately'));
            wrap.appendChild(clause);
          }

          // Adaptive clause: bypass quiet hours.
          if (rule.bypassQuietHours) {
            const clause = el('div', 'bac-rule-clause');
            clause.appendChild(el('span', 'bac-sentence-text', 'Notify even during quiet hours'));
            wrap.appendChild(clause);
          }

          // Adaptive clause: custom escalation ladder.
          if (rule.ladder) {
            wrap.appendChild(this.buildLadderEditor(rule));
          }

          return wrap;
        },
        buildLadderEditor: function (rule) {
          const self = this;
          const box = el('div', 'bac-ladder');
          box.appendChild(el('div', 'bac-sentence-text', 'Escalate'));

          const steps = el('div', 'bac-ladder-steps');
          rule.ladder.forEach(function (step, i) {
            const stepEl = el('div', 'bac-ladder-step');

            // Tier dropdown.
            const tierSel = document.createElement('select');
            tierSel.className = 'bac-input';
            [1, 2, 3].forEach(function (t) {
              const opt = document.createElement('option');
              opt.value = String(t);
              opt.textContent = 'T' + t;
              if (step.tier === t) opt.selected = true;
              tierSel.appendChild(opt);
            });
            tierSel.addEventListener('change', function () {
              step.tier = parseInt(tierSel.value, 10);
              self.dirty = true;
              self.updateFooter();
            });
            stepEl.appendChild(tierSel);

            // Delay dropdown (minutes).
            const delaySel = document.createElement('select');
            delaySel.className = 'bac-input';
            LADDER_STEP_PRESETS.forEach(function (m) {
              const opt = document.createElement('option');
              opt.value = String(m);
              opt.textContent = fmtDelay(m);
              if (Math.round(step.afterMs / 60000) === m) opt.selected = true;
              delaySel.appendChild(opt);
            });
            delaySel.addEventListener('change', function () {
              step.afterMs = parseInt(delaySel.value, 10) * 60 * 1000;
              self.dirty = true;
              self.updateFooter();
            });
            stepEl.appendChild(delaySel);

            // Repeat dropdown (0 = no repeat).
            const repSel = document.createElement('select');
            repSel.className = 'bac-input';
            [0].concat(LADDER_STEP_PRESETS).forEach(function (m) {
              const opt = document.createElement('option');
              opt.value = String(m);
              opt.textContent = m === 0 ? 'once' : ('repeat ' + fmtDelay(m).replace('+', ''));
              if (Math.round(step.repeatMs / 60000) === m) opt.selected = true;
              repSel.appendChild(opt);
            });
            repSel.addEventListener('change', function () {
              step.repeatMs = parseInt(repSel.value, 10) * 60 * 1000;
              self.dirty = true;
              self.updateFooter();
            });
            stepEl.appendChild(repSel);

            // Remove step.
            const rm = el('button', 'bac-btn danger', '✕');
            rm.title = 'Remove step';
            rm.addEventListener('click', function () {
              rule.ladder.splice(i, 1);
              if (rule.ladder.length === 0) rule.ladder = null;
              self.dirty = true;
              self.renderPrefs();
              self.updateFooter();
            });
            stepEl.appendChild(rm);

            steps.appendChild(stepEl);
          });
          box.appendChild(steps);

          const addStep = el('button', 'bac-btn', '+ Add step');
          addStep.addEventListener('click', function () {
            const last = rule.ladder[rule.ladder.length - 1];
            const baseMin = last ? Math.round(last.afterMs / 60000) : 0;
            rule.ladder.push({
              tier: last ? Math.min(3, last.tier + 1) : 1,
              afterMs: (baseMin + 15) * 60 * 1000,
              repeatMs: 15 * 60 * 1000
            });
            self.dirty = true;
            self.renderPrefs();
            self.updateFooter();
          });
          box.appendChild(addStep);

          return box;
        },
        // ---- Panel 3: roster + escalation ----
        renderRoster: function () {
          const root = this.bodyEl;
          root.innerHTML = '';
          if (!this.hasMaster) {
            root.appendChild(this.buildNoMaster('manage the roster'));
            return;
          }

          root.appendChild(el('div', 'bac-section-title', 'People'));
          const rosterHint = el('div', 'bac-section-hint',
            'Tier 1 responds first, tier 2 is backup, tier 3 is management. Each person\'s targets are apprise URLs ' +
            '(comma-separated) — apprise runs locally on this machine and handles delivery. For ntfy:');
          rosterHint.appendChild(document.createElement('br'));
          rosterHint.appendChild(document.createTextNode('  ntfy://localhost/topic — local ntfy server'));
          rosterHint.appendChild(document.createElement('br'));
          rosterHint.appendChild(document.createTextNode('  ntfy://host/topic — remote ntfy server'));
          rosterHint.appendChild(document.createElement('br'));
          rosterHint.appendChild(document.createTextNode('  ntfy://topic — public ntfy.sh'));
          root.appendChild(rosterHint);
          this.editRoster.forEach(function (member, i) {
            root.appendChild(this.buildMemberRow(member, i));
          }, this);

          const addBtn = el('button', 'bac-btn', '+ Add person');
          addBtn.addEventListener('click', function () {
            this.editRoster.push({
              id: 'member-' + Date.now().toString(36),
              name: 'New member',
              tier: 1,
              targets: [],
              quietHours: null
            });
            this.dirty = true;
            this.renderRoster();
            this.updateFooter();
          }.bind(this));
          root.appendChild(addBtn);

          root.appendChild(el('div', 'bac-section-title', 'Escalation ladder'));
          root.appendChild(el('div', 'bac-section-hint',
            'Unacknowledged alarms re-notify higher tiers on this schedule.'));
          PRIORITIES.forEach(function (priority) {
            root.appendChild(this.buildEscalationRow(priority));
          }, this);
        },
        buildMemberRow: function (member, index) {
          const row = el('div', 'bac-member');
          const nameInput = el('input', 'bac-input');
          nameInput.value = member.name || '';
          nameInput.placeholder = 'Name';
          nameInput.style.width = '120px';
          nameInput.style.flex = '0 0 auto';
          nameInput.addEventListener('input', function () {
            member.name = nameInput.value;
            this.dirty = true;
            this.updateFooter();
          }.bind(this));
          row.appendChild(nameInput);

          [1, 2, 3].forEach(function (tier) {
            const tierBtn = el('span', 'bac-chip' + (member.tier === tier ? ' on' : ''), 'T' + tier);
            tierBtn.title = tier === 1 ? 'First responder' : tier === 2 ? 'Backup' : 'Manager';
            tierBtn.addEventListener('click', function () {
              member.tier = tier;
              this.dirty = true;
              this.renderRoster();
              this.updateFooter();
            }.bind(this));
            row.appendChild(tierBtn);
          }, this);

          const targetsInput = el('input', 'bac-input');
          targetsInput.value = Array.isArray(member.targets) ? member.targets.join(', ') : '';
          targetsInput.placeholder = 'e.g. ntfy://localhost/topic, ntfy://host/topic';
          targetsInput.style.flex = '1';
          targetsInput.style.minWidth = '160px';
          targetsInput.addEventListener('change', function () {
            member.targets = targetsInput.value.split(',').map(function (t) { return t.trim(); }).filter(function (t) { return t !== ''; });
            this.dirty = true;
            this.updateFooter();
          }.bind(this));
          row.appendChild(targetsInput);

          const delBtn = el('button', 'bac-btn danger', '✕');
          delBtn.title = 'Remove ' + (member.name || 'person');
          delBtn.addEventListener('click', function () {
            this.editRoster.splice(index, 1);
            this.dirty = true;
            this.renderRoster();
            this.updateFooter();
          }.bind(this));
          row.appendChild(delBtn);
          return row;
        },
        buildEscalationRow: function (priority) {
          const row = el('div', 'bac-esc-row');
          const label = el('div', 'bac-esc-priority', priority);
          label.style.color = PRIORITY_COLORS[priority];
          row.appendChild(label);

          const steps = Array.isArray(this.editEscalation[priority]) ? this.editEscalation[priority] : [];
          if (steps.length === 0) {
            row.appendChild(el('span', 'bac-esc-step', 'initial notification only'));
          }
          steps.forEach(function (step) {
            const mins = Math.round((step.afterMs || 0) / 60000);
            const repeatMins = step.repeatMs ? Math.round(step.repeatMs / 60000) : 0;
            const text = 'Tier ' + step.tier + ' after ' + mins + 'm' + (repeatMins ? ' · repeat ' + repeatMins + 'm' : '');
            row.appendChild(el('span', 'bac-esc-step', text));
          });
          return row;
        },
        // ---- Shared ----
        setPanel: function (panelId) {
          this.activePanel = panelId;
          this.render();
        },
        saveAll: function () {
          this.emitAction('save', {
            context: 'roster',
            payload: cloneJson(this.editRoster)
          });
          this.emitAction('save', {
            context: 'prefs',
            payload: cloneJson(this.editPrefs)
          });
          this.emitAction('save', {
            context: 'escalation',
            escalation: cloneJson(this.editEscalation)
          });
          this.dirty = false;
          this.updateFooter();
        },
        updateFooter: function () {
          if (this.saveStateEl) {
            this.saveStateEl.textContent = this.dirty ? 'Unsaved changes' : '';
          }
          if (this.saveBtnEl) {
            this.saveBtnEl.disabled = !this.dirty;
          }
        },
        render: function () {
          if (!this.isReady || !this.rootEl) {
            return;
          }
          const activeCount = this.activeAlarms().length;
          const unackedCount = this.activeAlarms().filter(function (a) { return !a.acknowledged; }).length;

          // Segmented tabs
          PANELS.forEach(function (panel) {
            const btn = this.tabEls[panel.id];
            if (!btn) {
              return;
            }
            btn.classList.toggle('active', this.activePanel === panel.id);
            if (panel.id === 'alarms') {
              let count = btn.querySelector('.bac-tab-count');
              if (activeCount > 0) {
                if (!count) {
                  count = el('span', 'bac-tab-count', String(activeCount));
                  btn.appendChild(count);
                } else {
                  count.textContent = String(activeCount);
                }
              } else if (count) {
                count.remove();
              }
            }
          }, this);

          // Body — skip the rebuild while the user is typing in a field so
          // the 15s poll / widget-load sync doesn't steal focus mid-word.
          // Tabs, status pills, and footer still update above/below.
          const ae = document.activeElement;
          const typing = ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.tagName === 'SELECT');
          if (!typing) {
            if (this.activePanel === 'alarms') {
              this.renderAlarms();
            } else if (this.activePanel === 'prefs') {
              this.renderPrefs();
            } else {
              this.renderRoster();
            }
          }

          // Header status pills
          if (this.statusPillEl) {
            this.statusPillEl.className = 'bac-pill' + (unackedCount > 0 ? ' danger' : '');
            this.statusDotEl.className = 'bac-pill-dot' + (unackedCount > 0 ? ' danger' : activeCount > 0 ? ' warn' : '');
            this.statusValueEl.textContent = activeCount === 0
              ? 'All normal'
              : activeCount + ' active · ' + unackedCount + ' unacked';
          }
          if (this.syncPillEl) {
            this.syncValueEl.textContent = this.lastSync ? timeText(new Date(this.lastSync).getTime()) : '—';
          }

          // Footer visibility: only relevant on config panels
          if (this.footerEl) {
            this.footerEl.style.display = this.activePanel !== 'alarms' ? 'flex' : 'none';
          }
          this.updateFooter();
        }
      },
      mounted: function () {
        const self = this;
        ensureCss();
        this.syncFromState();

        const root = this.$el;
        root.classList.add('bac-root');
        this.rootEl = root;
        root.innerHTML = '';

        // ---- header ----
        const header = el('div', 'bac-header');
        header.appendChild(el('div', 'bac-title', this.props && this.props.label ? this.props.label : 'Alarm Control Center'));
        header.appendChild(el('div', 'bac-spacer'));

        // status pills
        this.statusPillEl = el('div', 'bac-pill');
        this.statusDotEl = el('span', 'bac-pill-dot');
        this.statusPillEl.appendChild(this.statusDotEl);
        this.statusPillEl.appendChild(el('span', 'bac-pill-label', 'status'));
        this.statusValueEl = el('span', 'bac-pill-value');
        this.statusPillEl.appendChild(this.statusValueEl);
        header.appendChild(this.statusPillEl);

        this.syncPillEl = el('div', 'bac-pill');
        this.syncPillEl.appendChild(el('span', 'bac-pill-label', 'synced'));
        this.syncValueEl = el('span', 'bac-pill-value');
        this.syncPillEl.appendChild(this.syncValueEl);
        header.appendChild(this.syncPillEl);
        root.appendChild(header);

        // ---- segmented tabs ----
        const tabs = el('div', 'bac-segmented');
        this.tabEls = {};
        PANELS.forEach(function (panel) {
          const btn = el('button', null, panel.label);
          btn.addEventListener('click', function () {
            self.setPanel(panel.id);
          });
          self.tabEls[panel.id] = btn;
          tabs.appendChild(btn);
        });
        root.appendChild(tabs);

        // ---- body ----
        this.bodyEl = el('div', 'bac-body');
        root.appendChild(this.bodyEl);

        // ---- footer (config panels only) ----
        this.footerEl = el('div', 'bac-footer');
        this.saveBtnEl = el('button', 'bac-btn primary', 'Save');
        this.saveBtnEl.addEventListener('click', function () {
          self.saveAll();
        });
        this.footerEl.appendChild(this.saveBtnEl);
        this.saveStateEl = el('div', 'bac-save-state');
        this.footerEl.appendChild(this.saveStateEl);
        const spacer = el('div', 'bac-footer-spacer', 'Signed in as ' + this.user);
        this.footerEl.appendChild(spacer);
        root.appendChild(this.footerEl);

        // Poll the backend for fresh state through the widget-load channel.
        this._pollTimer = setInterval(function () {
          if (self.isReady) {
            self.pollState();
          }
        }, STATE_POLL_MS);

        // Refresh relative ages.
        this._ageTimer = setInterval(function () {
          if (self.isReady && self.activePanel === 'alarms') {
            self.renderAlarms();
          }
        }, AGE_REFRESH_MS);

        this.isReady = true;
        this.render();
      },
      unmounted: function () {
        if (this._pollTimer) {
          clearInterval(this._pollTimer);
          this._pollTimer = null;
        }
        if (this._ageTimer) {
          clearInterval(this._ageTimer);
          this._ageTimer = null;
        }
        if (this._onWidgetLoad && this.$socket) {
          this.$socket.off('widget-load:' + this.id, this._onWidgetLoad);
          this._onWidgetLoad = null;
        }
      },
      render: function () {
        return window.Vue.h('div');
      },
      watch: {
        state: {
          deep: true,
          handler: function () {
            if (!this.isReady) {
              return;
            }
            this.syncFromState();
            this.render();
          }
        }
      }
    };
  }

  var component = componentFactory();

  window[WIDGET_NAME] = window[WIDGET_NAME] || {};
  window[WIDGET_NAME][WIDGET_NAME] = component;
  window[WIDGET_NAME][COMPONENT_NAME] = component;
  window[PACKAGE_NAME] = window[PACKAGE_NAME] || {};
  window[PACKAGE_NAME][WIDGET_NAME] = component;
  window[PACKAGE_NAME][COMPONENT_NAME] = component;
})();