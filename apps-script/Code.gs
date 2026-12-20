/**
 * =====================================================================
 *  POFlow v4.0 — منصة طلبات الشراء
 *  Purchase Request Platform
 *  Built on SRU Secure Access Kit v1.4 — access limited to @sr.edu.sa accounts
 *  E-signature logic = the ICTD Policy Platform model (v3.4), applied to a sequential PO workflow:
 *    · an independent, encrypted signature register for this platform only (sheet «Signers» + private Drive folder)
 *    · images encrypted/decrypted ONLY in the signer's browser (AES-256-GCM, PBKDF2 key from the PIN)
 *    · the server never receives a PIN; it verifies SHA-256(PIN-derived tag + secret pepper), locks after 5 wrong PINs
 *    · every signature stores the SHA-256 of the content it signed; display modes stamp · image · blur
 *    · the last signer's browser renders the final A4 PDF (form + DoA matrix + certificate with QR);
 *      the server archives it, fingerprints it, e-mails it and serves verification (code · QR · PDF fingerprint)
 *  ICTD — ITOC
 * ---------------------------------------------------------------------
 *  Workflow (status codes):
 *    draft → req_sign (requesting manager signs) → proc_review (procurement) ─┬→ returned → (edit) → req_sign …
 *                                                                         └→ signing (sequential chain) ─┬→ approved (final PDF, archive)
 *                                                                                                        └→ rejected (stop, notify) → revise = new version
 *    cancelled (requester before submission · procurement/admin any time before approval)
 *  Project files (bound to the Google Sheet «سجل أوامر الشراء - POFlow»):
 *    Code.gs · Index.html (app) · HowTo.html (كيفية التوقيع) · Logos.html · CompanyLogo.html · PdfFont.html · Denied.html
 *  Deploy: push apps-script/** to ICTSRU/POFlow-server — GitHub Actions + clasp move the existing deployment
 *          to a new version (same /exec URL). Manual: Deploy ▸ Manage deployments ▸ ✏️ ▸ New version
 *          Execute as: Me · Who has access: Anyone within Sulaiman Al Rajhi University
 * =====================================================================
 */

/* ▼▼▼ CONFIG ▼▼▼ */
const APP_NAME       = 'منصة طلبات الشراء';
const APP_NAME_EN    = 'Purchase Request Platform · POFlow';
const APP_SHORT      = 'POFlow';
const APP_VERSION    = '4.0';
const ALLOWED_DOMAIN = 'sr.edu.sa';
const FAVICON_URL    = 'https://ictsru.github.io/PR/assets/poflow-icon-64.png';   // v3.6: platform icon
const TZ             = 'Asia/Riyadh';

/* v1.1 — linked data store (Google Drive ▸ My Drive ▸ POFlow)
   SPREADSHEET_ID  = «سجل أوامر الشراء - POFlow» (the register). '' = the spreadsheet this script is bound to.
   ROOT_FOLDER_ID  = the POFlow folder; the private sub-folders (attachments, encrypted signatures, approved PDFs) are created inside it. */
const SPREADSHEET_ID = '1SGMuJHvyJhgWroQAfhMtTVIxqB1Xhm5BLq_kfEcyMVs';
const ROOT_FOLDER_ID = '1anlqtdCToNwt8QJuAeeINGP9TUd_BrZT';

/* Access (kit v1.4). v1.3: 'LIST' = only active rows of AllowedUsers may open the platform (Admin · Editor · Viewer);
   anyone else sees the access-request screen, which e-mails ACCESS_ADMIN_EMAIL. 'DOMAIN' = every @sr.edu.sa account (DEFAULT_ROLE);
   'LIST' = only active rows of AllowedUsers. */
const ACCESS_MODE          = 'LIST';
const DEFAULT_ROLE         = 'viewer';
const ACCESS_ADMIN_EMAIL   = 'm.elmahdy@sr.edu.sa';   // receives access requests (v1.3)
const OWNER_EMAILS         = ['m.elmahdy@sr.edu.sa'];   // always allowed, always admin
const ACCESS_CACHE_SECONDS = 120;
const LOG_DEDUP_MINUTES    = 30;
const LOG_RETENTION_DAYS   = 180;

/* E-signatures (policy-platform model) */
const SIG_MAX_FAILS = 5;
const SIG_LOCK_MIN  = 15;
const MAX_PDF_B64   = 24000000;
const MAX_ATT_BYTES = 10 * 1024 * 1024;      // per attachment
const MAX_ATTS      = 15;

/* Default access list — added by setupAccessList() (existing rows are kept). */
const DEFAULT_ALLOWED = [
  // [email, name, role, notes]
  ['m.elmahdy@sr.edu.sa', 'Mohamed ElMahdy', 'admin', 'Owner — IT Operations Manager'],
  ['nabounar@sr.edu.sa',  'Nasser Abounar',  'admin', 'CIO']
];
/* ▲▲▲ CONFIG ▲▲▲ */

/* v1.3 — three access roles. Editors flagged «procurement» in AllowedUsers also run procurement (review, route, start).
   admin        = Admin: users, access requests, delegation, settings + everything below
   editor_proc  = Editor + procurement team: all POs, review, return, route, start, finalize
   editor       = Editor: create / edit own requests, sign or reject the steps assigned to his e-mail
   viewer       = Viewer: read-only — all POs, archive, reports, verification, audit trail */
const ROLES   = ['admin', 'editor', 'viewer'];
const ROLE_AR = { admin: 'مدير النظام (Admin)', editor: 'محرر (Editor)', editor_proc: 'محرر · المشتريات (Editor)', viewer: 'مشاهد (Viewer)' };
const STATUS_AR = {
  draft: 'مسودة', req_sign: 'بانتظار توقيع الجهة الطالبة', proc_review: 'قيد مراجعة المشتريات', tech_specs: 'بانتظار المواصفات الفنية', returned: 'معاد للاستكمال',
  signing: 'بانتظار التوقيع', rejected: 'مرفوض', approved: 'مكتمل ومعتمد', cancelled: 'ملغى'
};

/* Sheets */
const SH_PO = 'POs', SH_VER = 'Versions', SH_AUDIT = 'AuditLog', SH_ACCESS = 'AllowedUsers', SH_ACCLOG = 'AccessLog';
const SH_SIGNERS = 'Signers', SH_SIGNED = 'Signed', SH_NOTIFY = 'Notifications', SH_DELEG = 'Delegations', SH_SETTINGS = 'Settings';
const CHUNK = 45000, JSON_COLS = 6;
const PO_HEADERS = ['id', 'version', 'status', 'statusAr', 'serial', 'dept', 'requester', 'requesterEmail', 'subject', 'supplier',
  'total', 'currency', 'currentEmail', 'currentName', 'currentSince', 'targetDate', 'createdAt', 'submittedAt', 'routedAt',
  'approvedAt', 'rejectedAt', 'updatedAt', 'updatedBy'];
const VER_HEADERS = ['id', 'version', 'status', 'savedAt', 'savedBy', 'reason'];
const AUDIT_HEADERS = ['timestamp', 'date', 'time', 'email', 'action', 'poId', 'version', 'step', 'detail', 'result'];
const ACCESS_HEADERS = ['email', 'name', 'role', 'active', 'notes', 'procurement'];
const SH_ACCREQ = 'AccessRequests';
const ACCREQ_HEADERS = ['rid', 'timestamp', 'date', 'time', 'email', 'name', 'role', 'reason', 'status', 'decidedBy', 'decidedAt', 'note'];
const ACCLOG_HEADERS = ['timestamp', 'date', 'time', 'day', 'email', 'result', 'version'];
const SIGNERS_HEADERS = ['id', 'name', 'position', 'org', 'fileId', 'encSalt', 'encIv', 'iter', 'authSalt', 'authHash', 'fails', 'lockUntil', 'status', 'createdBy', 'createdAt', 'updatedAt', 'ownerEmail'];
const SIGNED_HEADERS = ['id', 'version', 'serial', 'subject', 'contentHash', 'fullHash', 'pdfId', 'pdfHash', 'finalizedAt', 'finalizedBy', 'sentTo', 'verifyId'];
const NOTIFY_HEADERS = ['nid', 'timestamp', 'to', 'poId', 'type', 'title', 'read'];
const DELEG_HEADERS = ['did', 'fromEmail', 'toEmail', 'start', 'end', 'active', 'reason', 'createdBy', 'createdAt'];
const DAYS_AR_ = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];

/* Delegation-of-Authority matrix (page 2 of the official form). Editable in Settings ▸ «مسارات العمل». */
const DEFAULT_DOA = {
  cons: [
    { max: 50000,  C: [],                                                          A: 'مدير إدارة المشتريات',              I: [] },
    { max: 100000, C: ['مدير إدارة المستودعات', 'مدير إدارة المشتريات'],            A: 'الرئيس التنفيذي للخدمات المشتركة', I: [] },
    { max: 500000, C: ['مدير إدارة المستودعات', 'مدير إدارة المشتريات', 'الإدارة المالية', 'الجهة الطالبة'], A: 'الرئيس التنفيذي للخدمات المشتركة', I: ['مدير الشركة'] },
    { max: null,   C: ['مدير إدارة المستودعات', 'مدير إدارة المشتريات', 'الإدارة المالية', 'الجهة الطالبة'], A: 'مدير الشركة', I: [] }
  ],
  asset: [
    { max: 50000,  C: [],                                                          A: 'مدير إدارة المرافق',                I: [] },
    { max: 100000, C: ['مدير إدارة المرافق'],                                       A: 'الرئيس التنفيذي للخدمات المشتركة', I: [] },
    { max: null,   C: ['مدير إدارة المرافق', 'مدير إدارة المشتريات', 'الإدارة المالية', 'الجهة الطالبة'], A: 'مدير الشركة', I: [] }
  ]
};
const DEFAULT_SETTINGS = {
  PROC_EMAILS: '',                 // procurement inbox (comma separated) — receives submissions, rejections, final PDFs
  ESCALATE_EMAIL: '',              // escalation contact when a step exceeds the target
  MAIL_FROM: 'itoc@sr.edu.sa',     // used if it is a Gmail alias of the script owner; otherwise the owner's address
  REMIND_HOURS: '24',              // reminder to the current signer after N hours without action
  ESCALATE_DAYS: '3',              // escalate after N days on one step (or when the target date passes)
  TARGET_DAYS: '5',                // default target for completing approvals (days after routing)
  APP_URL: '',
  UI_DEFAULT: 'classic',           // v4.0: default UI for users who have not chosen — 'classic' (v3.8 look, default again) | 'min' (simplified)                     // v3.3: public Web App /exec URL for links (empty = the pinned WEB_APP_URL)
  CURRENCY: 'SAR',
  COMPANY_AR: 'شركة سليمان بن عبدالعزيز الراجحي للتعليم والتنمية',
  COMPANY_EN: 'Sulaiman Bin Abdul Aziz Al-Rajhi Educational and Development Company',
  RETENTION_YEARS: '10',
  POSITIONS: JSON.stringify([      // position directory used by the DoA suggestion: title → signer e-mail
    { title: 'مدير إدارة المشتريات', email: '', name: '' },
    { title: 'مدير إدارة المستودعات', email: '', name: '' },
    { title: 'مدير إدارة المرافق', email: '', name: '' },
    { title: 'الإدارة المالية', email: '', name: '' },
    { title: 'الرئيس التنفيذي للخدمات المشتركة', email: '', name: '' },
    { title: 'مدير الشركة', email: '', name: '' }
  ]),
  DOA: JSON.stringify(DEFAULT_DOA),
  DEPTS: JSON.stringify(['الإدارة التنفيذية للاتصالات وتقنية المعلومات', 'إدارة المرافق', 'إدارة المستودعات', 'الإدارة المالية', 'إدارة الموارد البشرية', 'عمادة شؤون الطلاب', 'عمادة القبول والتسجيل']),
  BUDGETS: JSON.stringify([]),
  DIGITAL_PROVIDER: ''             // reserved: qualified digital-signature provider (future integration)
};
const DEFAULT_SIG_MODE = 'image';
const MODES_ = ['stamp', 'image', 'blur'];

/* =============================== Web app =============================== */

function doGet(e) {
  const p = (e && e.parameter) || {};
  try { setup_(); ensureInstalled_(); } catch (err) { console.error('install ' + err); }
  const email = currentEmail_();
  const status = accessStatus_(email);
  if (status !== 'ok') {
    logAccess_(email || '(unknown)', status === 'list' ? 'not-listed' : 'denied');
    const deny = { app: APP_NAME, appEn: APP_NAME_EN, version: APP_VERSION, email: email || '', reason: status, admin: ACCESS_ADMIN_EMAIL,
                   pending: status === 'list' ? !!pendingRequestOf_(email) : false };
    const dh = HtmlService.createHtmlOutputFromFile('Denied').getContent()
      .replace('<script src="config.js"></script>', function () { return '<script>window.DENY=' + safeJson_(deny) + ';window.BOOT={params:' + safeJson_(uiPrefs_(p)) + '};</script>' + include('I18n') + include('Logos'); });
    const dOut = HtmlService.createHtmlOutput(dh).setTitle(APP_NAME + ' | طلب صلاحية الدخول').addMetaTag('viewport', 'width=device-width, initial-scale=1');
    if (FAVICON_URL) dOut.setFaviconUrl(FAVICON_URL);
    return dOut;
  }
  logAccess_(email, 'granted');
  setup_();
  const page = String(p.page || '').toLowerCase();
  if (page === 'howto') {
    let reqs = [];   // v3.2: the requests this user may see, for the «تتبّع طلبك» drop-down
    try { reqs = list_(email, userInfo_(email).role).map(function (x) { return { id: x.id, subject: x.subject, status: x.status, st: STATUS_AR[x.status] || x.status, dept: x.dept }; }).sort(function (a, b) { return a.id < b.id ? 1 : -1; }).slice(0, 500); } catch (err) {}
    const hh = HtmlService.createHtmlOutputFromFile('HowTo').getContent()
      .replace('</head>', function () { return '<script>window.BOOT={params:' + safeJson_(uiPrefs_(p)) + ',appUrl:' + safeJson_(appUrl_() || '') + ',requests:' + safeJson_(reqs) + '};</script>' + include('I18n') + include('Flow') + '</head>'; });
    const h = HtmlService.createHtmlOutput(hh).setTitle('كيفية التوقيع | ' + APP_SHORT).addMetaTag('viewport', 'width=device-width, initial-scale=1');
    if (FAVICON_URL) h.setFaviconUrl(FAVICON_URL);
    return h;
  }
  const info = userInfo_(email);
  const params = {};
  ['po', 'page', 'verify', 'version', 'lang', 'theme'].forEach(function (k) { if (p[k] != null) params[k] = String(p[k]).slice(0, 60); });
  if (/^(min|classic)$/.test(p.ui || '')) params.ui = p.ui;   // v3.9: ?ui=classic|min forces the interface
  const boot = {
    gas: true, app: APP_NAME, appEn: APP_NAME_EN, short: APP_SHORT, version: APP_VERSION,
    user: email, name: info.name, role: info.role, roleAr: ROLE_AR[info.role], perms: perms_(info.role),
    principals: principals_(email), baseUrl: appUrl_(), params: params,
    statusAr: STATUS_AR, settings: publicSettings_(),
    pendingRequests: perms_(info.role).admin ? accessRequests_().filter(function (x) { return x.status === 'pending'; }).length : 0,
    sheetUrl: perms_(info.role).admin ? sheetUrl_() : '', folderUrl: perms_(info.role).admin && ROOT_FOLDER_ID ? 'https://drive.google.com/drive/folders/' + ROOT_FOLDER_ID : ''
  };
  const inject = '<script>window.BOOT=' + safeJson_(boot) + ';</script>' + include('I18n') + include('Flow') + include('Logos') + include('CompanyLogo') + include('PdfFont');
  const html = HtmlService.createHtmlOutputFromFile('Index').getContent()
    .replace('<script src="config.js"></script>', function () { return inject; });
  const out = HtmlService.createHtmlOutput(html).setTitle(APP_NAME + ' | ' + APP_SHORT).addMetaTag('viewport', 'width=device-width, initial-scale=1');
  if (FAVICON_URL) out.setFaviconUrl(FAVICON_URL);
  return out;
}

/** Single entry point for the page (google.script.run.poApi). The account is re-checked on every call. */
function poApi(req) {
  const email = requireSruUser_();
  req = req || {};
  try {
    setup_();
    const role = userInfo_(email).role, P = perms_(role);
    const need = ACTION_PERM_[req.action];
    if (need && !P[need]) return { ok: false, error: 'forbidden', msg: 'هذه العملية غير متاحة لصلاحيتك (' + ROLE_AR[role] + ')' };
    switch (req.action) {
      case 'ping':          return { ok: true, version: 'v' + APP_VERSION, user: email, role: role };
      case 'list':          return { ok: true, items: list_(email, role), now: new Date().toISOString() };
      case 'get':           return get_(email, role, req.id, req.version);
      case 'versions':      return { ok: true, items: versions_(email, role, req.id) };
      case 'save':          return save_(email, role, req);
      case 'submit':        return submit_(email, role, req);
      case 'cancel':        return cancel_(email, role, req);
      case 'return':        return return_(email, role, req);
      case 'route':         return route_(email, role, req);
      case 'editSteps':     return editSteps_(email, role, req);
      case 'sign':          return signStep_(email, role, req);
      case 'reject':        return rejectStep_(email, role, req);
      case 'unsign':        return unsignStep_(email, role, req);
      case 'revise':        return revise_(email, role, req);
      case 'upload':        return upload_(email, role, req);
      case 'attachment':    return attachment_(email, role, req);
      case 'removeAtt':     return removeAtt_(email, role, req);
      case 'toSpecs':       return toSpecs_(email, role, req);
      case 'specsSave':     return specsSave_(email, role, req);
      case 'specsRecall':   return specsRecall_(email, role, req);
      /* v3.1 · documents to sign (added by procurement, with their own signers) */
      case 'docAdd':        return docAdd_(email, role, req);
      case 'docSign':       return docSign_(email, role, req);
      case 'docReject':     return docReject_(email, role, req);
      case 'docCancel':     return docCancel_(email, role, req);
      case 'docFile':       return docFile_(email, role, req);
      /* signature register (policy-platform model) */
      case 'sigs':          return { ok: true, items: mySigs_(email), admin: P.admin, all: P.admin ? allSigs_() : [], displayDefault: displayDefault_() };
      case 'sigAdd':        return sigAdd_(email, req);
      case 'sigUnlock':     return sigUnlock_(email, req);
      case 'sigPin':        return sigPin_(email, req);
      case 'sigDelete':     return sigDelete_(email, req);
      case 'sigShow':       return sigShow_(email, role, req);
      case 'setDisplay':    return setDisplay_(email, role, req);
      case 'setDefaultDisplay': return setDefaultDisplay_(email, req);
      case 'finalImages':   return finalImages_(email, role, req);
      case 'vtoken':        return vtoken_(email, role, req);
      case 'finalize':      return finalize_(email, role, req);
      case 'finalPdf':      return finalPdf_(email, role, req);
      case 'verify':        return verifyById_(email, req.id);
      case 'verifyHash':    return verifyByHash_(email, req.hash);
      /* notifications · admin */
      case 'notifications': return { ok: true, items: notifications_(email) };
      case 'markRead':      return markRead_(email, req);
      case 'users':         return { ok: true, items: usersList_() };
      case 'userSave':      return userSave_(email, req);
      case 'accessRequests': return { ok: true, items: accessRequests_() };
      case 'accessDecide':  return accessDecide_(email, req);
      case 'delegations':   return { ok: true, items: delegations_() };
      case 'delegationSave': return delegationSave_(email, req);
      case 'settings':      return { ok: true, settings: settingsAll_() };
      case 'settingsSave':  return settingsSave_(email, req);
      case 'audit':         return { ok: true, items: audit_(req) };
      case 'remindNow':     return { ok: true, sent: remindPending() };
      default:              return { ok: false, error: 'unknown action' };
    }
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
}

/* =============================== Roles =============================== */

function perms_(role) {
  const r = String(role || ''), ad = r === 'admin', pr = ad || r === 'editor_proc', ed = pr || r === 'editor';
  return { admin: ad, procurement: pr, create: ed, sign: ed, viewAll: pr || r === 'viewer', audit: pr || r === 'viewer', viewer: r === 'viewer' };
}
const ACTION_PERM_ = {
  save: 'create', submit: 'create', revise: 'create', upload: 'create', removeAtt: 'create',
  docAdd: 'procurement', docCancel: 'procurement', docSign: 'sign', docReject: 'sign',
  'return': 'procurement', toSpecs: 'procurement', specsRecall: 'procurement', route: 'procurement', editSteps: 'procurement', setDisplay: 'procurement',
  sign: 'sign', reject: 'sign', unsign: 'sign', sigAdd: 'sign', sigUnlock: 'sign', sigPin: 'sign', sigDelete: 'sign', sigShow: 'sign',
  users: 'admin', userSave: 'admin', accessRequests: 'admin', accessDecide: 'admin', delegations: 'admin', delegationSave: 'admin', settingsSave: 'admin', setDefaultDisplay: 'admin', remindNow: 'admin',
  audit: 'audit'
};
/** v1.3: admin · editor · viewer (legacy v1.0–1.2 values are mapped; anything unknown = viewer). */
function normRole_(v) {
  const r = String(v || '').trim().toLowerCase().replace(/[\s_-]+/g, '');
  if (r === 'admin' || r === 'administrator') return 'admin';
  if (['editor', 'procurement', 'purchasing', 'requester', 'requestor', 'signer', 'approver', 'user', 'super', 'superuser'].indexOf(r) > -1) return 'editor';
  return 'viewer';
}
function isTrue_(v) { return v === true || String(v).toUpperCase() === 'TRUE'; }

/* =============================== Access =============================== */

function currentEmail_() { return String(Session.getActiveUser().getEmail() || '').toLowerCase(); }
function isAllowed_(email) { return !!email && email.endsWith('@' + ALLOWED_DOMAIN); }
function isOwner_(email) { return OWNER_EMAILS.map(norm_).indexOf(norm_(email)) !== -1; }
function requireSruUser_() {
  const email = currentEmail_(), st = accessStatus_(email);
  if (st === 'domain') throw new Error('غير مصرح — الدخول لمنسوبي الجامعة فقط');
  if (st === 'list') throw new Error('غير مصرح — حسابك غير مضاف إلى قائمة المصرّح لهم');
  return email;
}
function accessStatus_(email) {
  if (!isAllowed_(email)) return 'domain';
  if (ACCESS_MODE !== 'LIST' || isOwner_(email)) return 'ok';
  return aclMap_()[email] ? 'ok' : 'list';
}
/** Effective role used by perms_(): admin · editor_proc · editor · viewer. */
function userInfo_(email) {
  const r = aclMap_()[email];
  if (isOwner_(email)) return { role: 'admin', name: (r && r.name) || '' };
  if (!r) return { role: ACCESS_MODE === 'LIST' ? 'viewer' : DEFAULT_ROLE, name: '' };
  return { role: r.role === 'editor' && r.proc ? 'editor_proc' : r.role, name: r.name };
}
function aclMap_() {
  const cache = CacheService.getScriptCache(), hit = cache.get('po_acl_v2');
  if (hit) return JSON.parse(hit);
  const map = {};
  try {
    const sh = sheet_(SH_ACCESS);
    if (sh.getLastRow() > 1) sh.getRange(2, 1, sh.getLastRow() - 1, 6).getValues()
      .filter(function (r) { return r[0] && r[3] !== false && String(r[3]).toUpperCase() !== 'FALSE'; })
      .forEach(function (r) { map[norm_(r[0])] = { name: String(r[1] || ''), role: normRole_(r[2]), proc: isTrue_(r[5]) || /procurement|purchasing/i.test(String(r[2])) }; });
  } catch (e) { console.error('aclMap_ ' + e); }
  cache.put('po_acl_v2', JSON.stringify(map), ACCESS_CACHE_SECONDS);
  return map;
}
function logAccess_(email, result) {
  try {
    const sh = sheet_(SH_ACCLOG), now = new Date();
    if (LOG_DEDUP_MINUTES > 0 && result === 'granted') {
      const c = CacheService.getScriptCache(), k = 'acc_' + email;
      if (c.get(k)) return;
      c.put(k, '1', LOG_DEDUP_MINUTES * 60);
    }
    sh.appendRow([now, fmt_(now, 'yyyy-MM-dd'), fmt_(now, 'HH:mm:ss'), DAYS_AR_[now.getDay()], email, result, 'v' + APP_VERSION]);
  } catch (e) { console.error('logAccess_ ' + e); }
}
/** Run once: creates AllowedUsers with the default list. */
function setupAccessList() {
  setup_();
  const sh = sheet_(SH_ACCESS);
  const have = sh.getLastRow() > 1 ? sh.getRange(2, 1, sh.getLastRow() - 1, 1).getValues().map(function (r) { return norm_(r[0]); }) : [];
  DEFAULT_ALLOWED.forEach(function (u) { if (have.indexOf(norm_(u[0])) === -1) sh.appendRow([u[0], u[1], u[2], true, u[3], false]); });
  CacheService.getScriptCache().remove('po_acl_v2');
  return 'AllowedUsers ready';
}
/** Admin housekeeping: delete AccessLog rows older than LOG_RETENTION_DAYS. */
function purgeOldLogs() {
  const sh = sheet_(SH_ACCLOG), n = sh.getLastRow() - 1;
  if (n < 1) return 0;
  const lim = Date.now() - LOG_RETENTION_DAYS * 864e5, vals = sh.getRange(2, 1, n, 1).getValues();
  let k = 0; while (k < vals.length && new Date(vals[k][0]).getTime() < lim) k++;
  if (k) sh.deleteRows(2, k);
  return k;
}

/* =============================== Setup =============================== */

let SS_CACHE_ = null;
function ss_() { return SS_CACHE_ || (SS_CACHE_ = SPREADSHEET_ID ? SpreadsheetApp.openById(SPREADSHEET_ID) : SpreadsheetApp.getActiveSpreadsheet()); }
function sheetUrl_() { return 'https://docs.google.com/spreadsheets/d/' + ss_().getId() + '/edit'; }
function sheet_(name) { setup_(); return ss_().getSheetByName(name); }
let SETUP_DONE_ = false;
function setup_() {
  if (SETUP_DONE_) return;
  const ss = ss_();
  const defs = [
    [SH_PO, PO_HEADERS.concat(jsonHeaders_())], [SH_VER, VER_HEADERS.concat(jsonHeaders_())], [SH_AUDIT, AUDIT_HEADERS],
    [SH_ACCESS, ACCESS_HEADERS], [SH_ACCLOG, ACCLOG_HEADERS], [SH_SIGNERS, SIGNERS_HEADERS], [SH_SIGNED, SIGNED_HEADERS],
    [SH_NOTIFY, NOTIFY_HEADERS], [SH_ACCREQ, ACCREQ_HEADERS], [SH_DELEG, DELEG_HEADERS], [SH_SETTINGS, ['key', 'value', 'updatedAt', 'updatedBy']]
  ];
  defs.forEach(function (x) {
    let sh = ss.getSheetByName(x[0]);
    if (!sh) {
      sh = ss.insertSheet(x[0]);
      sh.getRange(1, 1, 1, x[1].length).setValues([x[1]]).setFontWeight('bold').setBackground('#501e8c').setFontColor('#ffffff');
      sh.setFrozenRows(1);
      try { sh.setRightToLeft(true); } catch (e) {}
      try { sh.getRange(1, 1, sh.getMaxRows(), x[1].length).setNumberFormat('@'); } catch (e) {}
      if (x[0] === SH_SIGNERS) try { sh.hideColumns(5, 6); } catch (e) {}
      if (x[0] === SH_AUDIT) protectSheet_(sh);
      if (x[0] === SH_SETTINGS) Object.keys(DEFAULT_SETTINGS).forEach(function (k) { sh.appendRow([k, DEFAULT_SETTINGS[k], new Date().toISOString(), 'setup']); });
    }
  });
  // v1.3 migration: AllowedUsers gets the «procurement» column; legacy role values are mapped by normRole_()
  try { const ac = ss.getSheetByName(SH_ACCESS); if (ac.getLastColumn() < ACCESS_HEADERS.length) ac.getRange(1, 1, 1, ACCESS_HEADERS.length).setValues([ACCESS_HEADERS]).setFontWeight('bold').setBackground('#501e8c').setFontColor('#ffffff'); } catch (e) {}
  SETUP_DONE_ = true;
}
function jsonHeaders_() { const a = []; for (let i = 1; i <= JSON_COLS; i++) a.push('JSON_' + i); return a; }
/** The audit trail is append-only by the script; the tab is protected so editors of the spreadsheet cannot change it. */
function protectSheet_(sh) {
  try {
    const p = sh.protect().setDescription('POFlow audit trail — append-only (script)');
    p.removeEditors(p.getEditors()); if (p.canDomainEdit()) p.setDomainEdit(false);
  } catch (e) { console.error('protect ' + e); }
}
/** v1.4 — self-install after every new version (auto-deploy from GitHub): the first request after a deploy
 *  creates/migrates the sheets, seeds AllowedUsers, creates the private folders and the secret pepper,
 *  installs the hourly reminder trigger and removes the empty default tab. Runs once per APP_VERSION. */
function ensureInstalled_() {
  const props = PropertiesService.getScriptProperties();
  if (props.getProperty('INSTALLED_VERSION') === APP_VERSION) return;
  const lock = LockService.getScriptLock(); if (!lock.tryLock(10000)) return;
  try {
    if (props.getProperty('INSTALLED_VERSION') === APP_VERSION) return;
    const from = props.getProperty('INSTALLED_VERSION') || '—';
    setupAccessList(); sigFolder_(); finalFolder_(); attFolder_(); imgFolder_(); pepper_();
    try { if (!ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === 'remindPending'; })) ScriptApp.newTrigger('remindPending').timeBased().everyHours(1).create(); }
    catch (e) { console.error('trigger ' + e); }
    try {
      const ss = ss_();
      ['Sheet1', 'الورقة1', 'ورقة1'].forEach(function (n) { const sh = ss.getSheetByName(n); if (sh && sh.getLastRow() === 0 && ss.getSheets().length > 1) ss.deleteSheet(sh); });
    } catch (e) {}
    props.setProperty('INSTALLED_VERSION', APP_VERSION);
    audit_log_('system', { action: 'install', detail: 'v' + from + ' → v' + APP_VERSION });
  } finally { lock.releaseLock(); }
}
/** Optional, run once from the editor: sheets, folders, pepper, access list, reminder trigger. */
function setup() {
  setup_(); setupAccessList(); sigFolder_(); finalFolder_(); attFolder_(); pepper_(); setupTriggers();
  return 'POFlow v' + APP_VERSION + ' ready';
}
/** Hourly reminder/escalation trigger (idempotent). */
function setupTriggers() {
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'remindPending') ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('remindPending').timeBased().everyHours(1).create();
  return 'trigger: remindPending hourly';
}
function onOpen() {
  try {
    SpreadsheetApp.getUi().createMenu('POFlow')
      .addItem('إعداد المنصة (مرة واحدة)', 'setup')
      .addItem('إرسال التذكيرات الآن', 'remindPending')
      .addItem('حذف سجلات الدخول القديمة', 'purgeOldLogs')
      .addItem('رابط المنصة', 'showWebAppUrl').addToUi();
  } catch (e) {}
}
function showWebAppUrl() { const u = appUrl_() + '\n(getService: ' + ScriptApp.getService().getUrl() + ')'; try { SpreadsheetApp.getUi().alert(u); } catch (e) {} return u; }

/* =============================== Settings =============================== */

function settingsAll_() {
  const c = CacheService.getScriptCache(), hit = c.get('po_settings_v1');
  if (hit) return JSON.parse(hit);
  const out = Object.assign({}, DEFAULT_SETTINGS), sh = sheet_(SH_SETTINGS);
  if (sh.getLastRow() > 1) sh.getRange(2, 1, sh.getLastRow() - 1, 2).getValues().forEach(function (r) { if (r[0]) out[String(r[0])] = String(r[1]); });
  c.put('po_settings_v1', JSON.stringify(out), 300);
  return out;
}
function setting_(k) { return settingsAll_()[k]; }
function settingJson_(k, dflt) { try { return JSON.parse(setting_(k)); } catch (e) { return dflt; } }
function publicSettings_() {
  const s = settingsAll_();
  return { CURRENCY: s.CURRENCY, COMPANY_AR: s.COMPANY_AR, COMPANY_EN: s.COMPANY_EN, TARGET_DAYS: s.TARGET_DAYS, UI_DEFAULT: s.UI_DEFAULT === 'min' ? 'min' : 'classic',
           DOA: settingJson_('DOA', DEFAULT_DOA), POSITIONS: settingJson_('POSITIONS', []), DEPTS: settingJson_('DEPTS', []),
           BUDGETS: settingJson_('BUDGETS', []), sigDefault: displayDefault_() };
}
function settingsSave_(email, p) {
  const vals = p.settings || {};
  const lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    const sh = sheet_(SH_SETTINGS), n = Math.max(sh.getLastRow() - 1, 0);
    const keys = n ? sh.getRange(2, 1, n, 1).getValues().map(function (r) { return String(r[0]); }) : [];
    Object.keys(vals).forEach(function (k) {
      if (!(k in DEFAULT_SETTINGS)) return;
      let v = vals[k];
      if (['POSITIONS', 'DOA', 'DEPTS', 'BUDGETS'].indexOf(k) > -1) { v = typeof v === 'string' ? v : JSON.stringify(v); JSON.parse(v); }
      v = String(v).slice(0, 40000);
      const i = keys.indexOf(k), now = new Date().toISOString();
      if (i > -1) sh.getRange(i + 2, 2, 1, 3).setValues([[v, now, email]]); else { sh.appendRow([k, v, now, email]); keys.push(k); }
    });
    CacheService.getScriptCache().remove('po_settings_v1');
    audit_log_(email, { action: 'settings-save', detail: Object.keys(vals).join(', ') });
    return { ok: true, settings: settingsAll_() };
  } finally { lock.releaseLock(); }
}

/* =============================== Users & delegation =============================== */

function usersList_() {
  const sh = sheet_(SH_ACCESS), n = Math.max(sh.getLastRow() - 1, 0);
  return (n ? sh.getRange(2, 1, n, 6).getValues() : []).filter(function (r) { return String(r[0]).trim(); }).map(function (r) {
    const e = norm_(r[0]), own = isOwner_(e), role = own ? 'admin' : normRole_(r[2]);
    return { email: e, name: String(r[1] || ''), role: role, procurement: role === 'editor' && (isTrue_(r[5]) || /procurement|purchasing/i.test(String(r[2]))),
             active: own || !(r[3] === false || String(r[3]).toUpperCase() === 'FALSE'), notes: String(r[4] || ''), owner: own };
  });
}
function userSave_(email, p) {
  const e = norm_(p.email);
  if (!isAllowed_(e)) throw new Error('البريد يجب أن يكون حسابًا جامعيًا @' + ALLOWED_DOMAIN);
  const role = normRole_(p.role), active = p.active !== false;
  if (isOwner_(e) && (role !== 'admin' || !active)) throw new Error('لا يمكن تغيير صلاحية مالك المنصة أو إيقافه');
  if (e === email && (role !== 'admin' || !active)) throw new Error('لا يمكنك خفض صلاحيتك أو إيقاف حسابك بنفسك');
  const lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    const sh = sheet_(SH_ACCESS), n = Math.max(sh.getLastRow() - 1, 0), vals = n ? sh.getRange(2, 1, n, 6).getValues() : [];
    let row = 0; for (let i = 0; i < vals.length; i++) if (norm_(vals[i][0]) === e) { row = i + 2; break; }
    const isNew = !row; if (!row) row = sh.getLastRow() + 1;
    const cur = vals[row - 2] || ['', '', '', '', '', false];
    const proc = role === 'editor' && (p.procurement != null ? !!p.procurement : isTrue_(cur[5]));
    sh.getRange(row, 1, 1, 6).setValues([[e, p.name != null ? clean_(p.name, 120) : cur[1], role, active, p.notes != null ? clean_(p.notes, 300) : cur[4], proc]]);
    CacheService.getScriptCache().remove('po_acl_v2');
    audit_log_(email, { action: isNew ? 'user-add' : 'user-update', detail: e + ' → ' + role + (proc ? ' + procurement' : '') + (active ? '' : ' (موقوف)') });
    return { ok: true, items: usersList_() };
  } finally { lock.releaseLock(); }
}
/* ======================= Access requests (v1.3) =======================
 *  A signed-in @sr.edu.sa account that is not on the access list sees «طلب صلاحية الدخول».
 *  requestAccess() is the ONLY server function callable without access: it records the request
 *  (sheet AccessRequests) and e-mails ACCESS_ADMIN_EMAIL; the admin approves or rejects it in «المستخدمون».
 * ===================================================================== */
function accessRequests_() {
  const sh = sheet_(SH_ACCREQ), n = Math.max(sh.getLastRow() - 1, 0);
  return (n ? sh.getRange(2, 1, n, ACCREQ_HEADERS.length).getDisplayValues() : []).map(function (r) {
    const o = {}; ACCREQ_HEADERS.forEach(function (k, i) { o[k] = r[i]; }); return o;
  }).reverse();
}
function pendingRequestOf_(email) { try { return accessRequests_().filter(function (x) { return norm_(x.email) === norm_(email) && x.status === 'pending'; })[0] || null; } catch (e) { return null; } }
/** Called from the access-request screen (google.script.run.requestAccess). */
function requestAccess(p) {
  p = p || {};
  const email = currentEmail_();
  if (!isAllowed_(email)) throw new Error('الطلب متاح لحسابات الجامعة @' + ALLOWED_DOMAIN + ' فقط');
  if (accessStatus_(email) === 'ok') return { ok: true, already: true };
  const prev = pendingRequestOf_(email);
  if (prev) return { ok: true, pending: true, at: prev.timestamp };
  const name = clean_(p.name, 120), role = ['editor', 'viewer'].indexOf(String(p.role)) > -1 ? String(p.role) : 'viewer', reason = clean_(p.reason, 600);
  if (!name) throw new Error('اكتب اسمك');
  if (reason.length < 5) throw new Error('اكتب سبب طلب الصلاحية');
  const lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    const now = new Date(), rid = Utilities.getUuid().slice(0, 8);
    sheet_(SH_ACCREQ).appendRow([rid, now.toISOString(), fmt_(now, 'yyyy-MM-dd'), fmt_(now, 'HH:mm:ss'), email, name, role, reason, 'pending', '', '', '']);
    audit_log_(email, { action: 'access-request', detail: role + ' · ' + reason });
    const url = appUrl_() + '?page=users';
    const mail = buildMail_({ type: 'access', title: 'طلب صلاحية دخول إلى منصة طلبات الشراء', intro: 'طلب المستخدم التالي صلاحية الدخول إلى المنصة. يمكنكم الموافقة مع اختيار الصلاحية، أو الرفض مع ذكر السبب، من شاشة «المستخدمون والصلاحيات».',
      box: { label: 'سبب الطلب', text: reason, tone: 'brand' }, cta: { label: 'مراجعة الطلب في «المستخدمون والصلاحيات»', url: url },
      codes: [{ label: 'البريد الجامعي', value: email }], foot: 'الاسم: ' + name + ' · الصلاحية المطلوبة: ' + ROLE_AR[role] + ' · ' + fmt_(now, 'yyyy-MM-dd HH:mm') });
    sendMail_([ACCESS_ADMIN_EMAIL], 'طلب صلاحية دخول — ' + name + ' | POFlow', mail.html, null, mail.text);
    return { ok: true, sent: true, rid: rid };
  } finally { lock.releaseLock(); }
}
/** Admin: approve (adds the user with the chosen role) or reject an access request; the requester is e-mailed. */
function accessDecide_(email, p) {
  const sh = sheet_(SH_ACCREQ), all = accessRequests_().slice().reverse();
  const i = all.map(function (x) { return x.rid; }).indexOf(String(p.rid)); if (i < 0) throw new Error('الطلب غير موجود');
  const r = all[i]; if (r.status !== 'pending') throw new Error('تمت معالجة هذا الطلب مسبقًا');
  const approve = p.decision === 'approve', role = normRole_(p.role || r.role), note = clean_(p.note, 300);
  if (approve) userSave_(email, { email: r.email, name: r.name, role: role, active: true, procurement: !!p.procurement, notes: 'طلب دخول ' + r.date });
  sh.getRange(i + 2, 9, 1, 4).setValues([[approve ? 'approved' : 'rejected', email, new Date().toISOString(), note]]);
  audit_log_(email, { action: approve ? 'access-approve' : 'access-reject', detail: r.email + (approve ? ' → ' + role : '') + (note ? ' · ' + note : '') });
  const url = appUrl_();
  const roleTx = ROLE_AR[role === 'editor' && p.procurement ? 'editor_proc' : role];
  const dm = approve
    ? buildMail_({ type: 'access-ok', title: 'تمت الموافقة على صلاحية الدخول', intro: 'مرحبًا ' + r.name + '،\nتمت الموافقة على طلبكم، ويمكنكم الآن الدخول إلى منصة طلبات الشراء بحسابكم الجامعي من الرابط نفسه.', box: { label: 'الصلاحية الممنوحة', text: roleTx, tone: 'ok' }, cta: { label: 'الدخول إلى المنصة', url: url }, link2: { label: 'كيفية التوقيع', url: url + '?page=howto' } })
    : buildMail_({ type: 'access-no', title: 'لم تتم الموافقة على طلب صلاحية الدخول', intro: 'مرحبًا ' + r.name + '،\nنفيدكم بأنه لم تتم الموافقة على طلب صلاحية الدخول إلى منصة طلبات الشراء.', box: note ? { label: 'الملاحظة', text: note, tone: 'grey' } : null, foot: 'للاستفسار تواصلوا مع مدير المنصة ' + ACCESS_ADMIN_EMAIL + '.' });
  sendMail_([r.email], (approve ? 'تمت الموافقة على صلاحية الدخول' : 'لم تتم الموافقة على طلب صلاحية الدخول') + ' | POFlow', dm.html, null, dm.text);
  return { ok: true, items: accessRequests_(), users: usersList_() };
}

function delegations_() {
  const sh = sheet_(SH_DELEG), n = Math.max(sh.getLastRow() - 1, 0);
  return (n ? sh.getRange(2, 1, n, DELEG_HEADERS.length).getDisplayValues() : []).map(function (r) {
    const o = {}; DELEG_HEADERS.forEach(function (k, i) { o[k] = r[i]; }); o.active = String(o.active).toUpperCase() !== 'FALSE'; return o;
  });
}
/** Admin: a temporary, dated delegation of signing authority (recorded in the audit trail). */
function delegationSave_(email, p) {
  const lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    const sh = sheet_(SH_DELEG);
    if (p.did) {
      const all = delegations_(), i = all.map(function (d) { return d.did; }).indexOf(String(p.did));
      if (i < 0) throw new Error('التفويض غير موجود');
      sh.getRange(i + 2, 6).setValue(p.active ? 'TRUE' : 'FALSE');
      audit_log_(email, { action: p.active ? 'delegation-on' : 'delegation-off', detail: all[i].fromEmail + ' → ' + all[i].toEmail });
      return { ok: true, items: delegations_() };
    }
    const from = norm_(p.fromEmail), to = norm_(p.toEmail);
    if (!isAllowed_(from) || !isAllowed_(to)) throw new Error('البريدان يجب أن يكونا حسابين جامعيين');
    if (from === to) throw new Error('لا يمكن التفويض للشخص نفسه');
    const st = String(p.start || '').slice(0, 10), en = String(p.end || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(st) || !/^\d{4}-\d{2}-\d{2}$/.test(en) || en < st) throw new Error('حدّد فترة تفويض صحيحة');
    const did = Utilities.getUuid().slice(0, 8);
    sh.appendRow([did, from, to, st, en, 'TRUE', clean_(p.reason, 200), email, new Date().toISOString()]);
    audit_log_(email, { action: 'delegation-add', detail: from + ' → ' + to + ' (' + st + ' … ' + en + ')' });
    return { ok: true, items: delegations_() };
  } finally { lock.releaseLock(); }
}
/** E-mails this user may act for today: himself + everyone who delegated to him (active, in date). */
function principals_(email) {
  const today = fmt_(new Date(), 'yyyy-MM-dd'), out = [email];
  try { delegations_().forEach(function (d) { if (d.active && norm_(d.toEmail) === email && d.start <= today && d.end >= today) out.push(norm_(d.fromEmail)); }); } catch (e) {}
  return out.filter(function (x, i, a) { return a.indexOf(x) === i; });
}

/* =============================== PO register =============================== */

function blank_() {
  return {
    meta: { id: '', version: '1.0', status: 'draft', serial: '', date: fmt_(new Date(), 'yyyy-MM-dd'), dept: '', budget: '', subject: '',
            supplier: '', supplierContact: '', currency: setting_('CURRENCY') || 'SAR', notes: '', terms: '', requester: '', requesterEmail: '',
            procNote: '', targetDate: '', sigDisplay: '', createdAt: '', createdBy: '', submittedAt: '', routedAt: '', approvedAt: '', rejectedAt: '', prevVersion: '' },
    consumables: [], assets: [], attachments: [], steps: [], history: []
  };
}
function nextId_() {
  const lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    const y = fmt_(new Date(), 'yyyy'), k = 'PO_SEQ_' + y, props = PropertiesService.getScriptProperties();
    const n = Number(props.getProperty(k) || 0) + 1; props.setProperty(k, String(n));
    return 'PR-' + y + '-' + ('000' + n).slice(-4);
  } finally { lock.releaseLock(); }
}
function readJson_(sh, row, first) {
  const parts = sh.getRange(row, first, 1, JSON_COLS).getValues()[0].join('');
  return parts ? JSON.parse(parts) : null;
}
function chunk_(s) { const a = []; for (let i = 0; i < JSON_COLS; i++) a.push(s.slice(i * CHUNK, (i + 1) * CHUNK)); if (s.length > CHUNK * JSON_COLS) throw new Error('حجم طلب الشراء كبير جدًا'); return a; }
function findRow_(sh, keys) {
  const n = sh.getLastRow() - 1; if (n < 1) return 0;
  const v = sh.getRange(2, 1, n, keys.length).getDisplayValues();
  for (let i = v.length - 1; i >= 0; i--) { let ok = true; for (let j = 0; j < keys.length; j++) if (String(v[i][j]).toUpperCase() !== String(keys[j]).toUpperCase()) { ok = false; break; } if (ok) return i + 2; }
  return 0;
}
function load_(id) {
  const sh = sheet_(SH_PO), row = findRow_(sh, [String(id || '').trim()]);
  if (!row) throw new Error('طلب الشراء غير موجود');
  const d = readJson_(sh, row, PO_HEADERS.length + 1);
  return { d: d, row: row, updatedAt: String(sh.getRange(row, PO_HEADERS.indexOf('updatedAt') + 1).getDisplayValue() || '') };
}
function totals_(d) {
  const t = function (rows) { return (rows || []).reduce(function (s, r) { return s + (Number(r.qty) || 0) * (Number(r.price) || 0); }, 0); };
  const c = round2_(t(d.consumables)), a = round2_(t(d.assets));
  return { cons: c, asset: a, all: round2_(c + a) };
}
function round2_(x) { return Math.round(x * 100) / 100; }
function current_(d) { return (d.steps || []).filter(function (s) { return s.state === 'current'; })[0] || null; }
/** v1.9: who holds the request now — the technical-specs party while status = tech_specs, otherwise the current signing step. */
function owner_(d) {
  const sp = d.meta && d.meta.specs;
  if (d.meta.status === 'tech_specs' && sp) return { email: sp.email, name: sp.name || '', title: 'إعداد المواصفات الفنية', since: sp.requestedAt || '', phase: 'specs' };
  return current_(d);
}

/** Persists the PO row (index columns + JSON) and, when asked, a snapshot in Versions. */
function persist_(d, email, opt) {
  opt = opt || {};
  const sh = sheet_(SH_PO), now = new Date().toISOString(), m = d.meta, cur = owner_(d), t = totals_(d);
  m.statusAr = STATUS_AR[m.status] || m.status;
  const vals = [m.id, m.version, m.status, STATUS_AR[m.status] || '', m.serial, m.dept, m.requester, m.requesterEmail, m.subject, m.supplier,
    t.all, m.currency, cur ? cur.email : '', cur ? (cur.name || cur.title) : '', cur ? (cur.since || '') : '', m.targetDate,
    m.createdAt, m.submittedAt, m.routedAt, m.approvedAt, m.rejectedAt, now, email].map(function (v) { return v == null ? '' : String(v); });
  const json = chunk_(JSON.stringify(d));
  let row = findRow_(sh, [m.id]);
  if (!row) { sh.appendRow(vals.concat(json)); row = sh.getLastRow(); }
  else sh.getRange(row, 1, 1, vals.length + JSON_COLS).setValues([vals.concat(json)]);
  if (opt.snapshot) {
    const vs = sheet_(SH_VER), vrow = findRow_(vs, [m.id, m.version]);
    const vv = [m.id, m.version, m.status, now, email, opt.reason || ''].concat(json);
    if (vrow) vs.getRange(vrow, 1, 1, vv.length).setValues([vv]); else vs.appendRow(vv);
  }
  return now;
}
function hist_(d, email, action, note) {
  (d.history = d.history || []).push({ at: new Date().toISOString(), by: email, action: action, note: note || '', version: d.meta.version });
}

/* ----- visibility ----- */
function canView_(d, email, role) {
  if (perms_(role).viewAll) return true;
  if (norm_(d.meta.createdBy) === email || norm_(d.meta.requesterEmail) === email) return true;
  if (d.meta.status === 'draft') return false;
  const pr = principals_(email);
  if (specsParties_(d).some(function (e) { return pr.indexOf(e) > -1; })) return true;
  if ((d.signDocs || []).some(function (x) { return x.signers.some(function (g) { return pr.indexOf(norm_(g.email)) > -1; }); })) return true;   // v3.1
  return (d.steps || []).some(function (s) { return pr.indexOf(norm_(s.email)) > -1 || (s.sig && norm_(s.sig.by) === email); });
}
function specsParties_(d) { return ((d.meta.specs && d.meta.specs.rounds) || []).map(function (r) { return norm_(r.email); }).concat(d.meta.specs ? [norm_(d.meta.specs.email)] : []); }
function isRequester_(d, email) { return norm_(d.meta.createdBy) === email || norm_(d.meta.requesterEmail) === email; }

function list_(email, role) {
  const sh = sheet_(SH_PO), n = sh.getLastRow() - 1; if (n < 1) return [];
  const rows = sh.getRange(2, 1, n, PO_HEADERS.length + JSON_COLS).getValues();
  const out = [];
  rows.forEach(function (r) {
    let d; try { d = JSON.parse(r.slice(PO_HEADERS.length).join('')); } catch (e) { return; }
    if (!d || !canView_(d, email, role)) return;
    const t = totals_(d), cur = owner_(d), pr = principals_(email);
    out.push({
      id: d.meta.id, version: d.meta.version, status: d.meta.status, serial: d.meta.serial, dept: d.meta.dept, subject: d.meta.subject,
      supplier: d.meta.supplier, requester: d.meta.requester, requesterEmail: d.meta.requesterEmail, createdBy: d.meta.createdBy,
      total: t.all, cons: t.cons, asset: t.asset, currency: d.meta.currency, date: d.meta.date,
      createdAt: d.meta.createdAt, submittedAt: d.meta.submittedAt, routedAt: d.meta.routedAt, approvedAt: d.meta.approvedAt, rejectedAt: d.meta.rejectedAt,
      targetDate: d.meta.targetDate, updatedAt: String(r[PO_HEADERS.indexOf('updatedAt')]),
      specsDue: d.meta.status === 'tech_specs' && d.meta.specs ? d.meta.specs.due || '' : '', hasSpecs: hasSpecs_(d),
      current: cur ? { email: cur.email, name: cur.name || '', title: cur.title || '', since: cur.since || '', phase: cur.phase } : null,
      docsMine: (d.signDocs || []).filter(function (x) { return x.status === 'open' && x.signers.some(function (g) { return g.state === 'current' && pr.indexOf(norm_(g.email)) > -1; }); }).map(function (x) { return x.title; }),
      mine: (d.signDocs || []).some(function (x) { return x.status === 'open' && x.signers.some(function (g) { return g.state === 'current' && pr.indexOf(norm_(g.email)) > -1; }); }) || (d.meta.status === 'tech_specs' ? (!!cur && pr.indexOf(norm_(cur.email)) > -1) : currents_(d).some(function (c) { return pr.indexOf(norm_(c.email)) > -1; })),
      signMode: d.meta.signMode || 'sequential', currentAll: currents_(d).map(function (c) { return { email: c.email, name: c.name || '', title: c.title || '' }; }),
      steps: (d.steps || []).map(function (s) { return { email: s.email, name: s.name, title: s.title, state: s.state, phase: s.phase, at: s.sig ? s.sig.at : (s.rejectedAt || ''), since: s.since || '', kind: s.kind || 'sign' }; })
    });
  });
  return out;
}
function get_(email, role, id, version) {
  let d, updatedAt = '';
  if (version) {
    const vs = sheet_(SH_VER), row = findRow_(vs, [id, version]);
    if (!row) throw new Error('الإصدار غير موجود');
    d = readJson_(vs, row, VER_HEADERS.length + 1);
  } else { const L = load_(id); d = L.d; updatedAt = L.updatedAt; }
  if (!canView_(d, email, role)) return { ok: false, error: 'forbidden', msg: 'لا تملك صلاحية الاطّلاع على هذا الطلب' };
  project_(d);
  return { ok: true, data: d, updatedAt: updatedAt, final: finalInfo_(d.meta.id, d.meta.version), totals: totals_(d), principals: principals_(email), latest: !version };
}
function versions_(email, role, id) {
  const L = load_(id); if (!canView_(L.d, email, role)) return [];
  const vs = sheet_(SH_VER), n = vs.getLastRow() - 1; if (n < 1) return [];
  return vs.getRange(2, 1, n, VER_HEADERS.length).getDisplayValues().filter(function (r) { return r[0] === id; })
    .map(function (r) { return { version: r[1], status: r[2], statusAr: STATUS_AR[r[2]] || r[2], savedAt: r[3], savedBy: r[4], reason: r[5] }; });
}

/* ----- requester: create / edit / submit ----- */
const REQ_FIELDS_ = ['date', 'dept', 'budget', 'subject', 'supplier', 'supplierContact', 'currency', 'notes', 'terms', 'requester', 'requesterEmail'];
function cleanItems_(rows) {
  return (Array.isArray(rows) ? rows : []).slice(0, 200).map(function (r) {
    return { desc: clean_(r.desc, 400), unit: clean_(r.unit, 40), qty: Math.max(0, Number(r.qty) || 0), price: Math.max(0, Number(r.price) || 0), spec: clean_(r.spec, 4000) };
  }).filter(function (r) { return r.desc || r.qty || r.price; });
}
function save_(email, role, p) {
  const inp = p.data || {}, im = inp.meta || {};
  const lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    let d, isNew = !im.id;
    if (isNew) {
      d = blank_(); d.meta.id = nextId_(); d.meta.createdAt = new Date().toISOString(); d.meta.createdBy = email;
      d.meta.requester = userInfo_(email).name || ''; d.meta.requesterEmail = email;
    } else {
      const L = load_(im.id); d = L.d;
      if (!isRequester_(d, email) && !perms_(role).admin) throw new Error('يعدّل الطلب صاحبه فقط');
      if (['draft', 'returned'].indexOf(d.meta.status) === -1) throw new Error('لا يمكن تعديل الطلب في حالته الحالية (' + STATUS_AR[d.meta.status] + ')');
      if (p.baseUpdatedAt !== undefined && p.baseUpdatedAt !== L.updatedAt) return { ok: false, conflict: true, error: 'عُدّل الطلب في مكان آخر بعد فتحه — أعد تحميله' };
    }
    REQ_FIELDS_.forEach(function (k) { if (im[k] !== undefined) d.meta[k] = clean_(im[k], k === 'notes' || k === 'terms' ? 3000 : 300); });
    d.meta.requesterEmail = norm_(d.meta.requesterEmail || email);
    d.consumables = cleanItems_(inp.consumables); d.assets = cleanItems_(inp.assets);
    // requesting-department manager (Responsible / يعد) — first signature
    const prevMgr = (d.steps || []).filter(function (s) { return s.phase === 'requester'; })[0] || {};
    const mEmail = p.managerEmail != null ? p.managerEmail : inp.managerEmail, mName = p.managerName != null ? p.managerName : inp.managerName;
    const mgr = norm_(mEmail != null ? mEmail : prevMgr.email), mgrName = clean_(mName != null ? mName : prevMgr.name, 120);
    d.steps = mgr ? [reqStep_(d, mgr, mgrName)] : [];
    hist_(d, email, isNew ? 'create' : 'edit', '');
    const at = persist_(d, email, { snapshot: false });
    audit_log_(email, { action: isNew ? 'create' : 'save', poId: d.meta.id, version: d.meta.version, detail: d.meta.subject });
    return { ok: true, data: d, updatedAt: at, totals: totals_(d) };
  } finally { lock.releaseLock(); }
}
function reqStep_(d, email, name) {
  const slots = []; if ((d.consumables || []).length) slots.push('cons.R'); if ((d.assets || []).length) slots.push('asset.R');
  return { key: 'req-1', phase: 'requester', kind: 'sign', email: email, name: name || '', title: 'المدير المعني — مدير إدارة الجهة الطالبة', raci: 'R', slots: slots.length ? slots : ['cons.R'], state: 'pending' };
}
/** v2.3: the preparer (معد الطلب) signs the request before it goes to the department manager. */
function prepStep_(email, name) {
  return { key: 'prep-1', phase: 'preparer', kind: 'sign', email: email, name: name || '', title: 'معد الطلب', raci: 'P', slots: ['prep'], state: 'pending' };
}
function submit_(email, role, p) {
  const lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    const L = load_(p.id), d = L.d;
    if (!isRequester_(d, email) && !perms_(role).admin) throw new Error('يُرسل الطلب صاحبه فقط');
    if (['draft', 'returned'].indexOf(d.meta.status) === -1) throw new Error('الطلب ليس مسودة');
    const errs = validate_(d); if (errs.length) return { ok: false, error: errs.join(' · ') };
    if (p.baseUpdatedAt !== undefined && p.baseUpdatedAt !== L.updatedAt) return { ok: false, conflict: true, error: 'عُدّل الطلب بعد فتحه — أعد تحميله' };
    if (!p.signerId || !p.tag) throw new Error('وقّع الطلب بصفتك معدّه أولًا (التوقيع والرقم السري)');
    const mgrStep = d.steps.filter(function (s) { return s.phase === 'requester'; })[0];
    // preparer signature (same verification as every other step: own signature + PIN tag + content hash)
    const sg = mySigRow_(email, p.signerId), img = sigImg_(p.img), blur = sigImg_(p.blur);
    const v = verifySig_(sg, p.tag), h = contentHash_(d);
    audit_log_(email, { action: 'prep-sign', poId: d.meta.id, version: d.meta.version, step: 'prep-1', detail: sg.name + ' · ' + h.slice(0, 16), result: v.ok ? 'success' : (v.locked ? 'locked' : 'failed') });
    if (!v.ok) return v;
    const prep = prepStep_(email, String(sg.name || ''));
    prep.sig = { signerId: sg.id, signerName: String(sg.name || ''), position: String(sg.position || ''), by: email, onBehalfOf: '', at: new Date().toISOString(), docHash: h, scope: 'content' };
    prep.state = 'signed';
    d.steps = [prep, reqStep_(d, mgrStep.email, mgrStep.name)];
    d.steps[1].state = 'current'; d.steps[1].since = new Date().toISOString();
    d.meta.status = 'req_sign';
    if (!d.meta.sigDisplay) d.meta.sigDisplay = displayDefault_();
    if (img) vaultPut_(d.meta.id, d.meta.version, prep.key, sg.id, img, blur);
    hist_(d, email, 'prep-sign', 'معد الطلب — ' + sg.name);
    hist_(d, email, 'submit', 'أُرسل لتوقيع ' + d.steps[1].email);
    project_(d);
    const at = persist_(d, email, { snapshot: true, reason: 'submitted' });
    audit_log_(email, { action: 'submit', poId: d.meta.id, version: d.meta.version, detail: 'to ' + d.steps[1].email });
    notifyStep_(d, d.steps[1], 'request');
    return { ok: true, data: d, updatedAt: at, docHash: h };
  } finally { lock.releaseLock(); }
}
function validate_(d) {
  const e = [], m = d.meta;
  if (!m.dept) e.push('حدّد الجهة الطالبة');
  if (!m.subject) e.push('أدخل موضوع الطلب');
  if (!(d.consumables.length || d.assets.length)) e.push('أضف صنفًا واحدًا على الأقل');
  d.consumables.concat(d.assets).forEach(function (r, i) { if (!r.desc || !(r.qty > 0)) e.push('الصنف ' + (i + 1) + ': البيان والكمية مطلوبان'); });
  const mg = (d.steps || []).filter(function (s) { return s.phase === 'requester'; })[0];
  if (!mg || !isAllowed_(mg.email)) e.push('أدخل البريد الجامعي لمدير إدارة الجهة الطالبة (الموقّع الأول)');
  return e;
}
function cancel_(email, role, p) {
  const lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    const L = load_(p.id), d = L.d, st = d.meta.status, P = perms_(role);
    const mine = isRequester_(d, email) && ['draft', 'returned', 'req_sign'].indexOf(st) > -1;
    if (!(mine || (P.procurement && ['approved', 'cancelled'].indexOf(st) === -1))) throw new Error('لا يمكنك إلغاء هذا الطلب');
    const reason = clean_(p.reason, 500); if (!reason) throw new Error('سبب الإلغاء مطلوب');
    (d.steps || []).forEach(function (s) { if (s.state === 'current') s.state = 'pending'; });
    d.meta.status = 'cancelled'; hist_(d, email, 'cancel', reason);
    const at = persist_(d, email, { snapshot: true, reason: 'cancelled' });
    audit_log_(email, { action: 'cancel', poId: d.meta.id, version: d.meta.version, detail: reason });
    notify_([d.meta.requesterEmail], d, 'cancel', 'أُلغي طلب الشراء', { intro: 'نحيطكم علمًا بإلغاء طلب الشراء التالي، ولن يُستكمل مسار اعتماده.', box: { label: 'سبب الإلغاء', text: reason }, rows: [['أُلغي بواسطة', ltr_(email)]] });
    return { ok: true, data: d, updatedAt: at };
  } finally { lock.releaseLock(); }
}

/* ----- procurement: return / route / edit route ----- */
function return_(email, role, p) {
  const lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    const L = load_(p.id), d = L.d;
    if (d.meta.status !== 'proc_review') throw new Error('الإعادة متاحة أثناء مراجعة المشتريات فقط');
    const note = clean_(p.note, 1500); if (!note) throw new Error('اكتب المطلوب استكماله');
    persist_(d, email, { snapshot: true, reason: 'returned' });             // keep the signed copy in the history
    (d.attachments || []).forEach(function (a) { if (a.late) { a.late = false; a.joinedVersion = true; } });   // v2.9: re-signed in the next cycle
    clearSigs_(d);
    d.meta.prevVersion = d.meta.version; d.meta.version = bumpVersion_(d.meta.version);
    d.meta.status = 'returned'; d.meta.returnNote = note;
    d.steps = d.steps.filter(function (s) { return s.phase === 'requester'; }).map(function (s) { s.state = 'pending'; delete s.since; return s; });
    hist_(d, email, 'return', note);
    const at = persist_(d, email, { snapshot: false });
    audit_log_(email, { action: 'return', poId: d.meta.id, version: d.meta.version, detail: note });
    notify_([d.meta.requesterEmail, d.meta.createdBy], d, 'return', 'أُعيد طلب الشراء لاستكمال البيانات', { intro: 'راجعت إدارة المشتريات طلبكم، ويلزم استكمال ما يلي قبل تحديد مسار التوقيعات. أُنشئ الإصدار ' + d.meta.version + ' للتعديل، وسيُعاد توقيع مدير الإدارة بعد الإرسال.', box: { label: 'المطلوب استكماله', text: note } });
    return { ok: true, data: d, updatedAt: at };
  } finally { lock.releaseLock(); }
}
function cleanSteps_(d, steps) {
  const okSlots = ['cons.C', 'cons.A', 'cons.I', 'asset.C', 'asset.A', 'asset.I'];
  const out = (Array.isArray(steps) ? steps : []).slice(0, 25).map(function (s, i) {
    const kind = s.kind === 'inform' ? 'inform' : 'sign';
    const slots = (Array.isArray(s.slots) ? s.slots : []).filter(function (x) { return okSlots.indexOf(x) > -1; });
    const e = norm_(s.email);
    if (!isAllowed_(e)) throw new Error('الخطوة ' + (i + 1) + ': بريد جامعي غير صالح');
    if (kind === 'sign' && !slots.length) throw new Error('الخطوة ' + (i + 1) + ': حدّد موضع التوقيع في المستند');
    return { key: 'c-' + Utilities.getUuid().slice(0, 6), phase: 'chain', kind: kind, email: e, name: clean_(s.name, 120), title: clean_(s.title, 160),
             raci: slots.length ? slots[0].split('.')[1] : 'I', slots: slots, state: 'pending' };
  });
  if (!out.filter(function (s) { return s.kind === 'sign'; }).length) throw new Error('أضف موقّعًا واحدًا على الأقل');
  const need = []; if (d.consumables.length) need.push('cons.A'); if (d.assets.length) need.push('asset.A');
  need.forEach(function (k) { if (!out.some(function (s) { return s.slots.indexOf(k) > -1; })) throw new Error('حدّد صاحب الاعتماد (يعتمد) في جدول ' + (k === 'cons.A' ? 'المستهلكات أو الخدمات' : 'الأصول')); });
  return out;
}
function route_(email, role, p) {
  const lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    const L = load_(p.id), d = L.d;
    if (d.meta.status !== 'proc_review') throw new Error('تحديد المسار متاح أثناء مراجعة المشتريات فقط');
    if (p.baseUpdatedAt !== undefined && p.baseUpdatedAt !== L.updatedAt) return { ok: false, conflict: true, error: 'عُدّل الطلب بعد فتحه — أعد تحميله' };
    const serial = clean_(p.serial, 60); if (!serial) throw new Error('أدخل الرقم التسلسلي (Serial Number)');
    d.meta.serial = serial; d.meta.procNote = clean_(p.procNote, 2000);
    d.meta.signMode = p.signMode === 'parallel' ? 'parallel' : 'sequential'; d.meta.approverLast = p.approverLast !== false;
    d.meta.targetDate = /^\d{4}-\d{2}-\d{2}$/.test(String(p.targetDate || '')) ? String(p.targetDate) : '';
    const chain = cleanSteps_(d, p.steps);
    d.steps = d.steps.filter(function (s) { return s.phase === 'preparer' || s.phase === 'requester'; }).concat(chain);
    d.meta.fullHash = fullHash_(d);
    hist_(d, email, 'route', chain.map(function (s) { return (s.kind === 'inform' ? '(يعلم) ' : '') + (s.name || s.email); }).join(' ← '));
    audit_log_(email, { action: 'route', poId: d.meta.id, version: d.meta.version, detail: chain.length + ' steps' });
    let firsts = [];
    if (p.start) {
      firsts = advance_(d);
      if (!firsts.length) throw new Error('أضف موقّعًا واحدًا على الأقل');
      d.meta.status = 'signing'; d.meta.routedAt = new Date().toISOString();
      hist_(d, email, 'start', 'بدء دورة التوقيعات' + (parallel_(d) ? ' (متوازية)' : '') + ' — ' + firsts.map(function (f) { return f.name || f.email; }).join('، '));
      audit_log_(email, { action: 'start', poId: d.meta.id, version: d.meta.version, step: firsts.map(function (f) { return f.key; }).join(','), detail: d.meta.signMode + ' · ' + firsts.map(function (f) { return f.email; }).join(',') });
    }
    const at = persist_(d, email, { snapshot: !!p.start, reason: p.start ? 'routed' : '' });
    firsts.forEach(function (f) { notifyStep_(d, f, 'request'); });
    return { ok: true, data: d, updatedAt: at };
  } finally { lock.releaseLock(); }
}
/** Procurement may add / remove / re-order steps that have not been reached yet (logged). */
function editSteps_(email, role, p) {
  const lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    const L = load_(p.id), d = L.d;
    if (d.meta.status !== 'signing') throw new Error('تعديل المسار بعد البدء متاح أثناء دورة التوقيعات فقط');
    const reason = clean_(p.reason, 500); if (!reason) throw new Error('سبب تعديل المسار مطلوب');
    const done = d.steps.filter(function (s) { return s.phase === 'preparer' || s.phase === 'requester' || s.state === 'signed' || s.state === 'current'; });
    const rest = cleanSteps_({ consumables: [], assets: [] }, p.steps);
    const before = d.steps.map(function (s) { return s.email; }).join(',');
    d.steps = done.concat(rest);
    const need = []; if (d.consumables.length) need.push('cons.A'); if (d.assets.length) need.push('asset.A');
    need.forEach(function (k) { if (!d.steps.some(function (s) { return s.slots.indexOf(k) > -1; })) throw new Error('يجب أن يبقى صاحب الاعتماد (يعتمد) في المسار'); });
    hist_(d, email, 'route-edit', reason);
    audit_log_(email, { action: 'route-edit', poId: d.meta.id, version: d.meta.version, detail: reason + ' | before: ' + before + ' | after: ' + d.steps.map(function (s) { return s.email; }).join(',') });
    const at = persist_(d, email, {});
    return { ok: true, data: d, updatedAt: at };
  } finally { lock.releaseLock(); }
}
function nextSignStep_(d) { return (d.steps || []).filter(function (s) { return s.phase === 'chain' && s.kind === 'sign' && s.state === 'pending'; })[0] || null; }
/* v3.0: signing mode — 'sequential' (one after another) or 'parallel' (all signers at once, without waiting for
   the previous one); with approverLast the approver (يعتمد, slot *.A) signs after every other signer. */
function isApprover_(s) { return (s.slots || []).some(function (k) { return /\.A$/.test(k); }); }
function parallel_(d) { return d.meta.signMode === 'parallel'; }
function currents_(d) { return (d.steps || []).filter(function (s) { return s.state === 'current'; }); }
/** Make the next step(s) current; returns the newly activated steps. */
function advance_(d) {
  const now = new Date().toISOString(), chainCur = (d.steps || []).filter(function (s) { return s.phase === 'chain' && s.kind === 'sign' && s.state === 'current'; });
  if (chainCur.length) return [];
  const pend = (d.steps || []).filter(function (s) { return s.phase === 'chain' && s.kind === 'sign' && s.state === 'pending'; });
  if (!pend.length) return [];
  let act;
  if (!parallel_(d)) act = [pend[0]];
  else if (d.meta.approverLast !== false) { const others = pend.filter(function (s) { return !isApprover_(s); }); act = others.length ? others : pend; }
  else act = pend;
  act.forEach(function (s) { s.state = 'current'; s.since = now; });
  return act;
}

/* ----- hashes (signatures bind to content, not to who signs next) ----- */
function canon_(v) {
  if (Array.isArray(v)) return '[' + v.map(canon_).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map(function (k) { return JSON.stringify(k) + ':' + canon_(v[k]); }).join(',') + '}';
  return JSON.stringify(v === undefined ? null : v);
}
/** What the requesting manager signs: the request itself (fields, items, attachment fingerprints). */
function contentHash_(d) {
  const m = {}; ['id', 'version'].concat(REQ_FIELDS_).forEach(function (k) { m[k] = d.meta[k] == null ? '' : String(d.meta[k]); });
  const req = function (rows) { return (rows || []).map(function (r) { return { desc: r.desc, unit: r.unit, qty: r.qty, price: r.price }; }); };   // technical specs are not part of the requester's signature
  return sha_(canon_({ meta: m, consumables: req(d.consumables), assets: req(d.assets),
    attachments: (d.attachments || []).filter(function (a) { return !a.late; }).map(function (a) { return { name: a.name, sha: a.sha }; }) }));   // v2.9: stage attachments (late) are outside the signed content
}
/** What the approval chain signs: the request + procurement's serial number and direction. */
function fullHash_(d) {
  const sp = function (rows) { return (rows || []).map(function (r) { return r.spec || ''; }); };
  const o = { content: contentHash_(d), serial: d.meta.serial || '', procNote: d.meta.procNote || '' };
  if (hasSpecs_(d)) o.specs = { cons: sp(d.consumables), asset: sp(d.assets), general: (d.meta.specs && d.meta.specs.general) || '',
    attachments: (d.attachments || []).filter(function (a) { return a.kind === 'specs' && !a.late; }).map(function (a) { return a.sha; }) };   // v1.9 — the approval chain signs the technical specs too
  return sha_(canon_(o));
}
function hasSpecs_(d) { return (d.consumables || []).concat(d.assets || []).some(function (r) { return r.spec; }) || !!(d.meta.specs && d.meta.specs.general); }
function stepHash_(d, s) { return s.phase === 'requester' || s.phase === 'preparer' ? contentHash_(d) : fullHash_(d); }


/* ======================= Technical specifications (v1.9) =======================
 *  proc_review ──toSpecs──▶ tech_specs (assigned party fills «المواصفات الفنية» per item) ──specsSave(submit)──▶ proc_review
 *  The specs are not part of the requester's signature (contentHash) but are signed by the approval chain (fullHash).
 * =============================================================================== */
function toSpecs_(email, role, p) {
  const lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    const L = load_(p.id), d = L.d;
    if (d.meta.status !== 'proc_review') throw new Error('الإحالة لإعداد المواصفات الفنية متاحة أثناء مراجعة المشتريات فقط');
    const to = norm_(p.email); if (!isAllowed_(to)) throw new Error('أدخل البريد الجامعي لجهة إعداد المواصفات');
    if (accessStatus_(to) !== 'ok') throw new Error('المستخدم ' + to + ' غير مضاف إلى المنصة — أضفه من «المستخدمون والصلاحيات» أو اطلب منه طلب صلاحية الدخول');
    const prev = d.meta.specs || {}, now = new Date().toISOString();
    const rounds = (prev.rounds || []).concat(prev.email ? [{ email: prev.email, name: prev.name, requestedAt: prev.requestedAt, doneAt: prev.doneAt || '', recalled: !!prev.recalled }] : []);
    d.meta.specs = { email: to, name: clean_(p.name, 120), dept: clean_(p.dept, 200), note: clean_(p.note, 1500), due: /^\d{4}-\d{2}-\d{2}$/.test(String(p.due || '')) ? String(p.due) : '',
                     requestedAt: now, requestedBy: email, general: prev.general || '', doneAt: '', doneBy: '', rounds: rounds };
    d.meta.status = 'tech_specs';
    hist_(d, email, 'to-specs', 'إحالة لإعداد المواصفات الفنية: ' + (d.meta.specs.name || to) + (d.meta.specs.note ? ' — ' + d.meta.specs.note : ''));
    const at = persist_(d, email, {});
    audit_log_(email, { action: 'to-specs', poId: d.meta.id, version: d.meta.version, detail: to });
    notifySpecs_(d, 'request');
    return { ok: true, data: d, updatedAt: at };
  } finally { lock.releaseLock(); }
}
function notifySpecs_(d, kind) {
  const sp = d.meta.specs, rem = kind === 'reminder', n = (d.consumables || []).length + (d.assets || []).length;
  sp.notifiedAt = new Date().toISOString();
  notify_([sp.email].concat(delegatesOf_(sp.email)), d, 'specs', rem ? 'تذكير: مطلوب إعداد المواصفات الفنية لطلب شراء' : 'مطلوب إعداد المواصفات الفنية لطلب شراء', {
    intro: 'السلام عليكم،\n' + (rem ? 'نذكّركم بأن الطلب التالي ما زال بانتظار المواصفات الفنية منذ ' + fmtWhen_(sp.requestedAt) + '.' : 'أحالت إدارة المشتريات إليكم الطلب التالي لإعداد المواصفات الفنية لبنوده.') +
           ' يُرجى إدخال المواصفات الفنية لكل بند (' + n + ' بنود) وإرفاق ما يلزم، ثم إرسالها؛ وتعود المعاملة تلقائيًا إلى إدارة المشتريات لتحديد مصفوفة الموافقات.',
    rows: [['أحاله', ltr_(sp.requestedBy)], sp.due ? ['الموعد المطلوب', '<b style="color:#9a5b00">' + ltr_(sp.due) + '</b>'] : null].filter(Boolean),
    box: sp.note ? { label: 'ملاحظة إدارة المشتريات', text: sp.note, tone: 'info' } : null,
    cta: { label: 'إدخال المواصفات الفنية', url: appUrl_() + '?page=specs&po=' + encodeURIComponent(d.meta.id) }
  });
}
/** The technical party saves (draft) or submits the specs. p.cons / p.asset = arrays of spec text by item index. */
function specsSave_(email, role, p) {
  const lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    const L = load_(p.id), d = L.d, sp = d.meta.specs;
    if (d.meta.status !== 'tech_specs' || !sp) throw new Error('الطلب ليس في مرحلة إعداد المواصفات الفنية');
    const mine = principals_(email).indexOf(norm_(sp.email)) > -1;
    if (!mine && !perms_(role).procurement) throw new Error('إعداد المواصفات الفنية مسند إلى ' + sp.email);
    if (p.baseUpdatedAt !== undefined && p.baseUpdatedAt !== L.updatedAt) return { ok: false, conflict: true, error: 'عُدّل الطلب بعد فتحه — أعد تحميله' };
    const put = function (rows, arr) { (rows || []).forEach(function (r, i) { if (Array.isArray(arr) && arr[i] != null) r.spec = clean_(arr[i], 4000); }); };
    put(d.consumables, p.cons); put(d.assets, p.asset);
    if (p.general != null) sp.general = clean_(p.general, 4000);
    sp.savedAt = new Date().toISOString(); sp.savedBy = email;
    if (p.submit) {
      const missing = (d.consumables || []).concat(d.assets || []).filter(function (r) { return !r.spec; }).length;
      if (missing) throw new Error('أدخل المواصفات الفنية لجميع البنود (' + missing + ' بنود بلا مواصفات)');
      sp.doneAt = sp.savedAt; sp.doneBy = email; d.meta.status = 'proc_review';
      hist_(d, email, 'specs-done', 'اكتملت المواصفات الفنية — أُعيد الطلب إلى إدارة المشتريات' + (mine && norm_(sp.email) !== email ? ' (بالنيابة عن ' + sp.email + ')' : ''));
    } else hist_(d, email, 'specs-save', 'حفظ مسودة المواصفات الفنية');
    const at = persist_(d, email, { snapshot: !!p.submit, reason: p.submit ? 'specs-done' : '' });
    audit_log_(email, { action: p.submit ? 'specs-done' : 'specs-save', poId: d.meta.id, version: d.meta.version });
    if (p.submit) {
      notify_(procEmails_().concat([sp.requestedBy]), d, 'specs-done', 'اكتملت المواصفات الفنية — الطلب بانتظار تحديد مصفوفة الموافقات', {
        intro: 'أدخلت جهة إعداد المواصفات الفنية مواصفات جميع البنود، وعادت المعاملة إلى إدارة المشتريات لتحديد مصفوفة الموافقات وبدء دورة التوقيعات.',
        rows: [['أعدّها', '<b>' + esc_(sp.name || email) + '</b> ' + ltr_(email)], ['تاريخ الإنجاز', ltr_(fmtWhen_(sp.doneAt))]],
        box: sp.general ? { label: 'ملاحظات فنية عامة', text: sp.general, tone: 'ok' } : null,
        cta: { label: 'تحديد مصفوفة الموافقات', url: appUrl_() + '?page=route&po=' + encodeURIComponent(d.meta.id) } });
      notify_([d.meta.requesterEmail], d, 'specs-done', 'اكتملت المواصفات الفنية لطلبكم', '', true);
    }
    return { ok: true, data: d, updatedAt: at };
  } finally { lock.releaseLock(); }
}
function specsRecall_(email, role, p) {
  const lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    const L = load_(p.id), d = L.d, sp = d.meta.specs;
    if (d.meta.status !== 'tech_specs' || !sp) throw new Error('الطلب ليس لدى جهة المواصفات الفنية');
    const note = clean_(p.note, 500);
    sp.recalled = true; sp.recalledAt = new Date().toISOString(); d.meta.status = 'proc_review';
    hist_(d, email, 'specs-recall', 'استرجاع الطلب من جهة المواصفات الفنية' + (note ? ' — ' + note : ''));
    const at = persist_(d, email, {});
    audit_log_(email, { action: 'specs-recall', poId: d.meta.id, version: d.meta.version, detail: sp.email });
    notify_([sp.email], d, 'specs-recall', 'أُلغيت إحالة إعداد المواصفات الفنية', { intro: 'استرجعت إدارة المشتريات الطلب التالي، ولم يعد مطلوبًا منكم إعداد مواصفاته الفنية.', box: note ? { label: 'الملاحظة', text: note, tone: 'grey' } : null });
    return { ok: true, data: d, updatedAt: at };
  } finally { lock.releaseLock(); }
}

/* ----- signing ----- */
function actorFor_(email, s) {
  const pr = principals_(email), e = norm_(s.email);
  if (e === email) return { ok: true, onBehalf: '' };
  if (pr.indexOf(e) > -1) return { ok: true, onBehalf: e };
  return { ok: false };
}
function signStep_(email, role, p) {
  const lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    const L = load_(p.id), d = L.d;
    if (p.baseUpdatedAt !== undefined && p.baseUpdatedAt !== L.updatedAt) return { ok: false, conflict: true, error: 'تغيّرت حالة الطلب بعد فتحه — أعد تحميله ثم وقّع' };
    if (['req_sign', 'signing'].indexOf(d.meta.status) === -1) throw new Error('الطلب ليس في مرحلة توقيع (' + STATUS_AR[d.meta.status] + ')');
    const s = (d.steps || []).filter(function (x) { return x.key === p.step; })[0];
    if (!s) throw new Error('خطوة التوقيع غير موجودة');
    if (s.phase === 'preparer') throw new Error('يوقّع معد الطلب عند إرساله');
    if (s.state !== 'current') throw new Error(s.state === 'signed' ? 'هذه الخطوة موقّعة مسبقًا' : 'ليس دور هذه الخطوة في التسلسل');
    const who = actorFor_(email, s);
    if (!who.ok) throw new Error('هذه الخطوة مخصّصة لتوقيع ' + s.email);
    const sg = mySigRow_(email, p.signerId);
    const img = sigImg_(p.img), blur = sigImg_(p.blur);
    const v = verifySig_(sg, p.tag);
    const h = stepHash_(d, s);
    audit_log_(email, { action: 'sign', poId: d.meta.id, version: d.meta.version, step: s.key, detail: (who.onBehalf ? 'on behalf of ' + who.onBehalf + ' · ' : '') + sg.name + ' · ' + h.slice(0, 16), result: v.ok ? 'success' : (v.locked ? 'locked' : 'failed') });
    if (!v.ok) return v;
    s.sig = { signerId: sg.id, signerName: String(sg.name || ''), position: String(sg.position || ''), by: email, onBehalfOf: who.onBehalf, at: new Date().toISOString(), docHash: h, scope: s.phase === 'requester' ? 'content' : 'full' };
    s.state = 'signed';
    if (!d.meta.sigDisplay) d.meta.sigDisplay = displayDefault_();
    if (img) vaultPut_(d.meta.id, d.meta.version, s.key, sg.id, img, blur);
    hist_(d, email, 'sign', (s.title || '') + ' — ' + sg.name + (who.onBehalf ? ' (بالنيابة عن ' + who.onBehalf + ')' : ''));
    let all = false, nexts = [];
    if (s.phase === 'requester') {
      d.meta.status = 'proc_review'; d.meta.submittedAt = new Date().toISOString(); d.meta.contentHash = h;
      hist_(d, 'system', 'to-procurement', 'أُحيل إلى إدارة المشتريات');
    } else {
      nexts = advance_(d);
      const open = (d.steps || []).some(function (x) { return x.phase === 'chain' && x.kind === 'sign' && (x.state === 'current' || x.state === 'pending'); });
      if (!open) { all = true; d.meta.status = 'approved'; d.meta.approvedAt = new Date().toISOString(); hist_(d, 'system', 'approved', 'اكتملت جميع التوقيعات'); }
    }
    project_(d);
    const at = persist_(d, email, { snapshot: s.phase === 'requester' || all, reason: s.phase === 'requester' ? 'requester-signed' : (all ? 'approved' : '') });
    // notifications
    if (s.phase === 'requester') {
      notify_(procEmails_(), d, 'submitted', 'طلب شراء جديد بانتظار مراجعة المشتريات', { intro: 'وقّع مدير الإدارة الطالبة على الطلب التالي، وهو الآن بانتظار مراجعتكم وتحديد الرقم التسلسلي ومسار التوقيعات.', rows: [['وقّعه', esc_(sg.name) + ' — ' + esc_(s.title || '')], ['المرفقات', String((d.attachments || []).length)]] });
      notify_([d.meta.requesterEmail], d, 'forwarded', 'أُحيل طلبكم إلى إدارة المشتريات', { intro: 'اكتمل توقيع الجهة الطالبة، وأُحيل الطلب تلقائيًا إلى إدارة المشتريات للمراجعة وتحديد مسار التوقيعات. ستصلكم رسالة عند أي إجراء.', rows: [['وقّعه', esc_(sg.name)]] });
    } else {
      notify_([d.meta.requesterEmail].concat(procEmails_()), d, 'step-signed', 'وُقّع طلب الشراء ' + d.meta.id + ' — ' + (s.title || s.name || ''), sg.name, true);
      nexts.forEach(function (x) { notifyStep_(d, x, 'request'); });
    }
    return { ok: true, data: d, updatedAt: at, allSigned: all, docHash: h, phase: s.phase };
  } finally { lock.releaseLock(); }
}
function rejectStep_(email, role, p) {
  const lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    const L = load_(p.id), d = L.d;
    if (['req_sign', 'signing'].indexOf(d.meta.status) === -1) throw new Error('لا يمكن الرفض في هذه الحالة');
    const s = (d.steps || []).filter(function (x) { return x.key === p.step; })[0];
    if (!s || s.state !== 'current') throw new Error('ليس دور هذه الخطوة');
    const who = actorFor_(email, s); if (!who.ok) throw new Error('هذه الخطوة مخصّصة لـ ' + s.email);
    const reason = clean_(p.reason, 1500); if (reason.length < 3) throw new Error('سبب الرفض إلزامي');
    s.state = 'rejected'; s.rejectedAt = new Date().toISOString(); s.rejectedBy = email; s.reason = reason; s.onBehalfOf = who.onBehalf;
    d.meta.status = 'rejected'; d.meta.rejectedAt = s.rejectedAt;
    (d.steps || []).forEach(function (x) { if (x !== s && x.state === 'current') { x.state = 'pending'; delete x.since; } });   // v3.0: parallel signers stop too
    hist_(d, email, 'reject', (s.title || s.name || '') + ' — ' + reason);
    const at = persist_(d, email, { snapshot: true, reason: 'rejected' });
    audit_log_(email, { action: 'reject', poId: d.meta.id, version: d.meta.version, step: s.key, detail: reason });
    notify_(procEmails_().concat([d.meta.requesterEmail]), d, 'rejected', 'رُفض طلب الشراء — توقفت دورة التوقيعات', { intro: 'نحيطكم علمًا بأن طلب الشراء التالي رُفض أثناء دورة الاعتماد، وتوقفت الدورة فلن يُرسل الطلب لبقية الموقّعين. يمكن إنشاء نسخة جديدة معدّلة من الطلب ثم إعادة المسار.', box: { label: 'سبب الرفض', text: reason }, rows: [['رفضه', '<b>' + esc_(s.name || email) + '</b> — ' + esc_(s.title || '') + (who.onBehalf ? ' (بالنيابة عن ' + esc_(who.onBehalf) + ')' : '')], ['تاريخ الرفض', ltr_(fmtWhen_(s.rejectedAt))]], signers: true });
    return { ok: true, data: d, updatedAt: at };
  } finally { lock.releaseLock(); }
}
/** The signer withdraws his signature while the next step has not acted yet (PIN verified). */
function unsignStep_(email, role, p) {
  const lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    const L = load_(p.id), d = L.d, i = (d.steps || []).map(function (x) { return x.key; }).indexOf(p.step), s = d.steps[i];
    if (!s || s.state !== 'signed') throw new Error('هذه الخطوة غير موقّعة');
    if (norm_(s.sig.by) !== email) throw new Error('يزيل التوقيع صاحبه فقط');
    if (isFinal_(d.meta.id, d.meta.version)) throw new Error('صدرت النسخة النهائية — لا يمكن إزالة التوقيع');
    let later = d.steps.slice(i + 1).filter(function (x) { return x.kind === 'sign'; });
    if (parallel_(d) && s.phase === 'chain')   // v3.0: in parallel mode only the approver group (if it signs last) comes «after»
      later = d.meta.approverLast !== false && !isApprover_(s) ? d.steps.filter(function (x) { return x.phase === 'chain' && x.kind === 'sign' && isApprover_(x); }) : [];
    if (later.some(function (x) { return x.state === 'signed' || x.state === 'rejected'; }) || (s.phase === 'requester' && d.meta.status !== 'proc_review') || (s.phase === 'preparer' && d.meta.status !== 'req_sign'))
      throw new Error('لا يمكن الإزالة بعد أن اتخذت الخطوة التالية إجراءً');
    const sg = mySigRow_(email, s.sig.signerId), v = verifySig_(sg, p.tag);
    audit_log_(email, { action: 'unsign', poId: d.meta.id, version: d.meta.version, step: s.key, result: v.ok ? 'success' : 'failed' });
    if (!v.ok) return v;
    later.forEach(function (x) { if (x.state === 'current') { x.state = 'pending'; delete x.since; } });
    try { vaultDel_(d.meta.id, d.meta.version, s.key); } catch (e) {}
    if (s.phase === 'preparer') {        // withdraw the submission: back to draft, the manager's request is cancelled
      d.steps = d.steps.filter(function (x) { return x.phase !== 'preparer'; });
      d.meta.status = 'draft';
      hist_(d, email, 'unsign', 'سحب توقيع معد الطلب — عاد الطلب مسودة');
      const at0 = persist_(d, email, {});
      notify_([later.length ? later[0].email : ''].filter(String), d, 'withdrawn', 'سُحب طلب التوقيع على طلب الشراء', { intro: 'سحب معد الطلب توقيعه وأعاد الطلب إلى المسودة للتعديل، ولم يعد مطلوبًا منكم التوقيع عليه حاليًا.' });
      return { ok: true, data: d, updatedAt: at0 };
    }
    delete s.sig; s.state = 'current'; s.since = new Date().toISOString();
    d.meta.status = s.phase === 'requester' ? 'req_sign' : 'signing'; d.meta.approvedAt = '';
    hist_(d, email, 'unsign', s.title || '');
    const at = persist_(d, email, {});
    return { ok: true, data: d, updatedAt: at };
  } finally { lock.releaseLock(); }
}
/** After rejection (or cancellation by mistake): a new version for editing, previous versions stay in Versions. */
function revise_(email, role, p) {
  const lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    const L = load_(p.id), d = L.d;
    if (d.meta.status !== 'rejected') throw new Error('إنشاء نسخة جديدة متاح بعد الرفض فقط');
    if (!isRequester_(d, email) && !perms_(role).procurement) throw new Error('غير مصرح');
    const from = d.meta.version, why = (d.steps.filter(function (s) { return s.state === 'rejected'; })[0] || {}).reason || '';
    (d.attachments || []).forEach(function (a) { if (a.late) { a.late = false; a.joinedVersion = true; } });
    clearSigs_(d);
    d.meta.prevVersion = from; d.meta.version = bumpVersion_(from); d.meta.status = 'draft';
    d.meta.serial = d.meta.serial; d.meta.submittedAt = d.meta.routedAt = d.meta.approvedAt = d.meta.rejectedAt = '';
    d.steps = d.steps.filter(function (s) { return s.phase === 'requester'; }).map(function (s) { s.state = 'pending'; delete s.since; delete s.reason; delete s.rejectedAt; return s; });
    hist_(d, email, 'revise', 'نسخة جديدة ' + d.meta.version + ' بعد رفض الإصدار ' + from + (why ? ' — ' + why : ''));
    const at = persist_(d, email, { snapshot: false });
    audit_log_(email, { action: 'revise', poId: d.meta.id, version: d.meta.version, detail: 'from ' + from });
    return { ok: true, data: d, updatedAt: at };
  } finally { lock.releaseLock(); }
}
function clearSigs_(d) {
  (d.steps || []).forEach(function (s) { if (s.sig) { try { vaultDel_(d.meta.id, d.meta.version, s.key); } catch (e) {} delete s.sig; } });
  d.meta.sigDisplay = ''; delete d.meta.fullHash; delete d.meta.contentHash;
}
function bumpVersion_(v) { const m = /^(\d+)\.(\d)$/.exec(String(v || '').trim()); if (!m) return '1.1'; return m[2] === '9' ? (Number(m[1]) + 1) + '.0' : m[1] + '.' + (Number(m[2]) + 1); }

/* ----- attachments (private Drive folder per PO) ----- */
function attFolder_() { return folderProp_('PO_ATT_FOLDER_ID', 'POFlow-Attachments'); }
function upload_(email, role, p) {
  const lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    const L = load_(p.id), d = L.d;
    const specOwner = d.meta.status === 'tech_specs' && d.meta.specs && principals_(email).indexOf(norm_(d.meta.specs.email)) > -1;
    const editable = (['draft', 'returned'].indexOf(d.meta.status) > -1 && (isRequester_(d, email) || perms_(role).admin)) || (perms_(role).procurement && d.meta.status === 'proc_review' && p.procurement) || specOwner;
    // v2.9: supporting documents at every stage — anyone taking part (not viewers). They are recorded with stage, uploader
    // and SHA-256, but stay outside the signed content, so signatures already given remain valid.
    const late = !editable;
    if (late) {
      if (d.meta.status === 'cancelled') throw new Error('لا يمكن إرفاق مستندات بطلب ملغى');
      if (!canView_(d, email, role) || perms_(role).viewer) throw new Error('غير مصرح');
    }
    if ((d.attachments || []).length >= MAX_ATTS) throw new Error('الحد الأقصى ' + MAX_ATTS + ' مرفقًا');
    if (!isB64_(p.b64, Math.ceil(MAX_ATT_BYTES * 4 / 3) + 8)) throw new Error('الملف غير صالح أو أكبر من 10MB');
    const mime = /^(application\/pdf|image\/(png|jpeg|webp)|application\/vnd\.openxmlformats-officedocument\.[a-z.]+|application\/msword|application\/vnd\.ms-excel|text\/plain)$/.test(String(p.mime)) ? String(p.mime) : 'application/octet-stream';
    const bytes = Utilities.base64Decode(p.b64), sha = hexDigest_(bytes);
    const name = clean_(p.name, 160).replace(/[\\/:*?"<>|]/g, '_') || 'file';
    const f = DriveApp.getFolderById(attFolder_()).createFile(Utilities.newBlob(bytes, mime, d.meta.id + '__' + name));
    const att = { id: f.getId(), name: name, mime: mime, size: bytes.length, sha: sha, by: email, at: new Date().toISOString(), kind: specOwner ? 'specs' : (clean_(p.kind, 40) || 'supporting'), procurement: !!p.procurement && !late };
    if (late) { att.late = true; att.stage = d.meta.status; att.note = clean_(p.note, 300); }
    (d.attachments = d.attachments || []).push(att);
    hist_(d, email, late ? 'attach-late' : 'attach', name + (late && att.note ? ' — ' + att.note : ''));
    if (!late && d.meta.status === 'proc_review') d.meta.fullHash = fullHash_(d);
    const at = persist_(d, email, {});
    audit_log_(email, { action: late ? 'attach-late' : 'attach', poId: d.meta.id, version: d.meta.version, detail: name + ' · ' + sha.slice(0, 16) + (late ? ' · ' + d.meta.status : '') });
    return { ok: true, data: d, updatedAt: at };
  } finally { lock.releaseLock(); }
}
function removeAtt_(email, role, p) {
  const lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    const L = load_(p.id), d = L.d;
    const i = (d.attachments || []).map(function (a) { return a.id; }).indexOf(p.attId); if (i < 0) throw new Error('المرفق غير موجود');
    const x = d.attachments[i];
    const okLate = x.late && d.meta.status !== 'cancelled' && (norm_(x.by) === norm_(email) || perms_(role).admin);
    if (!okLate && (['draft', 'returned'].indexOf(d.meta.status) === -1 || (!isRequester_(d, email) && !perms_(role).admin))) throw new Error('لا يمكن حذف المرفق الآن');
    const a = d.attachments.splice(i, 1)[0];
    try { DriveApp.getFileById(a.id).setTrashed(true); } catch (e) {}
    hist_(d, email, 'detach', a.name);
    const at = persist_(d, email, {});
    audit_log_(email, { action: 'detach', poId: d.meta.id, version: d.meta.version, detail: a.name });
    return { ok: true, data: d, updatedAt: at };
  } finally { lock.releaseLock(); }
}
function attachment_(email, role, p) {
  const L = load_(p.id); if (!canView_(L.d, email, role)) return { ok: false, error: 'forbidden' };
  const a = (L.d.attachments || []).filter(function (x) { return x.id === p.attId; })[0]; if (!a) throw new Error('المرفق غير موجود');
  const b = DriveApp.getFileById(a.id).getBlob();
  audit_log_(email, { action: 'att-open', poId: L.d.meta.id, version: L.d.meta.version, detail: a.name });
  return { ok: true, name: a.name, mime: a.mime, b64: Utilities.base64Encode(b.getBytes()) };
}


/* ===================== v3.1 · Documents to sign =====================
 * Procurement uploads a PDF to a request and names who must sign it (sequential or parallel).
 * Each signer signs with his encrypted signature + PIN; the signature binds to the SHA-256 of the
 * original PDF. The signed copy = the original PDF + a signature certificate page (built in the browser).
 * These documents are separate from the request's own signature cycle and do not change its hashes. */
function doc_(d, id) { const x = (d.signDocs || []).filter(function (z) { return z.id === id; })[0]; if (!x) throw new Error('المستند غير موجود'); return x; }
function docAdvance_(x) {
  if (x.signers.some(function (g) { return g.state === 'current'; })) return [];
  const pend = x.signers.filter(function (g) { return g.state === 'pending'; }); if (!pend.length) return [];
  const act = x.mode === 'parallel' ? pend : [pend[0]], now = new Date().toISOString();
  act.forEach(function (g) { g.state = 'current'; g.since = now; });
  return act;
}
function docNotify_(d, x, list, type) {
  list.forEach(function (g) {
    notify_([g.email].concat(delegatesOf_(g.email)), d, 'doc-sign', type === 'reminder' ? 'تذكير: مستند بانتظار توقيعك' : 'مطلوب توقيعك على مستند — ' + x.title, {
      intro: 'السلام عليكم،\nأضافت إدارة المشتريات المستند التالي ضمن طلب الشراء، ومطلوب توقيعكم عليه إلكترونيًا. يُرجى فتح الطلب ومراجعة المستند ثم التوقيع أو الرفض مع ذكر السبب.',
      rows: [['المستند', '<b>' + esc_(x.title) + '</b>'], ['المطلوب منكم', esc_(g.title || 'التوقيع')], ['طريقة التوقيع', x.mode === 'parallel' ? 'متوازية — دون انتظار' : 'متسلسلة — بالترتيب']],
      box: x.note ? { label: 'ملاحظة إدارة المشتريات', text: x.note, tone: 'brand' } : null });
    g.notifiedAt = new Date().toISOString();
  });
}
function docAdd_(email, role, p) {
  const lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    const L = load_(p.id), d = L.d;
    if (['draft', 'cancelled'].indexOf(d.meta.status) > -1) throw new Error('لا يمكن إضافة مستند للتوقيع في هذه الحالة');
    const title = clean_(p.title, 160); if (!title) throw new Error('اكتب عنوان المستند');
    if (String(p.mime) !== 'application/pdf') throw new Error('المستند المطلوب توقيعه يجب أن يكون PDF');
    if (!isB64_(p.b64, Math.ceil(MAX_ATT_BYTES * 4 / 3) + 8)) throw new Error('الملف غير صالح أو أكبر من 10MB');
    const signers = (p.signers || []).map(function (g, i) {
      const e = norm_(g.email); if (!isAllowed_(e)) throw new Error('الموقّع ' + (i + 1) + ': بريد جامعي غير صالح');
      return { key: 'g' + (i + 1), email: e, name: clean_(g.name, 120), title: clean_(g.title, 160), state: 'pending' };
    });
    if (!signers.length) throw new Error('حدّد موقّعًا واحدًا على الأقل');
    if (signers.length > 20) throw new Error('الحد الأقصى 20 موقّعًا');
    const bytes = Utilities.base64Decode(p.b64), sha = hexDigest_(bytes);
    const name = clean_(p.name, 160).replace(/[\\/:*?"<>|]/g, '_') || 'document.pdf';
    const f = DriveApp.getFolderById(attFolder_()).createFile(Utilities.newBlob(bytes, 'application/pdf', d.meta.id + '__sign__' + name));
    const x = { id: 'D' + Utilities.getUuid().slice(0, 8), fileId: f.getId(), name: name, size: bytes.length, sha: sha, title: title, note: clean_(p.note, 600),
                mode: p.mode === 'parallel' ? 'parallel' : 'sequential', by: email, at: new Date().toISOString(), stage: d.meta.status, status: 'open', signers: signers };
    const first = docAdvance_(x);
    (d.signDocs = d.signDocs || []).push(x);
    hist_(d, email, 'doc-add', x.title + ' — ' + signers.map(function (g) { return g.name || g.email; }).join(x.mode === 'parallel' ? '، ' : ' ← '));
    audit_log_(email, { action: 'doc-add', poId: d.meta.id, version: d.meta.version, detail: x.id + ' · ' + name + ' · ' + sha.slice(0, 16) + ' · ' + x.mode });
    docNotify_(d, x, first, 'request');
    const at = persist_(d, email, {});
    return { ok: true, data: d, updatedAt: at, docId: x.id };
  } finally { lock.releaseLock(); }
}
function docSign_(email, role, p) {
  const lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    const L = load_(p.id), d = L.d, x = doc_(d, p.docId);
    if (x.status !== 'open') throw new Error('المستند ليس بانتظار التوقيع');
    const g = x.signers.filter(function (z) { return z.key === p.signerKey; })[0]; if (!g) throw new Error('خطوة التوقيع غير موجودة');
    if (g.state !== 'current') throw new Error(g.state === 'signed' ? 'وقّعت هذا المستند مسبقًا' : 'ليس دورك في التوقيع على هذا المستند');
    const who = actorFor_(email, g); if (!who.ok) throw new Error('هذا التوقيع مخصّص لـ ' + g.email);
    const sg = mySigRow_(email, p.signerId), img = sigImg_(p.img), blur = sigImg_(p.blur), v = verifySig_(sg, p.tag);
    audit_log_(email, { action: 'doc-sign', poId: d.meta.id, version: d.meta.version, step: x.id + ':' + g.key, detail: sg.name + ' · ' + x.sha.slice(0, 16), result: v.ok ? 'success' : (v.locked ? 'locked' : 'failed') });
    if (!v.ok) return v;
    g.sig = { signerId: sg.id, signerName: String(sg.name || ''), position: String(sg.position || ''), by: email, onBehalfOf: who.onBehalf, at: new Date().toISOString(), docHash: x.sha };
    g.state = 'signed';
    if (img) vaultPut_(d.meta.id, 'doc', x.id + '-' + g.key, sg.id, img, blur);
    hist_(d, email, 'doc-sign', x.title + ' — ' + sg.name + (who.onBehalf ? ' (بالنيابة عن ' + who.onBehalf + ')' : ''));
    const nx = docAdvance_(x);
    let done = false;
    if (!x.signers.some(function (z) { return z.state !== 'signed'; })) { x.status = 'completed'; x.completedAt = new Date().toISOString(); done = true; hist_(d, 'system', 'doc-done', 'اكتمل توقيع المستند: ' + x.title); }
    docNotify_(d, x, nx, 'request');
    const at = persist_(d, email, {});
    if (done) notify_([x.by].concat(procEmails_()), d, 'doc-done', 'اكتمل توقيع المستند — ' + x.title, { intro: 'اكتملت جميع التوقيعات المطلوبة على المستند التالي، ويمكن تنزيل النسخة الموقّعة (المستند + شهادة التوقيع) من صفحة الطلب.', rows: [['المستند', '<b>' + esc_(x.title) + '</b>'], ['الموقّعون', String(x.signers.length)]] });
    return { ok: true, data: d, updatedAt: at, docDone: done };
  } finally { lock.releaseLock(); }
}
function docReject_(email, role, p) {
  const lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    const L = load_(p.id), d = L.d, x = doc_(d, p.docId);
    if (x.status !== 'open') throw new Error('المستند ليس بانتظار التوقيع');
    const g = x.signers.filter(function (z) { return z.key === p.signerKey; })[0];
    if (!g || g.state !== 'current') throw new Error('ليس دورك في التوقيع على هذا المستند');
    const who = actorFor_(email, g); if (!who.ok) throw new Error('هذا التوقيع مخصّص لـ ' + g.email);
    const reason = clean_(p.reason, 1500); if (reason.length < 3) throw new Error('سبب الرفض إلزامي');
    g.state = 'rejected'; g.reason = reason; g.rejectedAt = new Date().toISOString(); g.rejectedBy = email;
    x.signers.forEach(function (z) { if (z.state === 'current') { z.state = 'pending'; delete z.since; } });
    x.status = 'rejected';
    hist_(d, email, 'doc-reject', x.title + ' — ' + reason);
    audit_log_(email, { action: 'doc-reject', poId: d.meta.id, version: d.meta.version, step: x.id + ':' + g.key, detail: reason });
    const at = persist_(d, email, {});
    notify_([x.by].concat(procEmails_()), d, 'doc-rejected', 'رُفض التوقيع على المستند — ' + x.title, { intro: 'رفض أحد الموقّعين التوقيع على المستند التالي، وتوقفت توقيعاته.', box: { label: 'سبب الرفض', text: reason }, rows: [['رفضه', esc_(g.name || email) + ' — ' + esc_(g.title || '')]] });
    return { ok: true, data: d, updatedAt: at };
  } finally { lock.releaseLock(); }
}
function docCancel_(email, role, p) {
  const lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    const L = load_(p.id), d = L.d, x = doc_(d, p.docId);
    if (x.status !== 'open') throw new Error('لا يمكن إلغاء مستند مكتمل أو مرفوض');
    const reason = clean_(p.reason, 600); if (!reason) throw new Error('سبب الإلغاء مطلوب');
    const waiting = x.signers.filter(function (z) { return z.state === 'current'; }).map(function (z) { return z.email; });
    x.signers.forEach(function (z) { if (z.state === 'current') { z.state = 'pending'; delete z.since; } });
    x.status = 'cancelled'; x.cancelReason = reason; x.cancelledAt = new Date().toISOString();
    hist_(d, email, 'doc-cancel', x.title + ' — ' + reason);
    audit_log_(email, { action: 'doc-cancel', poId: d.meta.id, version: d.meta.version, step: x.id, detail: reason });
    const at = persist_(d, email, {});
    notify_(waiting, d, 'doc-cancelled', 'أُلغي طلب التوقيع على المستند — ' + x.title, { intro: 'ألغت إدارة المشتريات طلب التوقيع على المستند التالي، ولم يعد مطلوبًا منكم توقيعه.', box: { label: 'السبب', text: reason, tone: 'grey' } });
    return { ok: true, data: d, updatedAt: at };
  } finally { lock.releaseLock(); }
}
/** Original PDF + signer details (and images per the request's display mode) for the signed copy. */
function docFile_(email, role, p) {
  const L = load_(p.id); if (!canView_(L.d, email, role)) return { ok: false, error: 'forbidden' };
  const d = L.d, x = doc_(d, p.docId), mode = modeOf_(d);
  const b = DriveApp.getFileById(x.fileId).getBlob(), bytes = b.getBytes();
  if (hexDigest_(bytes) !== x.sha) throw new Error('بصمة الملف لا تطابق المستند الأصلي');
  const signers = x.signers.map(function (g) {
    const o = { key: g.key, email: g.email, name: g.name, title: g.title, state: g.state, reason: g.reason || '', sig: g.sig || null };
    if (g.sig) { const v = vaultGet_(d.meta.id, 'doc', x.id + '-' + g.key); if (v) { if (mode === 'image') o.img = v.img; else if (mode === 'blur' && v.blur) o.imgBlur = v.blur; } }
    return o;
  });
  audit_log_(email, { action: 'doc-open', poId: d.meta.id, version: d.meta.version, step: x.id, detail: x.name });
  return { ok: true, b64: Utilities.base64Encode(bytes), name: x.name, mode: mode, doc: Object.assign({}, x, { signers: signers }) };
}

/* =============================== Notifications =============================== */

function procEmails_() {
  const s = String(setting_('PROC_EMAILS') || '').split(/[,;\s]+/).map(norm_).filter(isAllowed_);
  usersList_().forEach(function (u) { if (u.active && u.procurement) s.push(u.email); });
  return s.filter(function (x, i, a) { return a.indexOf(x) === i; });
}
/** v3.3: the public Web App URL used in every link (e-mails, QR, buttons).
 *  ScriptApp.getService().getUrl() can return an internal/legacy deployment ID that opens
 *  «Sorry, unable to open the file at this time» — so the real /exec URL is pinned here
 *  (override from Settings › APP_URL if the deployment ever changes). */
const WEB_APP_URL = 'https://script.google.com/macros/s/AKfycbyri6uknwOxquUaXBhE5Q4oqDUuaTYWMlqpRkDewHwl7PUeWGrCJUTuJxmbWGqv7FC6/exec';
function appUrl_() {
  let u = '';
  try { u = String(setting_('APP_URL') || '').trim(); } catch (e) {}
  if (!/^https:\/\/script\.google\.com\/(a\/[^/]+\/)?macros\/s\/[\w-]+\/exec$/.test(u)) u = WEB_APP_URL;
  return u;
}
function poUrl_(id) { return appUrl_() + '?po=' + encodeURIComponent(id); }
function esc_(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
/* ======================= E-mail template (v1.8) =======================
 *  One professional, branded layout for every notification: brand bar (SRU · ICTD), platform band, status strip
 *  and badge per type, PO data card, highlighted note, left-to-right code boxes (verify code · SHA-256),
 *  bulletproof button, ITOC footer. Table-based with inline styles for Gmail / Outlook; plain-text part included.
 * ===================================================================== */
const MAIL_ASSETS = 'https://ictsru.github.io/PR/assets/';   // hosted logos (e-mail clients do not show embedded data: images)
const TONES_ = {
  info:    { c: '#0a6eaa', bg: '#e6f3fa' }, warn: { c: '#9a5b00', bg: '#fff4e0' }, ok: { c: '#1d7a46', bg: '#e8f5ee' },
  bad:     { c: '#b42318', bg: '#fdecea' }, back: { c: '#a3195b', bg: '#fff0f6' }, brand: { c: '#501e8c', bg: '#f0ebf8' }, grey: { c: '#5f5670', bg: '#efedf2' }
};
const MAIL_TYPES_ = {
  request:      { tone: 'warn',  badge: 'مطلوب توقيعك',           cta: 'مراجعة الطلب والتوقيع' },
  reminder:     { tone: 'warn',  badge: 'تذكير بالتوقيع',          cta: 'مراجعة الطلب والتوقيع' },
  submitted:    { tone: 'info',  badge: 'طلب جديد للمراجعة',       cta: 'مراجعة الطلب وتحديد المسار' },
  forwarded:    { tone: 'info',  badge: 'أُحيل إلى المشتريات',      cta: 'متابعة الطلب' },
  'step-signed':{ tone: 'ok',    badge: 'تم التوقيع',              cta: 'متابعة الطلب' },
  approved:     { tone: 'ok',    badge: 'مكتمل ومعتمد',            cta: 'فتح طلب الشراء المعتمد' },
  rejected:     { tone: 'bad',   badge: 'مرفوض',                   cta: 'فتح الطلب' },
  'return':     { tone: 'back',  badge: 'معاد للاستكمال',           cta: 'استكمال الطلب' },
  cancel:       { tone: 'grey',  badge: 'ملغى',                    cta: 'فتح الطلب' },
  escalation:   { tone: 'bad',   badge: 'تصعيد — تأخر التوقيع',     cta: 'متابعة الطلب' },
  access:       { tone: 'brand', badge: 'طلب صلاحية دخول',          cta: 'مراجعة الطلب' },
  'access-ok':  { tone: 'ok',    badge: 'تمت الموافقة',            cta: 'الدخول إلى المنصة' },
  'access-no':  { tone: 'grey',  badge: 'لم تتم الموافقة',          cta: '' },
  specs:        { tone: 'info',  badge: 'مطلوب إعداد المواصفات الفنية', cta: 'إدخال المواصفات الفنية' },
  'specs-done': { tone: 'ok',    badge: 'اكتملت المواصفات الفنية',   cta: 'تحديد مصفوفة الموافقات' },
  'specs-recall':{ tone: 'grey', badge: 'أُلغيت الإحالة',            cta: 'فتح الطلب' }
};
function slotAr_(k) { const p = String(k).split('.'); return ({ R: 'يعد', C: 'يقترح / يوصي', A: 'يعتمد', I: 'يعلم' })[p[1]] + ' — ' + (p[0] === 'cons' ? 'المستهلكات أو الخدمات' : 'الأصول'); }
function ltr_(v) { return '<span dir="ltr" style="unicode-bidi:isolate;font-family:Consolas,\'Courier New\',monospace">' + esc_(v) + '</span>'; }
function fmtMoney_(n) { return Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
function fmtWhen_(iso) { try { return fmt_(new Date(iso), 'yyyy-MM-dd · HH:mm'); } catch (e) { return ''; } }
/**
 * o = { type, title, intro, d?, rows?[[label, html]], box?{label,text,tone}, codes?[{label,value}], signers?bool,
 *       cta?{label,url}, link2?{label,url}, attach?name, foot? }
 * returns { html, text }
 */
function buildMail_(o) {
  const T = MAIL_TYPES_[o.type] || { tone: 'brand', badge: '', cta: 'فتح المنصة' }, tn = TONES_[T.tone];
  const F = 'font-family:Tahoma,\'Segoe UI\',Arial,sans-serif;', d = o.d, text = [];
  const ctaUrl = (o.cta && o.cta.url) || (d ? poUrl_(d.meta.id) : appUrl_()), ctaLabel = (o.cta && o.cta.label) || T.cta;
  let h = '<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + esc_(o.title) + '</title></head>' +
    '<body style="margin:0;padding:0;background:#f2eff7">' +
    '<div style="display:none;max-height:0;overflow:hidden;opacity:0">' + esc_((o.intro || o.title).slice(0, 140)) + '</div>' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f2eff7"><tr><td align="center" style="padding:24px 10px">' +
    '<table role="presentation" width="640" cellpadding="0" cellspacing="0" border="0" dir="rtl" style="width:640px;max-width:100%;background:#ffffff;border:1px solid #e3dcef;border-radius:8px;overflow:hidden;' + F + 'color:#241436">' +
    // brand bar
    '<tr><td style="padding:12px 22px;background:#ffffff;border-bottom:1px solid #efeaf6"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>' +
    '<td align="right" valign="middle"><img src="' + MAIL_ASSETS + 'sru-logo.png" height="40" alt="جامعة سليمان الراجحي" style="display:block;height:40px;border:0"></td>' +
    '<td align="left" valign="middle"><img src="' + MAIL_ASSETS + 'ictd-logo.png" height="40" alt="الإدارة التنفيذية للاتصالات وتقنية المعلومات" style="display:block;height:40px;border:0"></td></tr></table></td></tr>' +
    // platform band
    '<tr><td bgcolor="#501e8c" style="background:#501e8c;background-image:linear-gradient(110deg,#501e8c 0%,#4a1f8a 50%,#2b3f9e 100%);padding:16px 22px;color:#ffffff">' +
    '<div style="font-size:18px;font-weight:bold;line-height:1.4">' + esc_(APP_NAME) + '</div>' +
    '<div dir="ltr" style="font-size:12px;color:#d9cdee;text-align:right;line-height:1.5">Purchase Request Platform · POFlow</div></td></tr>' +
    '<tr><td style="height:4px;line-height:4px;font-size:0;background:' + tn.c + '">&nbsp;</td></tr>' +
    // title
    '<tr><td style="padding:24px 28px 6px">' +
    (T.badge ? '<span style="display:inline-block;background:' + tn.bg + ';color:' + tn.c + ';border:1px solid ' + tn.c + '33;border-radius:14px;padding:3px 12px;font-size:12px;font-weight:bold">' + esc_(T.badge) + '</span>' : '') +
    '<h1 style="margin:10px 0 6px;font-size:21px;line-height:1.5;color:#3a1464;font-weight:bold">' + esc_(o.title) + '</h1>' +
    (o.intro ? '<p style="margin:0 0 6px;font-size:14px;line-height:1.9;color:#3d3150">' + esc_(o.intro).replace(/\n/g, '<br>') + '</p>' : '') + '</td></tr>';
  text.push(o.title, '', o.intro || '');
  // highlighted box
  if (o.box && o.box.text) {
    const bt = TONES_[o.box.tone || T.tone];
    h += '<tr><td style="padding:10px 28px 4px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td style="background:' + bt.bg + ';border-right:4px solid ' + bt.c + ';border-radius:4px;padding:12px 14px;font-size:14px;line-height:1.8;color:#241436">' +
      (o.box.label ? '<div style="font-weight:bold;color:' + bt.c + ';margin-bottom:2px">' + esc_(o.box.label) + '</div>' : '') + esc_(o.box.text).replace(/\n/g, '<br>') + '</td></tr></table></td></tr>';
    text.push('', (o.box.label ? o.box.label + ': ' : '') + o.box.text);
  }
  // PO card
  if (d) {
    const t = totals_(d), m = d.meta;
    const rows = [['رقم الطلب', ltr_(m.id)], m.serial ? ['الرقم التسلسلي', ltr_(m.serial)] : null, ['الإصدار', ltr_('v' + m.version)], ['الجهة الطالبة', esc_(m.dept)],
      ['الموضوع', '<b>' + esc_(m.subject) + '</b>'], m.supplier ? ['المورد', esc_(m.supplier)] : null,
      ['الإجمالي التقديري', '<b dir="ltr" style="unicode-bidi:isolate">' + fmtMoney_(t.all) + ' ' + esc_(m.currency) + '</b>'],
      ['الحالة', '<span style="color:' + tn.c + ';font-weight:bold">' + esc_(STATUS_AR[m.status] || m.status) + '</span>']].concat(o.rows || []).filter(Boolean);
    h += '<tr><td style="padding:14px 28px 4px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e3dcef;border-radius:6px;border-collapse:separate;overflow:hidden">' +
      '<tr><td colspan="2" style="background:#f7f5fb;padding:9px 14px;font-size:13px;font-weight:bold;color:#501e8c;border-bottom:1px solid #e3dcef">بيانات طلب الشراء</td></tr>' +
      rows.map(function (r, i) { return '<tr><td width="34%" style="padding:9px 14px;font-size:13px;color:#6b5a80;vertical-align:top;' + (i ? 'border-top:1px solid #f0ecf6;' : '') + '">' + r[0] + '</td><td style="padding:9px 14px;font-size:14px;color:#241436;' + (i ? 'border-top:1px solid #f0ecf6;' : '') + '">' + r[1] + '</td></tr>'; }).join('') +
      '</table></td></tr>';
    text.push('', 'رقم الطلب: ' + m.id + (m.serial ? ' · ' + m.serial : '') + ' · v' + m.version, 'الجهة الطالبة: ' + m.dept, 'الموضوع: ' + m.subject, 'الإجمالي: ' + fmtMoney_(t.all) + ' ' + m.currency, 'الحالة: ' + (STATUS_AR[m.status] || ''));
  }
  // signers progress
  if (d && o.signers) {
    const sg = (d.steps || []).filter(function (s) { return s.kind === 'sign'; });
    const st = { signed: ['✔', '#1d7a46'], current: ['⏳', '#9a5b00'], rejected: ['✖', '#b42318'], pending: ['•', '#9a90a8'] };
    h += '<tr><td style="padding:12px 28px 4px"><div style="font-size:13px;font-weight:bold;color:#501e8c;margin-bottom:6px">تسلسل التوقيعات</div><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="font-size:13px">' +
      sg.map(function (s) { const k = st[s.state] || st.pending, g = s.sig || {};
        return '<tr><td width="24" style="padding:5px 0;color:' + k[1] + ';font-weight:bold;vertical-align:top">' + k[0] + '</td><td style="padding:5px 4px;vertical-align:top"><b>' + esc_(g.signerName || s.name || s.email) + '</b><br><span style="color:#6b5a80;font-size:12px">' + esc_(s.title || '') + (g.onBehalfOf ? ' · بالنيابة عن ' + esc_(g.onBehalfOf) : '') + '</span></td>' +
          '<td align="left" style="padding:5px 0;color:#6b5a80;font-size:12px;white-space:nowrap;vertical-align:top" dir="ltr">' + esc_(g.at ? fmtWhen_(g.at) : (s.rejectedAt ? fmtWhen_(s.rejectedAt) : '')) + '</td></tr>'; }).join('') + '</table></td></tr>';
  }
  // code boxes
  (o.codes || []).forEach(function (c) {
    h += '<tr><td style="padding:10px 28px 0"><div style="font-size:12px;color:#6b5a80;margin-bottom:3px">' + esc_(c.label) + '</div>' +
      '<div dir="ltr" style="background:#f7f5fb;border:1px solid #e3dcef;border-radius:4px;padding:9px 12px;font-family:Consolas,\'Courier New\',monospace;font-size:' + (c.big ? '18px;font-weight:bold;letter-spacing:1px;color:#1d7a46' : '12px;color:#241436') + ';text-align:left;word-break:break-all">' + esc_(c.value) + '</div></td></tr>';
    text.push(c.label + ': ' + c.value);
  });
  if (o.attach) h += '<tr><td style="padding:12px 28px 0;font-size:13px;color:#241436">📎 مرفق: ' + ltr_(o.attach) + '</td></tr>';
  // button
  if (ctaLabel) {
    h += '<tr><td align="right" style="padding:22px 28px 6px"><table role="presentation" cellpadding="0" cellspacing="0"><tr><td bgcolor="#501e8c" style="border-radius:4px;background:#501e8c">' +
      '<a href="' + ctaUrl + '" target="_blank" style="display:inline-block;padding:12px 26px;font-size:15px;font-weight:bold;color:#ffffff;text-decoration:none;border-radius:4px;' + F + '">' + esc_(ctaLabel) + '</a></td>' +
      (o.link2 ? '<td style="padding-right:10px"><a href="' + o.link2.url + '" target="_blank" style="display:inline-block;padding:11px 18px;font-size:14px;color:#501e8c;text-decoration:none;border:1px solid #501e8c;border-radius:4px;' + F + '">' + esc_(o.link2.label) + '</a></td>' : '') +
      '</tr></table>' +
      '<div style="font-size:11px;color:#9a90a8;margin-top:10px;line-height:1.6">إذا لم يعمل الزر، انسخ الرابط التالي: <span dir="ltr" style="unicode-bidi:isolate;word-break:break-all">' + esc_(ctaUrl) + '</span></div></td></tr>';
    text.push('', ctaLabel + ': ' + ctaUrl);
  }
  if (o.foot) h += '<tr><td style="padding:10px 28px 0;font-size:12px;color:#6b5a80;line-height:1.7">' + esc_(o.foot) + '</td></tr>';
  // footer
  h += '<tr><td style="padding:22px 28px 0"><div style="border-top:1px solid #efeaf6;font-size:0;line-height:0">&nbsp;</div></td></tr>' +
    '<tr><td style="padding:12px 28px 20px;font-size:12px;color:#6b5a80;line-height:1.8">مع التحية،<br><b style="color:#3a1464">مركز العمليات التقنية ITOC</b><br>الإدارة التنفيذية للاتصالات وتقنية المعلومات — جامعة سليمان الراجحي</td></tr>' +
    '<tr><td bgcolor="#3a1464" style="background:#3a1464;background-image:linear-gradient(110deg,#3a1464 0%,#2e2a80 100%);padding:14px 22px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>' +
    '<td valign="middle" style="font-size:11px;color:#e6dcf5;line-height:1.7;' + F + '">رسالة آلية من منصة طلبات الشراء — يُرجى عدم الرد عليها.<br><span dir="ltr" style="unicode-bidi:isolate">For Support: Dial <b style="color:#8fd3ff">*</b> or e-mail <a href="mailto:servicedesk@sr.edu.sa" style="color:#ffffff">servicedesk@sr.edu.sa</a> · POFlow v' + APP_VERSION + '</span></td>' +
    '<td align="left" valign="middle" width="110"><a href="https://ictsru.github.io/ITOC/#forms" target="_blank" style="display:inline-block;background:#ffffff;border-radius:4px;padding:4px 8px"><img src="' + MAIL_ASSETS + 'itoc-logo.png" height="28" alt="ITOC" style="display:block;height:28px;border:0"></a></td></tr></table></td></tr>' +
    '</table></td></tr></table></body></html>';
  text.push('', '— مركز العمليات التقنية ITOC · الإدارة التنفيذية للاتصالات وتقنية المعلومات · جامعة سليمان الراجحي', 'رسالة آلية — POFlow v' + APP_VERSION);
  return { html: h, text: text.join('\n') };
}
/** In-app notification for each recipient + e-mail (unless quiet). body = text or {intro, box, codes, rows, signers, cta, link2, attach, foot}. */
function notify_(to, d, type, title, body, quiet, attachments) {
  to = (to || []).map(norm_).filter(isAllowed_).filter(function (x, i, a) { return a.indexOf(x) === i; });
  if (!to.length) return 0;
  const sh = sheet_(SH_NOTIFY), now = new Date().toISOString();
  to.forEach(function (e) { sh.appendRow([Utilities.getUuid().slice(0, 10), now, e, d.meta.id, type, title, 'FALSE']); });
  if (quiet) return to.length;
  const o = Object.assign({ type: type, title: title, d: d }, typeof body === 'object' && body ? body : { intro: body || '' });
  const mail = buildMail_(o);
  sendMail_(to, mailSubject_(title, d), mail.html, attachments, mail.text);
  return to.length;
}
function mailSubject_(title, d) { return title + (d ? ' — ' + d.meta.id + (d.meta.subject ? ' · ' + String(d.meta.subject).slice(0, 60) : '') : '') + ' | POFlow'; }
function notifyStep_(d, s, type) {
  if (!s) return;
  const pr = [s.email].concat(delegatesOf_(s.email)), rem = type === 'reminder';
  s.notifiedAt = new Date().toISOString();
  const prev = (d.steps || []).filter(function (x) { return x.sig; }).pop();
  notify_(pr, d, type, rem ? 'تذكير: طلب الشراء بانتظار توقيعك' : 'مطلوب توقيعك على طلب شراء', {
    intro: 'السلام عليكم،\n' + (rem ? 'نذكّركم بأن طلب الشراء التالي ما زال بانتظار توقيعكم منذ ' + fmtWhen_(s.since) + '.' : 'وصلكم طلب الشراء التالي للتوقيع إلكترونيًا ضمن تسلسل الاعتماد المعتمد.') +
           ' يُرجى مراجعة المستند ومرفقاته، ثم التوقيع في الموضع المحدد لكم أو الرفض مع ذكر السبب.',
    rows: [['المطلوب منكم', '<b>' + esc_(s.title || 'التوقيع') + '</b>' + (s.phase === 'requester' ? ' <span style="color:#6b5a80">(توقيع الجهة الطالبة)</span>' : '')],
           ['موضع التوقيع', esc_((s.slots || []).map(slotAr_).join('، '))],
           prev ? ['آخر توقيع', esc_(prev.sig.signerName + ' — ' + (prev.title || '')) + ' <span dir="ltr" style="color:#6b5a80">' + esc_(fmtWhen_(prev.sig.at)) + '</span>'] : null,
           d.meta.targetDate ? ['الموعد المستهدف', '<b style="color:#9a5b00">' + ltr_(d.meta.targetDate) + '</b>'] : null].filter(Boolean),
    box: d.meta.procNote && s.phase !== 'requester' ? { label: 'توجيه إدارة المشتريات', text: d.meta.procNote, tone: 'brand' } : null,
    foot: 'تحتاج إلى توقيعك المشفّر ورقمك السري. أول مرة؟ سجّل توقيعك من «توقيعاتي» داخل المنصة، أو افتح «كيفية التوقيع».',
    link2: { label: 'كيفية التوقيع', url: appUrl_() + '?page=howto' }
  });
}
function delegatesOf_(email) {
  const today = fmt_(new Date(), 'yyyy-MM-dd');
  try { return delegations_().filter(function (x) { return x.active && norm_(x.fromEmail) === norm_(email) && x.start <= today && x.end >= today; }).map(function (x) { return norm_(x.toEmail); }); }
  catch (e) { return []; }
}
function sendMail_(to, subject, html, attachments, text) {
  try {
    const from = norm_(setting_('MAIL_FROM'));
    let aliases = []; try { aliases = GmailApp.getAliases().map(norm_); } catch (e) {}
    const o = { htmlBody: html, name: APP_NAME + ' — ITOC' }; if (attachments) o.attachments = attachments;
    if (from && aliases.indexOf(from) > -1) { o.from = from; GmailApp.sendEmail(to.join(','), subject, text || '', o); }
    else MailApp.sendEmail(Object.assign({ to: to.join(','), subject: subject, body: text || '' }, o));
  } catch (e) { console.error('mail failed: ' + e); }
}
function notifications_(email) {
  const sh = sheet_(SH_NOTIFY), n = sh.getLastRow() - 1; if (n < 1) return [];
  const from = Math.max(2, sh.getLastRow() - 1500);
  return sh.getRange(from, 1, sh.getLastRow() - from + 1, NOTIFY_HEADERS.length).getDisplayValues()
    .map(function (r, i) { return { nid: r[0], at: r[1], to: r[2], poId: r[3], type: r[4], title: r[5], read: String(r[6]).toUpperCase() === 'TRUE', _row: from + i }; })
    .filter(function (x) { return norm_(x.to) === email; }).reverse().slice(0, 60);
}
function markRead_(email, p) {
  const sh = sheet_(SH_NOTIFY), list = notifications_(email);
  list.forEach(function (x) { if (!x.read && (p.all || (p.ids || []).indexOf(x.nid) > -1)) sh.getRange(x._row, 7).setValue('TRUE'); });
  return { ok: true };
}
/** Time-driven (hourly): reminds the current signer after REMIND_HOURS, escalates after ESCALATE_DAYS or past the target date. */
function remindPending() {
  setup_();
  const H = Number(setting_('REMIND_HOURS')) || 24, D = Number(setting_('ESCALATE_DAYS')) || 3, esc = norm_(setting_('ESCALATE_EMAIL'));
  const sh = sheet_(SH_PO), n = sh.getLastRow() - 1; if (n < 1) return 0;
  const now = Date.now(), today = fmt_(new Date(), 'yyyy-MM-dd');
  let sent = 0;
  for (let i = 0; i < n; i++) {
    const row = i + 2, d = readJson_(sh, row, PO_HEADERS.length + 1);
    if (d && (d.signDocs || []).some(function (x) { return x.status === 'open'; })) {   // v3.1 — documents to sign
      let dc = false;
      d.signDocs.forEach(function (x) { if (x.status !== 'open') return; x.signers.forEach(function (g) {
        if (g.state === 'current' && now - (Date.parse(g.notifiedAt || g.since || '') || now) >= H * 36e5) { docNotify_(d, x, [g], 'reminder'); sent++; dc = true; } }); });
      if (dc) sh.getRange(row, PO_HEADERS.length + 1, 1, JSON_COLS).setValues([chunk_(JSON.stringify(d))]);
    }
    if (!d || ['req_sign', 'signing', 'tech_specs'].indexOf(d.meta.status) === -1) continue;
    if (d.meta.status === 'tech_specs') {   // v1.9 — technical-specs stage: reminder + escalation
      const sp = d.meta.specs; if (!sp) continue;
      let ch = false; const since = Date.parse(sp.requestedAt || '') || now, last = Date.parse(sp.notifiedAt || sp.requestedAt || '') || now;
      if (now - last >= H * 36e5) { notifySpecs_(d, 'reminder'); sent++; ch = true; }
      if (((now - since >= D * 864e5) || (sp.due && sp.due < today)) && esc && sp.escalatedOn !== today) {
        notify_([esc].concat(procEmails_()), d, 'escalation', 'تصعيد: تأخر إعداد المواصفات الفنية', { intro: 'تجاوز طلب الشراء التالي المدة المستهدفة لدى جهة إعداد المواصفات الفنية.', rows: [['لدى', '<b>' + esc_(sp.name || sp.email) + '</b> ' + ltr_(sp.email)], ['منذ', ltr_(fmtWhen_(sp.requestedAt))], sp.due ? ['الموعد المطلوب', ltr_(sp.due)] : null].filter(Boolean) });
        sp.escalatedOn = today; sent++; ch = true;
      }
      if (ch) sh.getRange(row, PO_HEADERS.length + 1, 1, JSON_COLS).setValues([chunk_(JSON.stringify(d))]);
      continue;
    }
    let changed = false;
    currents_(d).forEach(function (s) {
    const since = Date.parse(s.since || '') || now, last = Date.parse(s.notifiedAt || s.since || '') || now;
    if (now - last >= H * 36e5) { notifyStep_(d, s, 'reminder'); sent++; changed = true; }
    const late = (now - since >= D * 864e5) || (d.meta.targetDate && d.meta.targetDate < today);
    if (late && esc && s.escalatedOn !== today) {
      notify_([esc].concat(procEmails_()), d, 'escalation', 'تصعيد: تأخر توقيع طلب الشراء', { intro: 'تجاوز طلب الشراء التالي المدة المستهدفة لدى أحد الموقّعين. يُرجى المتابعة، أو تفعيل تفويض مؤقت، أو تعديل المسار عند الحاجة.', rows: [['الخطوة الحالية', '<b>' + esc_(s.title || '') + '</b> — ' + esc_(s.name || s.email)], ['بانتظار منذ', ltr_(fmtWhen_(new Date(since).toISOString()))], d.meta.targetDate ? ['الموعد المستهدف', ltr_(d.meta.targetDate)] : null].filter(Boolean), signers: true });
      s.escalatedOn = today; sent++; changed = true;
      audit_log_('system', { action: 'escalate', poId: d.meta.id, version: d.meta.version, step: s.key, detail: esc });
    }
    });
    if (changed) { const json = chunk_(JSON.stringify(d)); sh.getRange(row, PO_HEADERS.length + 1, 1, JSON_COLS).setValues([json]); }
  }
  return sent;
}

/* =============================== Audit trail =============================== */

function audit_log_(email, o) {
  try {
    const d = new Date(), sh = sheet_(SH_AUDIT);
    sh.appendRow(AUDIT_HEADERS.map(function (k) {
      if (k === 'timestamp') return d.toISOString();
      if (k === 'date') return fmt_(d, 'yyyy-MM-dd');
      if (k === 'time') return fmt_(d, 'HH:mm:ss');
      if (k === 'email') return email;
      const v = o[k] == null ? '' : String(o[k]);
      return /^[=+\-@]/.test(v) ? "'" + v : v;
    }));
  } catch (e) { console.error('audit failed: ' + e); }
}
function audit_(p) {
  const sh = sheet_(SH_AUDIT), n = sh.getLastRow() - 1; if (n < 1) return [];
  const from = Math.max(2, sh.getLastRow() - 3000);
  let rows = sh.getRange(from, 1, sh.getLastRow() - from + 1, AUDIT_HEADERS.length).getDisplayValues().map(function (r) {
    const o = {}; AUDIT_HEADERS.forEach(function (k, i) { o[k] = r[i]; }); return o;
  });
  if (p.poId) rows = rows.filter(function (r) { return r.poId === p.poId; });
  if (p.q) { const q = String(p.q).toLowerCase(); rows = rows.filter(function (r) { return JSON.stringify(r).toLowerCase().indexOf(q) > -1; }); }
  return rows.reverse().slice(0, 800);
}

/* ======================= E-signature register (policy-platform model) =======================
 *  Signature register = this platform's own «Signers» sheet + encrypted files in a private Drive folder.
 *  Encryption / decryption happen ONLY in the browser (Web Crypto, AES-256-GCM, PBKDF2 key from the PIN).
 *  The script never receives a PIN or a clear image of the register; it verifies SHA-256(tag + pepper).
 * ============================================================================================ */
function prop_(k) { return PropertiesService.getScriptProperties().getProperty(k); }
function folderProp_(key, name) {
  let id = prop_(key);
  if (id) { try { DriveApp.getFolderById(id); return id; } catch (e) {} }
  id = (ROOT_FOLDER_ID ? DriveApp.getFolderById(ROOT_FOLDER_ID).createFolder(name) : DriveApp.createFolder(name)).getId();
  PropertiesService.getScriptProperties().setProperty(key, id); return id;
}
function pepper_() {
  let p = prop_('SIG_PEPPER');
  if (!p) { p = Utilities.getUuid() + Utilities.getUuid(); PropertiesService.getScriptProperties().setProperty('SIG_PEPPER', p); }
  return p;
}
function hashTag_(tag) { return sha_(tag + '|' + pepper_()); }
function sigFolder_() { return folderProp_('SIG_FOLDER_ID', 'POFlow-Signatures-Encrypted'); }
function finalFolder_() { return folderProp_('PO_FINAL_FOLDER_ID', 'POFlow-Approved-PDFs'); }
function imgFolder_() { return DriveApp.getFolderById(folderProp_('SIG_IMG_FOLDER_ID', 'POFlow-Signature-Images')); }

function sigRows_() {
  const sh = sheet_(SH_SIGNERS); if (sh.getLastRow() < 2) return [];
  return sh.getRange(2, 1, sh.getLastRow() - 1, SIGNERS_HEADERS.length).getValues().map(function (r, i) {
    const o = { _row: i + 2 }; SIGNERS_HEADERS.forEach(function (k, j) { o[k] = r[j]; }); return o;
  });
}
function sigUpdate_(row, o) {
  const rg = sheet_(SH_SIGNERS).getRange(row, 1, 1, SIGNERS_HEADERS.length), cur = rg.getValues()[0];
  SIGNERS_HEADERS.forEach(function (k, j) { if (k in o) cur[j] = String(o[k]); }); rg.setValues([cur]);
}
function sigRow_(id) { const r = sigRows_().filter(function (x) { return x.id === id && x.status === 'active'; })[0]; if (!r) throw new Error('التوقيع غير موجود'); return r; }
function mySigRow_(email, id) { const r = sigRow_(id); if (norm_(r.ownerEmail) !== email) throw new Error('هذا التوقيع ليس مسجّلًا باسم حسابك'); return r; }
function mySigs_(email) {
  const now = Date.now();
  return sigRows_().filter(function (r) { return r.status === 'active' && norm_(r.ownerEmail) === email; }).map(function (r) {
    return { id: r.id, name: r.name, position: r.position, org: r.org, authSalt: r.authSalt, iter: Number(r.iter), createdAt: String(r.createdAt), locked: Number(r.lockUntil) > now };
  });
}
function allSigs_() {
  const now = Date.now();
  return sigRows_().filter(function (r) { return r.status === 'active'; }).map(function (r) {
    return { id: r.id, name: r.name, position: r.position, ownerEmail: String(r.ownerEmail || ''), createdAt: String(r.createdAt), createdBy: String(r.createdBy || ''), locked: Number(r.lockUntil) > now };
  });
}
function verifySig_(r, tag) {
  const now = Date.now(), until = Number(r.lockUntil) || 0;
  if (until > now) return { ok: false, locked: true, msg: 'التوقيع مقفل مؤقتًا — حاول بعد ' + Math.ceil((until - now) / 60000) + ' دقيقة' };
  if (!isB64_(tag, 100)) return { ok: false, msg: 'بيانات تحقق غير صالحة' };
  if (hashTag_(tag) === r.authHash) { if (Number(r.fails)) sigUpdate_(r._row, { fails: '0', lockUntil: '0' }); return { ok: true }; }
  const fails = (Number(r.fails) || 0) + 1;
  if (fails >= SIG_MAX_FAILS) { sigUpdate_(r._row, { fails: '0', lockUntil: String(now + SIG_LOCK_MIN * 60000) }); return { ok: false, locked: true, msg: 'تجاوزت عدد المحاولات — تم قفل التوقيع ' + SIG_LOCK_MIN + ' دقيقة' }; }
  sigUpdate_(r._row, { fails: String(fails) });
  return { ok: false, msg: 'رقم سري غير صحيح — المحاولات المتبقية: ' + (SIG_MAX_FAILS - fails) };
}
function validEnvelope_(enc, auth) {
  if (!enc || !auth) throw new Error('بيانات التشفير ناقصة');
  if (!isB64_(enc.salt, 64) || !isB64_(enc.iv, 64) || !isB64_(enc.ct, 1500000) || !isB64_(auth.salt, 64) || !isB64_(auth.tag, 100)) throw new Error('بيانات التشفير غير صالحة');
  const it = Number(enc.iter); if (!(it >= 100000 && it <= 2000000)) throw new Error('إعدادات التشفير غير صالحة');
}
function sigAdd_(email, p) {
  const name = clean_(p.name, 120); if (!name) throw new Error('الاسم مطلوب');
  const admin = perms_(userInfo_(email).role).admin, owner = admin && p.ownerEmail ? norm_(p.ownerEmail) : email;
  if (!isAllowed_(owner)) throw new Error('بريد صاحب التوقيع غير صالح');
  validEnvelope_(p.enc, p.auth);
  const lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    const id = Utilities.getUuid(), file = DriveApp.getFolderById(sigFolder_()).createFile(id + '.enc', p.enc.ct, MimeType.PLAIN_TEXT), now = new Date().toISOString();
    const o = { id: id, name: name, position: clean_(p.position, 120), org: clean_(p.org, 160), fileId: file.getId(), encSalt: p.enc.salt, encIv: p.enc.iv, iter: String(p.enc.iter),
                authSalt: p.auth.salt, authHash: hashTag_(p.auth.tag), fails: '0', lockUntil: '0', status: 'active', createdBy: email, createdAt: now, updatedAt: now, ownerEmail: owner };
    sheet_(SH_SIGNERS).appendRow(SIGNERS_HEADERS.map(function (k) { return o[k] === undefined ? '' : String(o[k]); }));
    audit_log_(email, { action: 'add-signature', detail: name + (owner !== email ? ' for ' + owner : ''), result: 'success' });
    return { ok: true, id: id };
  } finally { lock.releaseLock(); }
}
function sigUnlock_(email, p) {
  const r = mySigRow_(email, p.id), v = verifySig_(r, p.tag);
  audit_log_(email, { action: p.purpose === 'sign' ? 'unlock-for-sign' : (p.purpose === 'pin-change' ? 'pin-change' : 'preview'), detail: r.name, result: v.ok ? 'success' : (v.locked ? 'locked' : 'failed') });
  if (!v.ok) return v;
  return { ok: true, enc: { salt: r.encSalt, iv: r.encIv, ct: DriveApp.getFileById(r.fileId).getBlob().getDataAsString(), iter: Number(r.iter) } };
}
function sigPin_(email, p) {
  const r = mySigRow_(email, p.id), v = verifySig_(r, p.tag); if (!v.ok) return v;
  validEnvelope_(p.enc, p.auth);
  DriveApp.getFileById(r.fileId).setContent(p.enc.ct);
  sigUpdate_(r._row, { encSalt: p.enc.salt, encIv: p.enc.iv, iter: String(p.enc.iter), authSalt: p.auth.salt, authHash: hashTag_(p.auth.tag), updatedAt: new Date().toISOString() });
  audit_log_(email, { action: 'pin-changed', detail: r.name, result: 'success' });
  return { ok: true };
}
function sigDelete_(email, p) {
  const r = perms_(userInfo_(email).role).admin ? sigRow_(p.id) : mySigRow_(email, p.id);
  try { DriveApp.getFileById(r.fileId).setTrashed(true); } catch (e) {}
  sigUpdate_(r._row, { status: 'deleted', updatedAt: new Date().toISOString() });
  audit_log_(email, { action: 'delete-signature', detail: r.name, result: 'success' });
  return { ok: true };
}
function sigImg_(v) {
  if (!v) return '';
  v = String(v);
  if (v.length > 120000 || !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+\/=]+$/.test(v)) throw new Error('صورة التوقيع غير صالحة أو كبيرة جدًا');
  return v;
}
/** The signer adds the picture of an existing signature (PIN-verified). */
function sigShow_(email, role, p) {
  const lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    const L = load_(p.id), d = L.d, s = (d.steps || []).filter(function (x) { return x.key === p.step; })[0];
    if (!s || !s.sig) throw new Error('هذه الخطوة غير موقّعة');
    if (norm_(s.sig.by) !== email) throw new Error('يظهر صورة التوقيع صاحبه فقط');
    if (isFinal_(d.meta.id, d.meta.version)) throw new Error('صدرت النسخة النهائية');
    const sg = mySigRow_(email, s.sig.signerId), img = sigImg_(p.img), blur = sigImg_(p.blur);
    if (!img) throw new Error('صورة التوقيع مفقودة');
    const v = verifySig_(sg, p.tag);
    audit_log_(email, { action: 'show-image', poId: d.meta.id, version: d.meta.version, step: s.key, result: v.ok ? 'success' : 'failed' });
    if (!v.ok) return v;
    vaultPut_(d.meta.id, d.meta.version, s.key, sg.id, img, blur);
    project_(d);
    const at = persist_(d, email, {});
    return { ok: true, data: d, updatedAt: at };
  } finally { lock.releaseLock(); }
}

/* ----- signature display (stamp · image · blur), image vault ----- */
function displayDefault_() { const m = prop_('SIG_DISPLAY_DEFAULT'); return MODES_.indexOf(m) > -1 ? m : DEFAULT_SIG_MODE; }
function modeOf_(d) { return (d && d.meta && MODES_.indexOf(d.meta.sigDisplay) > -1) ? d.meta.sigDisplay : displayDefault_(); }
function vaultName_(id, ver, key) { return String(id).toUpperCase() + '_v' + ver + '_' + key + '.json'; }
function vaultPut_(id, ver, key, signerId, img, blur) {
  const f = imgFolder_(), name = vaultName_(id, ver, key), it = f.getFilesByName(name); while (it.hasNext()) it.next().setTrashed(true);
  f.createFile(name, JSON.stringify({ signerId: signerId, img: img, blur: blur || '', at: new Date().toISOString() }), MimeType.PLAIN_TEXT);
}
function vaultGet_(id, ver, key) { const it = imgFolder_().getFilesByName(vaultName_(id, ver, key)); if (!it.hasNext()) return null; try { return JSON.parse(it.next().getBlob().getDataAsString()); } catch (e) { return null; } }
function vaultDel_(id, ver, key) { const it = imgFolder_().getFilesByName(vaultName_(id, ver, key)); while (it.hasNext()) it.next().setTrashed(true); }
/** Rewrites each signed step's picture fields from the vault according to the display mode (never persisted clear in 'blur'/'stamp'). */
function project_(d) {
  const mode = modeOf_(d), ver = String(d.meta.version);
  (d.steps || []).forEach(function (s) {
    if (!s.sig) return;
    const v = vaultGet_(d.meta.id, ver, s.key);
    delete s.sig.img; delete s.sig.imgBlur; s.sig.hasImg = !!(v && v.img);
    if (!v) return;
    if (mode === 'image') s.sig.img = v.img; else if (mode === 'blur' && v.blur) s.sig.imgBlur = v.blur;
  });
}
function setDefaultDisplay_(email, p) {
  const m = String(p.mode || ''); if (MODES_.indexOf(m) === -1) throw new Error('طريقة عرض غير معروفة');
  PropertiesService.getScriptProperties().setProperty('SIG_DISPLAY_DEFAULT', m);
  audit_log_(email, { action: 'display-default', detail: m });
  return { ok: true, mode: m };
}
function setDisplay_(email, role, p) {
  const m = String(p.mode || ''); if (MODES_.indexOf(m) === -1) throw new Error('طريقة عرض غير معروفة');
  const lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    const L = load_(p.id), d = L.d;
    if (isFinal_(d.meta.id, d.meta.version)) throw new Error('صدرت النسخة النهائية — لا يمكن تغيير طريقة العرض');
    const blurs = p.blurs || {};
    Object.keys(blurs).forEach(function (k) { const b = sigImg_(blurs[k]), v = vaultGet_(d.meta.id, d.meta.version, k); if (b && v && v.img && !v.blur) vaultPut_(d.meta.id, d.meta.version, k, v.signerId, v.img, b); });
    d.meta.sigDisplay = m; project_(d);
    const at = persist_(d, email, {});
    audit_log_(email, { action: 'display-mode', poId: d.meta.id, version: d.meta.version, detail: m });
    return { ok: true, data: d, updatedAt: at, mode: m };
  } finally { lock.releaseLock(); }
}
function finalImages_(email, role, p) {
  const L = load_(p.id), d = L.d;
  if (d.meta.status !== 'approved') throw new Error('لم تكتمل التوقيعات بعد');
  if (!mayFinalize_(d, email, role)) return { ok: false, error: 'forbidden' };
  const out = {}; (d.steps || []).forEach(function (s) { if (s.sig) { const v = vaultGet_(d.meta.id, d.meta.version, s.key); if (v && v.img) out[s.key] = v.img; } });
  audit_log_(email, { action: 'final-images', poId: d.meta.id, version: d.meta.version, detail: Object.keys(out).length + ' images' });
  return { ok: true, images: out };
}

/* ======================= Final PDF · archive · verification ======================= */
function mayFinalize_(d, email, role) {
  if (perms_(role).procurement) return true;
  return (d.steps || []).some(function (s) { return s.sig && norm_(s.sig.by) === email; });
}
function signedRows_() {
  const sh = sheet_(SH_SIGNED); if (sh.getLastRow() < 2) return [];
  return sh.getRange(2, 1, sh.getLastRow() - 1, SIGNED_HEADERS.length).getDisplayValues().map(function (r) { const o = {}; SIGNED_HEADERS.forEach(function (k, j) { o[k] = r[j]; }); return o; });
}
function finalInfo_(id, version) {
  const r = signedRows_().filter(function (x) { return norm_(x.id) === norm_(id) && x.version === String(version); }).pop();
  return r ? { at: r.finalizedAt, by: r.finalizedBy, pdfHash: r.pdfHash, fullHash: r.fullHash, verifyId: r.verifyId } : null;
}
function isFinal_(id, version) { return !!finalInfo_(id, version); }
function verifyId_(id, ver, h) { const x = sha_('verify|' + String(id).toUpperCase() + '|' + ver + '|' + h + '|' + pepper_()).slice(0, 12).toUpperCase(); return x.slice(0, 4) + '-' + x.slice(4, 8) + '-' + x.slice(8, 12); }
function verifyUrl_(vid) { return appUrl_() + '?verify=' + encodeURIComponent(vid); }
function vtoken_(email, role, p) {
  const L = load_(p.id), d = L.d;
  if (d.meta.status !== 'approved') throw new Error('لم تكتمل التوقيعات بعد');
  const vid = verifyId_(d.meta.id, d.meta.version, fullHash_(d));
  return { ok: true, id: vid, url: verifyUrl_(vid), contentHash: contentHash_(d), fullHash: fullHash_(d) };
}
/** The browser renders the A4 PDF; the server checks it, archives it, fingerprints it, e-mails it to procurement + requester + signers + informed. */
function finalize_(email, role, p) {
  const lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    const L = load_(p.id), d = L.d, ver = String(d.meta.version);
    const prev = finalInfo_(d.meta.id, ver); if (prev) return { ok: true, already: true, at: prev.at, verifyId: prev.verifyId };
    if (d.meta.status !== 'approved') throw new Error('لا يمكن إصدار النسخة النهائية قبل اكتمال جميع التوقيعات');
    if (!mayFinalize_(d, email, role)) throw new Error('الإصدار متاح للموقّعين وإدارة المشتريات فقط');
    if (!isB64_(p.pdf, MAX_PDF_B64)) throw new Error('ملف PDF غير صالح أو كبير جدًا');
    const bytes = Utilities.base64Decode(p.pdf);
    if (String.fromCharCode.apply(null, bytes.slice(0, 5).map(function (b) { return (b + 256) % 256; })) !== '%PDF-') throw new Error('الملف ليس PDF');
    const fh = fullHash_(d), ch = contentHash_(d), pdfHash = hexDigest_(bytes), vid = verifyId_(d.meta.id, ver, fh);
    const name = d.meta.id + '_v' + ver + '_approved.pdf';
    const blob = Utilities.newBlob(bytes, 'application/pdf', name);
    const file = DriveApp.getFolderById(finalFolder_()).createFile(blob), now = new Date().toISOString();
    const signers = d.steps.filter(function (s) { return s.sig; }).map(function (s) { return norm_(s.sig.by); });
    const informed = d.steps.filter(function (s) { return s.kind === 'inform'; }).map(function (s) { return norm_(s.email); });
    const to = procEmails_().concat([d.meta.requesterEmail, d.meta.createdBy], signers, informed, OWNER_EMAILS.map(norm_)).filter(function (e, i, a) { return isAllowed_(e) && a.indexOf(e) === i; });
    d.meta.finalizedAt = now; hist_(d, email, 'finalized', 'نسخة PDF نهائية · رمز التحقق ' + vid);
    persist_(d, email, { snapshot: true, reason: 'finalized' });
    sheet_(SH_SIGNED).appendRow([d.meta.id, ver, d.meta.serial, d.meta.subject, ch, fh, file.getId(), pdfHash, now, email, to.join(','), vid]);
    notify_(to, d, 'approved', 'اعتماد نهائي لطلب الشراء — النسخة الموقّعة مرفقة', { intro: 'اكتملت جميع التوقيعات على طلب الشراء التالي، وصدرت النسخة النهائية المعتمدة بصيغة PDF وهي مرفقة بهذه الرسالة ومحفوظة في الأرشيف الإلكتروني للمنصة.', rows: [['تاريخ الاعتماد', ltr_(fmtWhen_(d.meta.approvedAt || now))]], signers: true,
      codes: [{ label: 'رمز التحقق — يُدخل في صفحة «التحقق» أو بمسح رمز QR في الشهادة', value: vid, big: true }, { label: 'بصمة الملف SHA-256', value: pdfHash }], attach: name,
      link2: { label: 'التحقق من المستند', url: verifyUrl_(vid) } }, false, [blob]);
    audit_log_(email, { action: 'finalized', poId: d.meta.id, version: ver, detail: 'pdf ' + pdfHash.slice(0, 16) + ' · ' + vid + ' · sent ' + to.length });
    return { ok: true, at: now, pdfHash: pdfHash, fullHash: fh, verifyId: vid, sentTo: to };
  } finally { lock.releaseLock(); }
}
function finalPdf_(email, role, p) {
  const L = load_(p.id); if (!canView_(L.d, email, role)) return { ok: false, error: 'forbidden' };
  const r = signedRows_().filter(function (x) { return norm_(x.id) === norm_(p.id) && x.version === String(p.version || L.d.meta.version); }).pop();
  if (!r) throw new Error('لا توجد نسخة نهائية لهذا الإصدار');
  const f = DriveApp.getFileById(r.pdfId);
  audit_log_(email, { action: 'final-downloaded', poId: r.id, version: r.version });
  return { ok: true, name: f.getName(), b64: Utilities.base64Encode(f.getBlob().getBytes()) };
}
function verifyReport_(r, how) {
  const vs = sheet_(SH_VER), row = findRow_(vs, [r.id, r.version]);
  let d = null; try { if (row) d = readJson_(vs, row, VER_HEADERS.length + 1); } catch (e) {}
  const okFull = !!d && fullHash_(d) === r.fullHash, okContent = !!d && contentHash_(d) === r.contentHash;
  const signers = d ? d.steps.filter(function (s) { return s.kind === 'sign'; }).map(function (s) {
    const g = s.sig || {}; const expect = s.phase === 'requester' || s.phase === 'preparer' ? r.contentHash : r.fullHash;
    return { title: s.title || '', signer: g.signerName || '', position: g.position || '', by: g.by || '', onBehalfOf: g.onBehalfOf || '', at: g.at || '', match: !!g.docHash && g.docHash === expect };
  }) : [];
  return { ok: true, found: true, how: how, valid: okFull && okContent && signers.length > 0 && signers.every(function (x) { return x.match; }),
           id: r.id, version: r.version, serial: r.serial, subject: r.subject, finalizedAt: r.finalizedAt, finalizedBy: r.finalizedBy,
           contentHash: r.contentHash, fullHash: r.fullHash, pdfHash: r.pdfHash, verifyId: r.verifyId, signers: signers,
           dept: d ? d.meta.dept : '', total: d ? totals_(d).all : 0, currency: d ? d.meta.currency : '' };
}
function verifyById_(email, id) {
  id = String(id || '').trim().toUpperCase().replace(/[^0-9A-F]/g, '');
  if (id.length !== 12) return { ok: true, found: false, error: 'رمز التحقق غير صالح — 12 خانة بالشكل XXXX-XXXX-XXXX' };
  const fmtd = id.slice(0, 4) + '-' + id.slice(4, 8) + '-' + id.slice(8, 12), r = signedRows_().filter(function (x) { return x.verifyId === fmtd; }).pop();
  audit_log_(email, { action: 'verify-code', poId: r ? r.id : '', detail: fmtd, result: r ? 'found' : 'not found' });
  return r ? verifyReport_(r, 'code') : { ok: true, found: false, error: 'لا يوجد طلب شراء معتمد بهذا الرمز' };
}
function verifyByHash_(email, hash) {
  hash = String(hash || '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hash)) return { ok: true, found: false, error: 'بصمة الملف غير صالحة' };
  const r = signedRows_().filter(function (x) { return String(x.pdfHash).toLowerCase() === hash; }).pop();
  audit_log_(email, { action: 'verify-pdf', poId: r ? r.id : '', detail: hash.slice(0, 16), result: r ? 'match' : 'no match' });
  return r ? verifyReport_(r, 'pdf') : { ok: true, found: false, error: 'الملف لا يطابق أي نسخة نهائية معتمدة في المنصة' };
}

/* =============================== Helpers =============================== */

/** v2.1: UI language / theme passed on from the login page (?lang=en|ar&theme=dark|light). */
function uiPrefs_(p) { const o = {}; if (/^(ar|en)$/.test(p.lang || '')) o.lang = p.lang; if (/^(dark|light)$/.test(p.theme || '')) o.theme = p.theme; if (/^(min|classic)$/.test(p.ui || '')) o.ui = p.ui; return o; }
function include(name) { return HtmlService.createHtmlOutputFromFile(name).getContent(); }
function safeJson_(o) { return JSON.stringify(o).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029'); }
function norm_(s) { return String(s || '').trim().toLowerCase(); }
function clean_(s, max) { return String(s == null ? '' : s).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ').trim().slice(0, max); }
function isB64_(s, max) { return typeof s === 'string' && s.length > 0 && s.length <= max && /^[A-Za-z0-9+/=]+$/.test(s); }
function fmt_(d, p) { return Utilities.formatDate(d, TZ, p); }
function hex_(bytes) { return bytes.map(function (b) { const h = ((b + 256) % 256).toString(16); return h.length < 2 ? '0' + h : h; }).join(''); }
function sha_(s) { return hex_(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, s, Utilities.Charset.UTF_8)); }
function hexDigest_(bytes) { return hex_(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, bytes)); }
