/**
 * 1C Deploy Cabinet — Electron main-процесс.
 * Внутри приложения работает HTTP-сервер (127.0.0.1:8181): тот же API,
 * что был в backend/server.ps1 (decisions.md, D8), + раздача dist/.
 * Диалог выбора пути — нативный Electron (возвращает реальные пути,
 * открывается поверх окон).
 */
const { app, BrowserWindow, dialog, shell, Menu } = require('electron');
const http = require('http');
const net = require('net');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { spawnSync } = require('child_process');
const { spawn } = require('child_process');
const crypto = require('crypto');

const HOST = '127.0.0.1';
const PORT = 8181;
const APP_ORIGIN = `http://${HOST}:${PORT}`;
// Сессионный токен мутаций API (ревью 1.1): генерируется при каждом старте.
// Кастомный заголовок X-Cabinet-Session вынуждает чужую страницу делать
// preflight-запрос, который отклоняется из-за отсутствия CORS-заголовков.
const SESSION_TOKEN = crypto.randomBytes(24).toString('hex');
const DATA_DIR = path.join(process.env.LOCALAPPDATA, '1c-deploy-cabinet');
const SETTINGS_PATH = path.join(DATA_DIR, 'settings.json');
const USERS_PATH = path.join(DATA_DIR, 'users.json');
const REGISTRY_PATH = 'C:\\1C_Bases\\AI\\registry.json';
const DEPLOY_ROOT = 'C:\\1C_Bases\\AI';
const PLATFORM_ROOT = 'C:\\Program Files\\1cv8';
// Каталог установленных шаблонов конфигураций 1С (D13) — дефолт настройки tools.templatesRoot
const DEFAULT_TEMPLATES_ROOT = 'C:\\1C_Bases\\SHABLONI';

const DIST_DIR = app.isPackaged
  ? path.join(process.resourcesPath, 'dist')
  : path.join(__dirname, '..', 'dist');
// Runner развертки (этап 0): в пакете — resources/runner, в dev — runner/ проекта
const RUNNER_SCRIPT = app.isPackaged
  ? path.join(process.resourcesPath, 'runner', 'runner.ps1')
  : path.join(__dirname, '..', 'runner', 'runner.ps1');
// Иконка окна/панели задач (в собранном приложении лежит в resources/dist)
const ICON_PATH = app.isPackaged
  ? path.join(process.resourcesPath, 'dist', 'icon.png')
  : path.join(__dirname, '..', 'dist', 'icon.png');

let mainWindow = null;
// true, пока в окне открыт внешний сайт (например, Глаша)
let externalMode = false;

// ---------- лог main-процесса в файл (ревью 4.4) ----------
// console.* не виден в собранном exe — дублируем в кольцевой лог
// %LOCALAPPDATA%\1c-deploy-cabinet\logs\main.log (ротация на 1 МБ).
const LOG_DIR = path.join(DATA_DIR, 'logs');
const LOG_FILE = path.join(LOG_DIR, 'main.log');
const LOG_MAX_BYTES = 1024 * 1024;

function appendMainLog(level, args) {
  const line = `[${new Date().toISOString()}] [${level}] ${args.map((a) => {
    if (typeof a === 'string') return a;
    try { return JSON.stringify(a); } catch { return String(a); }
  }).join(' ')}\r\n`;
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > LOG_MAX_BYTES) {
      const prev = `${LOG_FILE}.1`;
      try { fs.unlinkSync(prev); } catch { /* не критично */ }
      fs.renameSync(LOG_FILE, prev);
    }
    fs.appendFileSync(LOG_FILE, line, 'utf8');
  } catch { /* лог не критичен */ }
}

const origConsoleLog = console.log.bind(console);
const origConsoleError = console.error.bind(console);
console.log = (...args) => { origConsoleLog(...args); appendMainLog('info', args); };
console.error = (...args) => { origConsoleError(...args); appendMainLog('error', args); };
// Ревью 2.3 (дополнение): непойманное исключение в main — как минимум в лог
process.on('uncaughtException', (err) => {
  appendMainLog('fatal', [err.stack ?? err.message]);
});

// ---------- утилиты ----------

// BOM (например, после сохранения registry.json в Блокноте) ломал JSON.parse —
// «пропали все проекты» (ревью 2.2). Отрезаем BOM перед парсингом.
function stripBom(text) {
  return typeof text === 'string' && text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text;
}

async function readJson(file) {
  try {
    return JSON.parse(stripBom(await fsp.readFile(file, 'utf8')));
  } catch {
    return null;
  }
}

// Атомарная запись (ревью 2.1): temp-файл → rename — обрыв записи не оставит
// битый JSON. rename поверх существующего на Windows может дать EPERM
// (антивирус/локер) — несколько ретраев.
async function renameWithRetry(tmp, file) {
  for (let attempt = 0; ; attempt++) {
    try {
      await fsp.rename(tmp, file);
      return;
    } catch (err) {
      if (attempt >= 5) {
        try { await fsp.unlink(tmp); } catch { /* не критично */ }
        throw err;
      }
      await new Promise((r) => setTimeout(r, 50 * (attempt + 1)));
    }
  }
}

async function writeJson(file, obj) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  await fsp.writeFile(tmp, JSON.stringify(obj, null, 2), 'utf8');
  await renameWithRetry(tmp, file);
}

// Последовательная очередь мутаций JSON (ревью 2.1): Node однопоточный,
// сериализуем read-modify-write на каждый файл — конкурентные вызовы
// (правка из UI + запись реестра процессом runner) не теряют правки.
const jsonQueues = new Map();

function enqueueJson(file, op) {
  const prev = jsonQueues.get(file) ?? Promise.resolve();
  const next = prev.then(op, op); // ошибка предыдущей операции не блокирует следующую
  jsonQueues.set(file, next.catch(() => {}));
  return next;
}

// Read-modify-write под очередью. mutator получает текущий объект (или fallback,
// если файл отсутствует/бит) и возвращает новый; возвращенный null = нет записи.
async function updateJson(file, fallback, mutator) {
  return enqueueJson(file, async () => {
    const current = (await readJson(file)) ?? fallback;
    const updated = mutator(current);
    if (updated !== null) await writeJson(file, updated);
    return updated;
  });
}

function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

// ---------- защита локального API (CSRF / DNS-rebinding, ревью 1.1) ----------

// Разрешенный Origin: наш, localhost-вариант или запрос без Origin
// (curl/runner/адресная строка). Чужой сайт присылает свой Origin — отказ.
function originAllowed(req) {
  const origin = req.headers.origin;
  if (origin === undefined || origin === '') return true;
  if (origin === 'null') return false;
  const allowed = [APP_ORIGIN, `http://localhost:${PORT}`];
  // Дев-режим: страница vite (5173) ходит через прокси на этот сервер
  if (!app.isPackaged) allowed.push('http://localhost:5173', 'http://127.0.0.1:5173');
  return allowed.includes(String(origin));
}

// Host должен быть нашим — защита от DNS-rebinding (внешний домен,
// перепривязанный на 127.0.0.1, придет с чужим Host).
function hostAllowed(req) {
  const host = String(req.headers.host ?? '').toLowerCase();
  return host === `${HOST}:${PORT}` || host === `localhost:${PORT}`;
}

// Настройки: структурная валидация (ревью 1.6) — settings.json не должен
// портиться произвольным мусором через API.
function isSafeText(v, maxLen, allowQuotes) {
  if (typeof v !== 'string' || v.length > maxLen) return false;
  if (/[\x00-\x1f\x7f]/.test(v)) return false;
  if (!allowQuotes && /["`]/.test(v)) return false;
  return true;
}

function sanitizeSettings(body) {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
  const out = { version: 1 };
  if (body.tools !== undefined) {
    if (typeof body.tools !== 'object' || body.tools === null || Array.isArray(body.tools)) return null;
    const tools = {};
    for (const [id, entry] of Object.entries(body.tools)) {
      if (typeof id !== 'string' || id.length > 100 || typeof entry !== 'object' || entry === null) return null;
      if (entry.path !== undefined) {
        if (!isSafeText(entry.path, 1000, false)) return null;
        tools[id] = { path: entry.path };
      }
    }
    out.tools = tools;
  }
  if (body.ibPresets !== undefined) {
    if (!Array.isArray(body.ibPresets) || body.ibPresets.length > 50) return null;
    const presets = [];
    for (const item of body.ibPresets) {
      if (typeof item !== 'object' || item === null) return null;
      if (!isSafeText(item.user ?? '', 200, true)) return null;
      if (!isSafeText(item.password ?? '', 200, true)) return null;
      if (!isSafeText(item.note ?? '', 200, true)) return null;
      presets.push({ user: item.user ?? '', password: item.password ?? '', note: item.note ?? '' });
    }
    out.ibPresets = presets;
  }
  return out;
}

function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve) => {
    let data = '';
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      resolve(v);
    };
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > limit) {
        // Ревью 2.8: ограничение размера тела — локальный DoS памяти исключен
        finish(null);
        req.destroy();
      }
    });
    req.on('end', () => {
      try { finish(data ? JSON.parse(data) : null); } catch { finish(null); }
    });
    req.on('error', () => finish(null));
    req.on('aborted', () => finish(null));
  });
}

// ---------- обнаружение ПО ----------

function platformDirs() {
  if (!fs.existsSync(PLATFORM_ROOT)) return [];
  return fs.readdirSync(PLATFORM_ROOT, { withFileTypes: true })
    .filter((d) => d.isDirectory() && fs.existsSync(path.join(PLATFORM_ROOT, d.name, 'bin', '1cv8.exe')))
    .map((d) => ({ name: d.name, ver: d.name.split('.').map((n) => parseInt(n, 10) || 0) }))
    .sort((a, b) => {
      for (let i = 0; i < 4; i++) {
        const ai = a.ver[i] || 0;
        const bi = b.ver[i] || 0;
        if (ai !== bi) return bi - ai;
      }
      return 0;
    })
    .map((d) => d.name);
}

function scanBsl(root, depth = 0, out = []) {
  if (depth > 2 || !fs.existsSync(root)) return out;
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const full = path.join(root, e.name);
    if (e.isDirectory()) scanBsl(full, depth + 1, out);
    else if (/\.exe$/i.test(e.name) && /bsl/i.test(e.name)) out.push(full);
  }
  return out;
}

function findTool(id) {
  const localAppData = process.env.LOCALAPPDATA || '';
  const progFiles = process.env.ProgramFiles || 'C:\\Program Files';
  const candidates = [];
  switch (id) {
    case 'projectsRoot':
      candidates.push('C:\\1C_Bases\\AI\\projects');
      break;
    case 'templateDir':
      candidates.push('C:\\1C_Bases\\AI\\1c-deploy_new\\template');
      break;
    case 'templatesRoot':
      candidates.push(DEFAULT_TEMPLATES_ROOT);
      break;
    case 'vscode':
      candidates.push(path.join(localAppData, 'Programs', 'Microsoft VS Code', 'Code.exe'));
      break;
    case 'git': {
      const w = spawnSync('where', ['git.exe'], { encoding: 'utf8' });
      if (w.status === 0) candidates.push(...w.stdout.split(/\r?\n/).filter(Boolean));
      candidates.push(path.join(progFiles, 'Git', 'bin', 'git.exe'));
      break;
    }
    case 'platform1c': {
      const dirs = platformDirs();
      if (dirs.length > 0) candidates.push(path.join(PLATFORM_ROOT, dirs[0], 'bin', '1cv8.exe'));
      break;
    }
    case 'ibcmd': {
      const dirs = platformDirs();
      if (dirs.length > 0) candidates.push(path.join(PLATFORM_ROOT, dirs[0], 'bin', 'ibcmd.exe'));
      break;
    }
    case 'apache':
      candidates.push('C:\\1C_Bases\\AI\\tools\\apache_portable\\Apache24\\bin\\httpd.exe');
      break;
    case 'java': {
      const w = spawnSync('where', ['java.exe'], { encoding: 'utf8' });
      if (w.status === 0) candidates.push(...w.stdout.split(/\r?\n/).filter(Boolean));
      if (process.env.JAVA_HOME) candidates.push(path.join(process.env.JAVA_HOME, 'bin', 'java.exe'));
      break;
    }
    case 'bslAnalyzer':
      candidates.push(...scanBsl(path.join(localAppData, 'Programs')));
      break;
    default:
      break;
  }
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return { found: true, path: p };
  }
  return { found: false, path: '' };
}

// ---------- встроенный браузер внешних сайтов (Глаша) ----------

function injectBackButton() {
  const js = [
    '(function () {',
    "  if (document.getElementById('cabinet-back-btn')) return;",
    "  var b = document.createElement('button');",
    "  b.id = 'cabinet-back-btn';",
    "  b.textContent = '\\u2190 Вернуться в личный кабинет';",
    "  b.style.cssText = 'position:fixed;top:14px;left:14px;z-index:2147483647;padding:10px 18px;background:#4f8cff;color:#fff;border:none;border-radius:8px;font:600 14px Segoe UI,Arial,sans-serif;cursor:pointer;box-shadow:0 4px 14px rgba(0,0,0,.35)';",
    `  b.onclick = function () { location.href = '${APP_ORIGIN}/#/desktop'; };`,
    "  document.body.appendChild(b);",
    '})();',
  ].join('\n');
  mainWindow.webContents.executeJavaScript(js).catch(() => {});
}

// ---------- API-обработчики ----------

async function handleSettingsGet(res) {
  const s = await readJson(SETTINGS_PATH);
  send(res, 200, s ?? { version: 1, tools: {} });
}

async function handleSettingsPut(req, res) {
  const body = await readBody(req);
  if (!body) {
    send(res, 400, { error: 'Ожидался JSON' });
    return;
  }
  const clean = sanitizeSettings(body);
  if (!clean) {
    send(res, 400, { error: 'Некорректный формат настроек (проверьте tools и ibPresets)' });
    return;
  }
  // Слияние с текущими настройками: страница настроек шлет только пути
  // инструментов, прочие ключи (например ibPresets) не должны теряться.
  const current = (await readJson(SETTINGS_PATH)) ?? {};
  const merged = { ...current, ...clean, version: 1 };
  if (clean.tools) merged.tools = { ...(current.tools ?? {}), ...clean.tools };
  await writeJson(SETTINGS_PATH, merged);
  send(res, 200, { ok: true });
}

async function handleToolsCheck(req, res) {
  const body = await readBody(req);
  const p = String(body?.path ?? '');
  if (!p.trim()) {
    send(res, 200, { exists: false });
    return;
  }
  const kind = String(body?.kind ?? 'file') === 'dir' ? 'directory' : 'file';
  let exists = false;
  try {
    const st = fs.statSync(p);
    exists = kind === 'directory' ? st.isDirectory() : st.isFile();
  } catch {
    exists = false;
  }
  send(res, 200, { exists });
}

// Ревью 4.2: проверка занятости порта публикации заранее — в мастере,
// а не падением шага 09 через полчаса
async function handlePortCheck(req, res) {
  const body = await readBody(req);
  const portRaw = String(body?.port ?? '').trim();
  const port = /^\d+$/.test(portRaw) ? Number(portRaw) : NaN;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    send(res, 400, { error: 'Некорректный порт (ожидалось число 1–65535)' });
    return;
  }
  send(res, 200, { port, busy: await probeTcpPort(port, 800) });
}

async function handleToolsDetect(req, res) {
  const body = await readBody(req);
  send(res, 200, findTool(String(body?.id ?? '')));
}

async function handleToolsBrowse(req, res) {
  const body = await readBody(req);
  const kind = String(body?.kind ?? 'file');
  const filter = String(body?.filter ?? '');
  const defaultPath = String(body?.defaultPath ?? '');
  let properties = ['openFile'];
  let filters = [{ name: 'Все файлы', extensions: ['*'] }];
  if (kind === 'dir') {
    properties = ['openDirectory', 'createDirectory'];
  } else if (filter === 'dt') {
    filters = [
      { name: 'Файлы выгрузки 1С (.dt)', extensions: ['dt'] },
      { name: 'Все файлы', extensions: ['*'] },
    ];
  } else if (filter === 'zip') {
    filters = [
      { name: 'Архивы ZIP', extensions: ['zip'] },
      { name: 'Все файлы', extensions: ['*'] },
    ];
  } else if (filter === 'exe') {
    filters = [
      { name: 'Исполняемые файлы', extensions: ['exe'] },
      { name: 'Все файлы', extensions: ['*'] },
    ];
  }
  const title = kind === 'dir' ? 'Выберите папку' : filter === 'dt' ? 'Выберите файл выгрузки (.dt)' : filter === 'zip' ? 'Выберите архив шаблона (.zip)' : 'Укажите путь';
  const options = { title, properties, filters };
  // Диалог открывается в каталоге текущего значения поля (если путь существует)
  if (defaultPath && fs.existsSync(defaultPath)) options.defaultPath = defaultPath;
  const result = await dialog.showOpenDialog(mainWindow, options);
  if (mainWindow) mainWindow.focus();
  if (!result.canceled && result.filePaths.length > 0) {
    send(res, 200, { found: true, path: result.filePaths[0] });
  } else {
    send(res, 200, { found: false, path: '' });
  }
}

async function handlePlatforms(res) {
  const platforms = platformDirs().map((name) => ({
    version: name,
    binPath: path.join(PLATFORM_ROOT, name, 'bin', '1cv8.exe'),
    ibcmdPath: path.join(PLATFORM_ROOT, name, 'bin', 'ibcmd.exe'),
  }));
  send(res, 200, { platforms });
}

async function handleUsers(req, res, query) {
  const users = await readJson(USERS_PATH).then((u) => (Array.isArray(u) ? u : []));
  const prefix = String(query.get('prefix') ?? '').trim().toLowerCase();
  const filtered = prefix
    ? users.filter((u) => typeof u.name === 'string' && u.name.toLowerCase().includes(prefix))
    : users;
  send(res, 200, { users: filtered });
}

async function handleLogin(req, res) {
  const body = await readBody(req);
  // Ревью 3.2: ограничение длины — длинное имя ломало верстку чипа пользователя
  const name = String(body?.name ?? '').trim().slice(0, 100);
  if (!name) {
    send(res, 400, { error: 'Не указано имя пользователя' });
    return;
  }
  const users = await readJson(USERS_PATH).then((u) => (Array.isArray(u) ? u : []));
  const now = new Date().toISOString();
  const existing = users.find((u) => typeof u.name === 'string' && u.name.toLowerCase() === name.toLowerCase());
  let isNew = true;
  if (existing) {
    isNew = false;
    existing.lastLoginAt = now;
  } else {
    users.push({ name, createdAt: now, lastLoginAt: now });
  }
  await writeJson(USERS_PATH, users);
  send(res, 200, { isNew });
}

// ---------- блокировка параллельных деплоев (ревью 2.7) ----------
// deploy.lock в runs\: два параллельных прогона патчили бы один httpd.conf,
// реестр и работали с одной ИБ. Живость определяется по PID процесса runner:
// мертвый процесс = lock автоматически протух; страховка — возраст 4 часа.
function deployLockPath() {
  return path.join(DEPLOY_ROOT, 'runs', 'deploy.lock');
}

// Ревью 2.17: хвостовой backslash ломал кавычинг аргументов ("C:\base\" —
// \ экранирует кавычку). Нормализуем пути манифеста (корень диска не трогаем).
function normalizeWinPath(p) {
  const s = String(p ?? '').trim();
  if (s.length > 3 && /[\\/]+$/.test(s)) return s.replace(/[\\/]+$/, '');
  return s;
}

function activeDeployLock() {
  try {
    const info = JSON.parse(stripBom(fs.readFileSync(deployLockPath(), 'utf8')));
    const pid = Number(info.pid);
    const ageMin = (Date.now() - new Date(info.startedAt ?? 0).getTime()) / 60000;
    let alive = false;
    if (Number.isInteger(pid) && pid > 0) {
      try { process.kill(pid, 0); alive = true; } catch (e) { alive = e.code === 'EPERM'; }
    }
    if (alive && ageMin >= 0 && ageMin < 240) {
      return { runId: String(info.runId ?? ''), pid, startedAt: String(info.startedAt ?? '') };
    }
  } catch { /* нет/битый lock — деплои свободны */ }
  return null;
}

function writeDeployLock(runId, pid) {
  try {
    fs.mkdirSync(path.dirname(deployLockPath()), { recursive: true });
    fs.writeFileSync(deployLockPath(), JSON.stringify({ runId, pid, startedAt: new Date().toISOString() }), 'utf8');
  } catch (err) {
    console.error(`[cabinet] не удалось записать deploy.lock: ${err.message}`);
  }
}

async function handleDeploy(req, res) {
  const m = await readBody(req);
  if (!m) {
    send(res, 400, { errors: ['Тело запроса должно быть JSON-манифестом'] });
    return;
  }
  const errors = [];
  const name = String(m.name ?? '').trim();
  const projectDir = normalizeWinPath(m.projectDir);
  const dtPath = normalizeWinPath(m.dtPath);
  const templateCfPath = normalizeWinPath(m.templateCfPath);
  const templateDir = normalizeWinPath(m.templateDir);
  const platform = String(m.platformVersion ?? '').trim();
  const dbUser = String(m.dbUser ?? '');
  const prefix = String(m.prefix ?? '').trim();
  const apacheDir = normalizeWinPath(m.apacheDir);
  const ibSource = String(m.ibSource ?? 'dt');
  const existingIb = ibSource === 'existing';
  const ex = m.existing ?? {};
  const exKind = String(ex.kind ?? 'file') === 'server' ? 'server' : 'file';
  const exPath = normalizeWinPath(ex.path);
  const exSrvr = String(ex.srvr ?? '').trim();
  const exRef = String(ex.ref ?? '').trim();
  const exPublishUrl = String(ex.publishUrl ?? '').trim();
  const exInstallMcp = ex.installMcpExt !== false;

  if (!name.trim()) errors.push('Не указано имя проекта');
  if (!projectDir.trim()) errors.push('Не указана папка проекта');
  if (existingIb) {
    // Существующая ИБ (D12): источник базы не нужен, проверяется дескриптор
    if (exKind === 'server') {
      if (!exSrvr) errors.push('Не указан адрес кластера серверной ИБ (Сервер)');
      if (!exRef) errors.push('Не указано имя серверной ИБ в кластере');
    } else {
      if (!exPath) {
        errors.push('Не указан путь к каталогу существующей файловой ИБ');
      } else if (!fs.existsSync(exPath) || !fs.statSync(exPath).isDirectory()) {
        errors.push(`Каталог файловой ИБ не найден: ${exPath}`);
      } else if (!fs.existsSync(path.join(exPath, '1Cv8.1CD'))) {
        errors.push(`В каталоге ИБ нет файла 1Cv8.1CD — это не похоже на существующую базу: ${exPath}`);
      }
    }
    if (exPublishUrl && !/^https?:\/\//i.test(exPublishUrl)) {
      errors.push('URL публикации должен начинаться с http:// или https://');
    }
  } else {
    // Источник базы: файл выгрузки .dt или 1Cv8.cf шаблона конфигурации (D13)
    if (!dtPath.trim() && !templateCfPath.trim()) errors.push('Не указан источник базы: файл .dt или шаблон конфигурации');
    if (dtPath.trim() && (!fs.existsSync(dtPath) || !fs.statSync(dtPath).isFile())) errors.push(`Файл .dt не найден: ${dtPath}`);
    if (templateCfPath.trim() && (!fs.existsSync(templateCfPath) || !fs.statSync(templateCfPath).isFile())) errors.push(`Файл конфигурации шаблона 1Cv8.cf не найден: ${templateCfPath}`);
    if (dtPath.trim() && templateCfPath.trim()) errors.push('Укажите только один источник базы: .dt или шаблон конфигурации');
  }
  if (!platform.trim()) errors.push('Не выбрана платформа');
  const noUsers = Boolean(m.noUsers);
  if (!noUsers && !dbUser.trim()) errors.push('Не указан пользователь ИБ');
  if (!prefix.trim()) errors.push('Не указан префикс');

  // Решение по непустой папке проекта (2026-11-13): пользователь выбирает
  // в диалоге мастера — перезаписать эталон, пропустить шаг или отменить.
  const allowNonEmpty = m.allowNonEmptyProjectDir === true;
  const skipProjectStep = m.skipProjectStep === true;
  if (!skipProjectStep) {
    let entries = [];
    try {
      entries = fs.existsSync(projectDir)
        ? fs.readdirSync(projectDir).filter((e) => e !== 'fk_deploy_log.bsl')
        : [];
    } catch { /* недоступная папка — понятную ошибку выдаст runner */ }
    if (entries.length > 0 && !allowNonEmpty) {
      send(res, 409, {
        code: 'projectDirNotEmpty',
        projectDir,
        errors: [`Папка проекта НЕ пуста: ${projectDir}. Выберите действие для существующей папки.`],
      });
      return;
    }
  }

  // Публикация: для новой ИБ и существующей файловой — всегда (как при
  // развертке новой базы). Для серверной ИБ публикацию выполняет
  // администратор сервера — Apache не нужен.
  const needApache = existingIb ? exKind === 'file' : true;
  // Ревью 2.10: parseInt('8080abc') = 8080 — мусор проходил валидацию.
  // Строгая проверка: только цифры.
  const portRaw = String(m.publishPort ?? '').trim();
  const port = /^\d+$/.test(portRaw) ? Number(portRaw) : NaN;
  if (needApache) {
    if (!Number.isFinite(port)) errors.push('Порт публикации должен быть числом');
    else if (port <= 1024 || port > 65535) errors.push('Порт публикации должен быть в диапазоне 1025–65535');
    if (!apacheDir.trim()) errors.push('Не указан каталог Apache');
    else if (!fs.existsSync(apacheDir) || !fs.statSync(apacheDir).isDirectory()) errors.push(`Каталог Apache не найден: ${apacheDir}`);
  }

  if (errors.length > 0) {
    send(res, 400, { errors });
    return;
  }

  // Ревью 2.7: защита от параллельных деплоев — два прогона патчили бы один
  // httpd.conf/реестр и работали с одной ИБ (запрещено платформой)
  const active = activeDeployLock();
  if (active) {
    send(res, 409, {
      error: `Уже выполняется развертка (прогон ${active.runId}, PID ${active.pid}, старт ${active.startedAt}). ` +
        `Дождитесь завершения; если процесс завершился аварийно, удалите файл ${path.join(DEPLOY_ROOT, 'runs', 'deploy.lock')}.`,
    });
    return;
  }

  const runId = crypto.randomUUID().replace(/-/g, '');
  const runDir = path.join(DEPLOY_ROOT, 'runs', runId);
  await fsp.mkdir(runDir, { recursive: true });

  // Пароль ИБ в манифест не попадает (D7: секреты в открытом виде не храним, DPAPI — этап 0)
  const manifest = {
    runId,
    runDir,
    name,
    projectDir,
    templateDir,
    ibSource: existingIb ? 'existing' : (templateCfPath ? 'template-cf' : 'dt'),
    dtPath: existingIb ? '' : dtPath,
    templateCfPath: existingIb ? '' : templateCfPath,
    ib: existingIb ? {
      kind: exKind,
      path: exKind === 'file' ? exPath : '',
      srvr: exKind === 'server' ? exSrvr : '',
      ref: exKind === 'server' ? exRef : '',
      publishUrl: exPublishUrl,
      installMcpExt: exInstallMcp,
      publish: exKind === 'file',
    } : undefined,
    platformVersion: platform,
    platformBinPath: String(m.platformBinPath ?? ''),
    platformPath: String(m.platformPath ?? String(m.platformBinPath ?? '').replace(/[\\/]+bin[\\/]+1cv8\.exe$/i, '')),
    ibcmdPath: String(m.ibcmdPath ?? ''),
    dbUser: noUsers ? '' : dbUser,
    dbPassword: String(m.dbPassword ?? ''),
    dbPasswordStored: 'нет — пароль сохраняется отдельно (DPAPI, этап 0)',
    noUsers,
    prefix,
    publishPort: Number.isFinite(port) ? port : 0,
    apacheDir: existingIb && !needApache ? '' : apacheDir,
    allowNonEmptyProjectDir: allowNonEmpty,
    skipProjectStep,
    features: {
      rulesAi: Boolean(m.features?.rulesAi),
      bslAnalyzer: Boolean(m.features?.bslAnalyzer),
      platformContext: Boolean(m.features?.platformContext),
    },
    createdAt: new Date().toISOString(),
  };
  const manifestPath = path.join(runDir, 'manifest.json');
  await fsp.writeFile(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

  const evt = JSON.stringify({ ts: new Date().toISOString(), step: 'prepare', phase: 'manifest-saved', detail: manifestPath });
  await fsp.appendFile(path.join(runDir, 'steps.jsonl'), evt + '\r\n', 'utf8');

  // Запускаем runner.ps1 (этап 0) отдельным скрытым процессом:
  // он исполняет шаги и сам пишет события в steps.jsonl + state.json.
  // Консольный вывод runner — в runDir\runner-console.log (диагностика запуска).
  const psArgs = [
    '-NoProfile',
    '-ExecutionPolicy', 'Bypass',
    '-File', RUNNER_SCRIPT,
    '-Manifest', manifestPath,
  ];
  const runnerConsoleLog = path.join(runDir, 'runner-console.log');
  const consoleFd = fs.openSync(runnerConsoleLog, 'a');
  fs.writeSync(consoleFd, `\r\n=== runner запущен ${new Date().toISOString()} ===\r\n`);
  // NB: detached+windowsHide вместе ломают запуск powershell из Electron
  // (молчаый выход без выполнения скрипта) — используется только windowsHide
  const child = spawn('powershell.exe', psArgs, { stdio: ['ignore', consoleFd, consoleFd], windowsHide: true });
  const pid = child.pid;
  child.unref();
  fs.closeSync(consoleFd);
  writeDeployLock(runId, pid);
  // Ревью 2.3: без обработчика 'error' (EBUSY/EPERM/антивирус) падал весь
  // main-процесс Electron
  child.on('error', (err) => {
    console.error(`[cabinet] не удалось запустить runner: ${err.message}`);
    try {
      const evt = JSON.stringify({ ts: new Date().toISOString(), step: 'prepare', phase: 'error', detail: `runner не запущен: ${err.message}` });
      fs.appendFileSync(path.join(runDir, 'steps.jsonl'), evt + '\r\n', 'utf8');
    } catch { /* log-файл недоступен — не критично */ }
  });
  console.log(`[cabinet] runner запущен: PID ${pid}, прогон ${runId}`);

  send(res, 200, { runId, runDir, manifestPath });
}

// Реестр проектов (D7): registry.json в корне разверток
async function readRegistry() {
  const r = await readJson(REGISTRY_PATH);
  const projects = r?.projects;
  return Array.isArray(projects) ? projects : [];
}

async function handleProjects(res) {
  send(res, 200, { projects: await readRegistry() });
}

async function handleProjectsDelete(req, res) {
  const body = await readBody(req);
  const projectDir = String(body?.projectDir ?? '').trim();
  const deleteFiles = Boolean(body?.deleteFiles);
  if (!projectDir) {
    send(res, 400, { error: 'Не указан projectDir' });
    return;
  }
  // Защита от удаления критичных каталогов
  const normalized = path.resolve(projectDir).toLowerCase();
  const forbidden = [
    path.parse(normalized).root,
    'c:\\1c_bases\\ai',
    DATA_DIR.toLowerCase(),
    path.resolve('C:\\1C_Bases\\AI\\runs').toLowerCase(),
  ];
  if (forbidden.includes(normalized.replace(/\\+$/, ''))) {
    send(res, 400, { error: 'Удаление этого каталога запрещено' });
    return;
  }

  // Ревью 1.2: удалять можно ТОЛЬКО проект, зарегистрированный в реестре —
  // API не должно быть способом удалить произвольный каталог диска.
  const registry = await readJson(REGISTRY_PATH);
  const projects = Array.isArray(registry?.projects) ? registry.projects : [];
  const entry = projects.find((p) => path.resolve(String(p.projectDir ?? '')).toLowerCase() === normalized);
  if (!entry) {
    send(res, 404, { error: 'Проект не найден в реестре — удаление каталога запрещено' });
    return;
  }

  // Ревью 2.5: сначала файлы, потом реестр — если удаление файлов не удалось,
  // запись остается и пользователь может повторить только удаление файлов.
  let filesDeleted = false;
  if (deleteFiles && fs.existsSync(normalized)) {
    try {
      await fsp.rm(normalized, { recursive: true, force: true });
      filesDeleted = true;
    } catch (err) {
      send(res, 500, { error: `Не удалось удалить папку проекта (запись в реестре сохранена): ${err.message}` });
      return;
    }
  }

  // Ревью 3.1: мутируем весь объект реестра (неизвестные корневые поля
  // сохраняются), под очередью мутаций — гонок с runner не будет.
  let registryError = '';
  try {
    await updateJson(REGISTRY_PATH, { version: 1, projects: [] }, (reg) => {
      const arr = Array.isArray(reg.projects) ? reg.projects : [];
      return { ...reg, version: reg.version ?? 1, projects: arr.filter((p) => path.resolve(String(p.projectDir ?? '')).toLowerCase() !== normalized) };
    });
  } catch (err) {
    registryError = err.message;
  }
  send(res, 200, registryError ? { ok: true, filesDeleted, registryError } : { ok: true, filesDeleted });
}

// Переименование проекта: меняется только наименование в реестре (каталог на
// диске не трогаем — на него завязаны конфиги, публикации и реестр).
async function handleProjectsRename(req, res) {
  const body = await readBody(req);
  const projectDir = String(body?.projectDir ?? '').trim();
  const name = String(body?.name ?? '').trim();
  if (!projectDir) {
    send(res, 400, { error: 'Не указан projectDir' });
    return;
  }
  if (!name) {
    send(res, 400, { error: 'Не указано новое наименование' });
    return;
  }
  if (name.length > 200) {
    send(res, 400, { error: 'Наименование слишком длинное (максимум 200 символов)' });
    return;
  }
  const registry = await readJson(REGISTRY_PATH);
  const projects = Array.isArray(registry?.projects) ? registry.projects : [];
  const normalized = path.resolve(projectDir).toLowerCase();
  const exists = projects.some((p) => path.resolve(String(p.projectDir ?? '')).toLowerCase() === normalized);
  if (!exists) {
    send(res, 404, { error: 'Проект не найден в реестре' });
    return;
  }
  // Ревью 3.1: мутируем весь объект реестра — неизвестные корневые поля
  // (настройки реестра, locks из D7) не стираются.
  await updateJson(REGISTRY_PATH, { version: 1, projects: [] }, (reg) => {
    const arr = Array.isArray(reg.projects) ? reg.projects : [];
    const next = arr.map((p) => (path.resolve(String(p.projectDir ?? '')).toLowerCase() === normalized ? { ...p, name } : p));
    return { ...reg, version: reg.version ?? 1, projects: next };
  });
  send(res, 200, { ok: true, name });
}

// ---------- шаблоны конфигураций 1С (D13) ----------

// Разбор 1cv8.mft шаблона: Vendor/Name/Version/AppVersion + секции [ConfigN]
// (Catalog/Destination/Source). Секция с «демонстраци*» в Catalog — демо-выгрузка.
function parseMft(text) {
  const out = { vendor: '', name: '', version: '', appVersion: '', configs: [] };
  let current = null;
  for (const line of String(text ?? '').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const t = line.trim();
    if (/^\[Config\d+\]$/i.test(t)) {
      current = { catalog: '', destination: '', source: '', demo: false };
      out.configs.push(current);
      continue;
    }
    const kv = /^([^=]+)=(.*)$/.exec(t);
    if (!kv) continue;
    const key = kv[1].trim();
    const val = kv[2].trim();
    if (current) {
      if (key === 'Catalog') { current.catalog = val; current.demo = /демо/i.test(val); }
      else if (key === 'Source') current.source = val;
      else if (key === 'Destination') current.destination = val;
    } else {
      if (key === 'Vendor') out.vendor = val;
      else if (key === 'Name') out.name = val;
      else if (key === 'Version') out.version = val;
      else if (key === 'AppVersion') out.appVersion = val;
    }
  }
  return out;
}

// Описание шаблона в каталоге версии: 1Cv8.cf и/или *.dt; источники — секции
// 1cv8.mft (новая база / демо) либо все *.dt без mft.
function templateFromDir(dir, vendor, name, version) {
  const cfPath = path.join(dir, '1Cv8.cf');
  const mftPath = path.join(dir, '1cv8.mft');
  let files;
  try { files = fs.readdirSync(dir); } catch { return null; }
  const hasCf = files.some((f) => f.toLowerCase() === '1cv8.cf');
  const dts = files.filter((f) => /\.dt$/i.test(f));
  if (!hasCf && dts.length === 0) return null;
  const mft = files.some((f) => f.toLowerCase() === '1cv8.mft')
    ? parseMft(fs.readFileSync(mftPath, 'utf8'))
    : null;
  let sources = mft && mft.configs.length > 0
    ? mft.configs.filter((c) => c.source).map((c) => ({
        file: c.source,
        demo: c.demo,
        label: c.catalog || c.source,
      }))
    : dts.map((f) => ({ file: f, demo: true, label: f }));
  sources = sources.filter((s) => fs.existsSync(path.join(dir, s.file)));
  if (sources.length === 0 && !hasCf) return null;
  return {
    vendor,
    name,
    version,
    dir,
    cfPath: hasCf ? cfPath : '',
    mft: mft ? { vendor: mft.vendor, name: mft.name, version: mft.version, appVersion: mft.appVersion } : null,
    sources,
  };
}

// Реестр установленных шаблонов: сканирование <root>\<разработчик>\<имя>\<версия>.
function scanTemplates(root) {
  const out = [];
  let vendors;
  try { vendors = fs.readdirSync(root, { withFileTypes: true }); } catch { return out; }
  for (const vendor of vendors) {
    if (!vendor.isDirectory()) continue;
    let names;
    try { names = fs.readdirSync(path.join(root, vendor.name), { withFileTypes: true }); } catch { continue; }
    for (const name of names) {
      if (!name.isDirectory()) continue;
      let versions;
      try { versions = fs.readdirSync(path.join(root, vendor.name, name.name), { withFileTypes: true }); } catch { continue; }
      for (const ver of versions) {
        if (!ver.isDirectory()) continue;
        const dir = path.join(root, vendor.name, name.name, ver.name);
        const entry = templateFromDir(dir, vendor.name, name.name, ver.name);
        if (entry) out.push(entry);
      }
    }
  }
  out.sort((a, b) => (a.vendor + '\\' + a.name + '\\' + a.version).localeCompare(b.vendor + '\\' + b.name + '\\' + b.version, 'ru'));
  return out;
}

// Скан произвольного каталога (пользователь указал папку с шаблоном вручную):
// штатное дерево <разработчик>\<имя>\<версия> либо шаблон(ы), лежащие глубже
// или в самом каталоге.
function scanTemplatesAny(root) {
  const out = scanTemplates(root);
  if (out.length > 0) return out;
  for (const t of findTemplateRoots(root)) {
    const entry = templateFromDir(t.dir, t.vendor, t.name, t.version);
    if (entry) out.push(entry);
  }
  out.sort((a, b) => (a.vendor + '\\' + a.name + '\\' + a.version).localeCompare(b.vendor + '\\' + b.name + '\\' + b.version, 'ru'));
  return out;
}

async function handleTemplates(res, query) {
  // ?dir=<каталог> — показать шаблоны из указанной пользователем папки
  // (вне каталога шаблонов из настроек), например после ручной установки.
  const custom = String(query?.get('dir') ?? '').trim();
  if (custom) {
    if (!fs.existsSync(custom) || !fs.statSync(custom).isDirectory()) {
      send(res, 400, { error: `Каталог не найден: ${custom}` });
      return;
    }
    send(res, 200, { root: custom, templates: scanTemplatesAny(custom) });
    return;
  }
  const root = (await resolveToolPath('templatesRoot')) || DEFAULT_TEMPLATES_ROOT;
  send(res, 200, { root, templates: scanTemplates(root) });
}

// Установка шаблона из скачанного zip (D13): распаковка во временную папку
// (Expand-Archive — в Node нет встроенного zip), поиск файлов шаблона
// (1cv8.mft / 1Cv8.cf) в корне архива или на 2 уровнях ниже, копирование в
// дерево каталога шаблонов. Если в архиве только setup.exe — попытка тихой
// установки в каталог шаблонов (ключи /quiet /InstallPath=), при неудаче —
// установщик открывается в обычном режиме: пользователь укажет путь сам.
function sanitizeName(s) {
  return String(s ?? '').replace(/[\\/:*?"<>|]/g, '_').trim() || 'Без имени';
}

function findTemplateRoots(base) {
  const found = [];
  const walk = (dir, depth) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    const hasMft = entries.some((e) => e.isFile() && /^1cv8\.mft$/i.test(e.name));
    const hasCf = entries.some((e) => e.isFile() && /^1cv8\.cf$/i.test(e.name));
    if (hasMft || hasCf) {
      const mft = hasMft ? parseMft(fs.readFileSync(path.join(dir, '1cv8.mft'), 'utf8')) : null;
      const rel = path.relative(base, dir).split(/[\\/]/).filter(Boolean);
      found.push({
        dir,
        vendor: sanitizeName(mft?.vendor || rel[rel.length - 3] || 'Импорт'),
        name: sanitizeName(mft?.name || rel[rel.length - 2] || rel[rel.length - 1] || 'Шаблон'),
        version: sanitizeName(mft?.version || rel[rel.length - 1] || '1.0'),
      });
      return;
    }
    if (depth >= 3) return;
    for (const e of entries) {
      if (e.isDirectory()) walk(path.join(dir, e.name), depth + 1);
    }
  };
  walk(base, 0);
  return found;
}

async function copyDirContents(src, dst) {
  await fsp.mkdir(dst, { recursive: true });
  for (const e of await fsp.readdir(src, { withFileTypes: true })) {
    const s = path.join(src, e.name);
    const d = path.join(dst, e.name);
    if (e.isDirectory()) await copyDirContents(s, d);
    else await fsp.copyFile(s, d);
  }
}

// Поиск setup.exe в распакованном архиве (до 3 уровней вложенности).
function findSetupExe(base) {
  const walk = (dir, depth) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return ''; }
    const exe = entries.find((e) => e.isFile() && /^setup\.exe$/i.test(e.name));
    if (exe) return path.join(dir, exe.name);
    if (depth >= 3) return '';
    for (const e of entries) {
      if (e.isDirectory()) {
        const p = walk(path.join(dir, e.name), depth + 1);
        if (p) return p;
      }
    }
    return '';
  };
  return walk(base, 0);
}

// Тихая установка дистрибутива шаблона: setup.exe /quiet /InstallPath=<каталог>
// (ключи установщиков 1С; работают не для всех дистрибутивов). Ждем завершения
// до timeoutMs; таймаут обычно значит, что вместо тихого режима открылось окно.
function runSetupQuiet(setupPath, installDir, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const child = spawn(setupPath, ['/quiet', `/InstallPath=${installDir}`], {
      windowsHide: true,
      stdio: 'ignore',
    });
    const timer = setTimeout(() => {
      child.kill();
      finish({ timedOut: true, code: null });
    }, timeoutMs);
    child.on('close', (code) => finish({ timedOut: false, code }));
    child.on('error', () => finish({ timedOut: false, code: -1 }));
  });
}

// Установщик в обычном режиме: видимое окно, пользователь указывает путь.
// Процесс независимый (окно живет и после ответа API); временную папку с
// распакованным дистрибутивом не удаляем — установщик читает файлы оттуда.
function launchSetupInteractive(setupPath) {
  const child = spawn(setupPath, [], { detached: true, windowsHide: false, stdio: 'ignore' });
  child.unref();
  // Ревью 2.3: ошибка запуска (EBUSY/EPERM) не должна валить main-процесс
  child.on('error', (err) => {
    console.error(`[cabinet] не удалось запустить установщик: ${err.message}`);
  });
}

async function handleTemplatesInstall(req, res) {
  const body = await readBody(req);
  const zipPath = String(body?.zipPath ?? '').trim();
  if (!zipPath) {
    send(res, 400, { error: 'Не указан zipPath архива шаблона' });
    return;
  }
  if (!fs.existsSync(zipPath) || !fs.statSync(zipPath).isFile() || !/\.zip$/i.test(zipPath)) {
    send(res, 400, { error: `Файл .zip не найден: ${zipPath}` });
    return;
  }
  const root = (await resolveToolPath('templatesRoot')) || DEFAULT_TEMPLATES_ROOT;
  const tmp = path.join(process.env.TEMP || path.join(process.env.LOCALAPPDATA, 'Temp'), `cabinet-template-${Date.now()}`);
  // true — во временной папке остался работающий установщик, не удалять
  let keepTmp = false;
  try {
    await fsp.mkdir(tmp, { recursive: true });
    // Распаковка через одноразовый .ps1 с параметрами: путь не вклеивается в
    // текст команды, инъекция через zipPath невозможна (spawn с массивом
    // аргументов экранирует значения сам). Ревью 1.3.
    const unpackScript = path.join(tmp, 'cabinet-unpack.ps1');
    await fsp.writeFile(
      unpackScript,
      ['param([string]$Zip, [string]$Dest)',
       'Expand-Archive -LiteralPath $Zip -DestinationPath $Dest -Force',
      ].join('\r\n'),
      'utf8',
    );
    const r = spawnSync('powershell.exe', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', unpackScript,
      '-Zip', zipPath, '-Dest', tmp,
    ], { encoding: 'utf8', timeout: 180000, windowsHide: true });
    if (r.error) throw r.error;
    if (r.status !== 0) {
      throw new Error('не удалось распаковать архив: ' + ((r.stderr || r.stdout || '').trim() || 'код ' + r.status));
    }
    const found = findTemplateRoots(tmp);
    if (found.length === 0) {
      const setupExe = findSetupExe(tmp);
      if (!setupExe) {
        send(res, 400, { error: 'В архиве не найдены файлы шаблона (1cv8.mft или 1Cv8.cf)' });
        return;
      }
      // Шаблон(ы) в каталоге до и после тихой установки — так видим, что она сработала
      const before = new Set(scanTemplates(root).map((t) => t.dir));
      const quiet = await runSetupQuiet(setupExe, root, 150000);
      const installed = scanTemplates(root).map((t) => t.dir).filter((d) => !before.has(d));
      if (!quiet.timedOut && quiet.code === 0 && installed.length > 0) {
        console.log(`[cabinet] шаблон установлен из setup.exe (тихо): ${installed.join(', ')}`);
        send(res, 200, { ok: true, installed });
        return;
      }
      // Тихий режим не сработал (нет ключа/шаблон не появился) — обычное окно
      launchSetupInteractive(setupExe);
      keepTmp = true;
      console.log(`[cabinet] setup.exe открыт в обычном режиме: ${setupExe} (tmp: ${tmp})`);
      send(res, 200, {
        ok: true,
        installed: [],
        installer: true,
        extractedDir: tmp,
        message: `Тихая установка не сработала — открыт установщик в обычном режиме. Укажите в нем путь установки: ${root}. После установки нажмите «Обновить список». Временная папка с дистрибутивом (удалите после установки): ${tmp}`,
      });
      return;
    }
    const installed = [];
    const overwritten = [];
    for (const t of found) {
      const target = path.join(root, t.vendor, t.name, t.version);
      // Ревью 3.6: перезапись существующей версии фиксируем — старые лишние
      // файлы могут остаться вперемешку с новыми
      if (fs.existsSync(target)) overwritten.push(target);
      await copyDirContents(t.dir, target);
      installed.push(target);
    }
    console.log(`[cabinet] шаблон установлен: ${installed.join(', ')}${overwritten.length > 0 ? ` (перезаписаны: ${overwritten.join(', ')})` : ''}`);
    send(res, 200, {
      ok: true,
      installed,
      ...(overwritten.length > 0 ? {
        overwritten,
        message: `Версия шаблона уже существовала и была перезаписана (лишние старые файлы могли остаться): ${overwritten.join(', ')}`,
      } : {}),
    });
  } catch (err) {
    send(res, 500, { error: `Не удалось установить шаблон: ${err.message}` });
  } finally {
    if (!keepTmp) await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

// ---------- Apache portable: проверка и автозапуск при старте кабинета ----------

const DEFAULT_APACHE_HTTPD = 'C:\\1C_Bases\\AI\\tools\\apache_portable\\Apache24\\bin\\httpd.exe';

function probeTcpPort(port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    const done = (ok) => { sock.destroy(); resolve(ok); };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
  });
}

// Порт Listen из conf\httpd.conf (первая незакомментированная директива;
// поддерживаются формы "Listen 8080" и "Listen 127.0.0.1:8080")
async function apacheListenPort(httpdPath) {
  const conf = path.join(path.dirname(path.dirname(httpdPath)), 'conf', 'httpd.conf');
  try {
    const text = await fsp.readFile(conf, 'utf8');
    for (const line of text.split(/\r?\n/)) {
      const m = /^\s*Listen\s+[A-Za-z0-9.\[\]:]*?(\d+)\s*$/.exec(line);
      if (m) return parseInt(m[1], 10);
    }
  } catch {
    // нет конфига — порт неизвестен
  }
  return 0;
}

// Если Apache portable еще не работает — запустить httpd.exe скрыто
async function ensureApacheRunning() {
  const settings = await readJson(SETTINGS_PATH);
  // Ревью 4.3: автозапуск отключаем флагом autoStartApache=false в настройках
  if (settings?.autoStartApache === false) {
    console.log('[cabinet] Автозапуск Apache отключен в настройках');
    return;
  }
  const fromSettings = settings?.tools?.apache?.path;
  const httpdPath = fromSettings && fs.existsSync(fromSettings) ? fromSettings : DEFAULT_APACHE_HTTPD;
  if (!fs.existsSync(httpdPath)) {
    console.log('[cabinet] Apache portable не найден — автозапуск пропущен');
    return;
  }
  const port = await apacheListenPort(httpdPath);
  if (port > 0 && await probeTcpPort(port)) {
    console.log(`[cabinet] Apache portable уже работает на порту ${port}`);
    return;
  }
  const httpd = spawn(httpdPath, [], { cwd: path.dirname(httpdPath), detached: true, stdio: 'ignore', windowsHide: true });
  httpd.unref();
  // Ревью 2.3: ошибка запуска не должна валить main-процесс
  httpd.on('error', (err) => {
    console.error(`[cabinet] не удалось запустить Apache portable: ${err.message}`);
  });
  console.log(`[cabinet] Apache portable запущен (порт ${port > 0 ? port : '?'}), проверка через 3 с…`);
  setTimeout(() => {
    void probeTcpPort(port > 0 ? port : 8080).then((ok) => {
      console.log(ok ? '[cabinet] Apache portable отвечает' : '[cabinet] Apache пока не отвечает (см. лог Apache)');
    });
  }, 3000);
}

// ---------- детали проекта (инфо из выгрузки исходников) ----------

function decodeXmlEntities(s) {
  return String(s ?? '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function xmlTag(text, tag) {
  const m = new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(text);
  return m ? decodeXmlEntities(m[1]).trim() : '';
}

function xmlSynonym(text) {
  const m = /<Synonym>[\s\S]*?<v8:content>([^<]*)<\/v8:content>/.exec(text);
  return m ? decodeXmlEntities(m[1]).trim() : '';
}

// Свойства (Name/Version/Vendor/...) лежат в начале XML — хватает «головы» файла.
// Ревью 3.5: если в голове не нашелся <Properties> (файл огромный — много
// подсистем/ФОпций), дочитываем файл целиком — иначе карточка молча показывала
// «Конфигурация не определена».
function parseMetadataHead(filePath) {
  const fd = fs.openSync(filePath, 'r');
  let head = '';
  try {
    const buf = Buffer.alloc(262144);
    const bytes = fs.readSync(fd, buf, 0, buf.length, 0);
    head = buf.toString('utf8', 0, bytes).replace(/^\uFEFF/, '');
  } finally {
    fs.closeSync(fd);
  }
  if (!/<Properties>/.test(head)) {
    try {
      head = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    } catch { /* останется голова — хуже не станет */ }
  }
  return head;
}

// .dev.env проекта: строки KEY=VALUE (без внешних модулей).
// NB: Set-Content в PS 5.1 пишет UTF8 С BOM — без среза BOM первый ключ
// молча не парсился (regex не брал \uFEFF-префикс).
function parseDevEnvMap(projectDir) {
  const out = {};
  try {
    const text = stripBom(fs.readFileSync(path.join(projectDir, '.dev.env'), 'utf8'));
    for (const line of text.split(/\r?\n/)) {
      const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line.trim());
      if (m) out[m[1]] = m[2].trim();
    }
  } catch {
    // нет файла — пустая карта
  }
  return out;
}

const PURPOSE_RU = { AddOn: 'добавление', Patch: 'патч', Customization: 'доработка' };

function collectProjectInfo(projectDir) {
  const devEnv = parseDevEnvMap(projectDir);

  const cfgPath = path.join(projectDir, 'src', 'cf', 'Configuration.xml');
  if (!fs.existsSync(cfgPath)) {
    throw new Error('не найдена выгрузка конфигурации src\\cf\\Configuration.xml (сначала выполните дамп конфигурации)');
  }
  const cfg = parseMetadataHead(cfgPath);

  const extensions = [];
  const extRoot = path.join(projectDir, 'src', 'cfe');
  let extEntries;
  try {
    extEntries = fs.readdirSync(extRoot, { withFileTypes: true });
  } catch {
    extEntries = [];
  }
  for (const e of extEntries) {
    if (!e.isDirectory()) continue;
    const extCfg = path.join(extRoot, e.name, 'Configuration.xml');
    if (!fs.existsSync(extCfg)) continue;
    const x = parseMetadataHead(extCfg);
    const purpose = xmlTag(x, 'ConfigurationExtensionPurpose');
    extensions.push({
      name: xmlTag(x, 'Name') || e.name,
      synonym: xmlSynonym(x),
      version: xmlTag(x, 'Version'),
      purpose,
    });
  }
  extensions.sort((a, b) => a.name.localeCompare(b.name, 'ru'));
  const patches = extensions.filter((x) => x.purpose === 'Patch').map((x) => x.synonym || x.name);
  const otherExts = extensions.filter((x) => x.purpose !== 'Patch');

  const ibKind = String(devEnv.INFOBASE_KIND ?? 'file') === 'server' ? 'server' : 'file';
  return {
    configName: xmlTag(cfg, 'Name'),
    configSynonym: xmlSynonym(cfg),
    configVersion: xmlTag(cfg, 'Version'),
    configVendor: xmlTag(cfg, 'Vendor'),
    compatibilityMode: xmlTag(cfg, 'ConfigurationExtensionCompatibilityMode'),
    ibKind,
    ibPath: ibKind === 'file' ? String(devEnv.INFOBASE_PATH ?? '') : '',
    ibServer: ibKind === 'server' ? String(devEnv.INFOBASE_SRVR ?? '') : '',
    ibRef: ibKind === 'server' ? String(devEnv.INFOBASE_REF ?? '') : '',
    dbUser: String(devEnv.IB_USER ?? ''),
    platformVersion: String(devEnv.PLATFORM_VERSION ?? ''),
    platformPath: String(devEnv.PLATFORM_PATH ?? ''),
    publishUrl: String(devEnv.INFOBASE_PUBLISH_URL ?? ''),
    extensions: otherExts,
    patches,
  };
}

// «Обновить информацию по проекту»: транзакционно — старые данные в реестре
// остаются, пока новая информация не собрана полностью
async function handleProjectsInfo(req, res) {
  const body = await readBody(req);
  const projectDir = String(body?.projectDir ?? '').trim();
  if (!projectDir) {
    send(res, 400, { error: 'Не указан projectDir' });
    return;
  }
  try {
    const info = collectProjectInfo(projectDir);
    const registry = await readJson(REGISTRY_PATH);
    const projects = Array.isArray(registry?.projects) ? registry.projects : [];
    const normalized = path.resolve(projectDir).toLowerCase();
    const entry = projects.find((p) => path.resolve(String(p.projectDir ?? '')).toLowerCase() === normalized);
    if (!entry) throw new Error('проект не найден в реестре');
    if (!info.publishUrl && entry.publishUrl) info.publishUrl = String(entry.publishUrl);
    const now = new Date().toISOString();
    entry.info = info;
    entry.infoUpdatedAt = now;
    await writeJson(REGISTRY_PATH, registry ?? { version: 1, projects });
    send(res, 200, { ok: true, info, infoUpdatedAt: now });
  } catch (err) {
    send(res, 500, { error: `Не удалось обновить данные по проекту по причине: ${err.message}` });
  }
}

// Путь к инструменту из настроек кабинета, фолбэк — автопоиск
async function resolveToolPath(id) {
  const settings = await readJson(SETTINGS_PATH);
  const fromSettings = settings?.tools?.[id]?.path;
  if (fromSettings && fs.existsSync(fromSettings)) return fromSettings;
  const detected = findTool(id);
  return detected.found ? detected.path : '';
}

function findProjectEntry(projects, projectDir) {
  const normalized = path.resolve(projectDir).toLowerCase();
  return projects.find((p) => path.resolve(String(p.projectDir ?? '')).toLowerCase() === normalized);
}

// Открыть проект: vscode (Code.exe), designer/enterprise (1cv8.exe DESIGNER|ENTERPRISE).
// Подключение — из .dev.env проекта: file → /F"путь", server → /S"сервер\база",
// пользователь/пароль ИБ — IB_USER/IB_PASSWORD из .dev.env.
async function handleProjectsOpen(req, res) {
  const body = await readBody(req);
  const projectDir = String(body?.projectDir ?? '').trim();
  const target = String(body?.target ?? '').trim();
  if (!['vscode', 'designer', 'enterprise'].includes(target)) {
    send(res, 400, { error: 'Неизвестное действие открытия (vscode | designer | enterprise)' });
    return;
  }
  const registry = await readJson(REGISTRY_PATH);
  const projects = Array.isArray(registry?.projects) ? registry.projects : [];
  const entry = projectDir ? findProjectEntry(projects, projectDir) : null;
  if (!entry) {
    send(res, 400, { error: 'Проект не найден в реестре' });
    return;
  }

  const devEnv = parseDevEnvMap(entry.projectDir);

  if (target === 'vscode') {
    const codePath = await resolveToolPath('vscode');
    if (!codePath) {
      send(res, 400, { error: 'VS Code не найден — укажите путь к Code.exe в настройках кабинета' });
      return;
    }
    // -r: если VS Code уже запущен, проект открывается в последнем активном окне
    // вместо нового окна/экземпляра
    const code = spawn(codePath, ['-r', entry.projectDir], { detached: true, stdio: 'ignore', windowsHide: false });
    code.unref();
    code.on('error', (err) => console.error(`[cabinet] не удалось запустить VS Code: ${err.message}`)); // ревью 2.3
    send(res, 200, { ok: true });
    return;
  }

  const mode = target === 'designer' ? 'DESIGNER' : 'ENTERPRISE';
  // Платформа — та же, что в карточке проекта (.dev.env: PLATFORM_VERSION/
  // PLATFORM_PATH). Нюансы запуска:
  // - Конфигуратор (DESIGNER): только через ЛАУНЧЕР 1cv8.exe — толстый клиент
  //   1cv8c.exe ключ DESIGNER не распознает и молча открывает Предприятие;
  // - Предприятие (ENTERPRISE): толстый клиент 1cv8c.exe НАПРЯМУЮ из 64-битной
  //   установки — лаунчер иначе сам выбирает per-user x86-клиент
  //   (%LOCALAPPDATA%\Programs\1cv8_x86), даже если 64-бит установлена.
  const ver = String(devEnv.PLATFORM_VERSION ?? '');
  const exeName = target === 'designer' ? '1cv8.exe' : '1cv8c.exe';
  const candidates = [];
  if (ver) candidates.push(path.join('C:\\Program Files\\1cv8', ver, 'bin', exeName));
  if (devEnv.PLATFORM_PATH) {
    candidates.push(path.join(devEnv.PLATFORM_PATH, 'bin', exeName));
    if (target !== 'designer') {
      // Предприятие: фолбэк на лаунчер, если толстого клиента нет
      candidates.push(path.join(devEnv.PLATFORM_PATH, 'bin', '1cv8.exe'));
    }
  }
  const fromSettings = await resolveToolPath('platform1c');
  if (fromSettings) candidates.push(fromSettings);
  const binPath = candidates.find((c) => c && fs.existsSync(c));
  if (!binPath) {
    send(res, 400, { error: 'Не найден клиент 1С (1cv8c.exe/1cv8.exe) — задайте платформу в .dev.env проекта (PLATFORM_PATH) или в настройках кабинета' });
    return;
  }
  // 32-битные установки: Program Files (x86) и per-user 1cv8_x86.
  // Разрядность честно показываем только для прямого запуска 1cv8c.exe —
  // лаунчер 1cv8.exe сам выбирает клиента (может запустить x86).
  const arch = /1cv8c\.exe$/i.test(binPath)
    ? (/program files \(x86\)|1cv8_x86/i.test(binPath) ? 'x86' : 'x64')
    : '';

  // Ключ и значение — РАЗНЫЕ аргументы: склеенный токен /F"путь" Node
  // экранирует кавычками и 1cv8 его не распознает (ошибка «C:\1Cv8.1CD»)
  const kind = String(devEnv.INFOBASE_KIND ?? 'file') === 'server' ? 'server' : 'file';
  const args = [mode];
  if (kind === 'file') {
    const ibPath = String(devEnv.INFOBASE_PATH ?? '');
    if (!ibPath || !fs.existsSync(ibPath)) {
      send(res, 400, { error: `Каталог файловой ИБ не найден: ${ibPath || '(не задан в .dev.env)'}` });
      return;
    }
    args.push('/F', ibPath);
  } else {
    const srvr = String(devEnv.INFOBASE_SRVR ?? '');
    const ref = String(devEnv.INFOBASE_REF ?? '');
    if (!srvr || !ref) {
      send(res, 400, { error: 'Для серверной ИБ не заданы сервер/имя базы в .dev.env (INFOBASE_SRVR, INFOBASE_REF)' });
      return;
    }
    args.push('/S', `${srvr}\\${ref}`);
  }
  const user = String(devEnv.IB_USER ?? '');
  if (user) args.push('/N', user);
  const pwd = String(devEnv.IB_PASSWORD ?? '');
  if (pwd) args.push('/P', pwd);

  // cwd — каталог проекта: crash-dump'ы 1cv8 пишутся в рабочий каталог
  // процесса и не должны засорять папку exe кабинета
  const proc = spawn(binPath, args, { cwd: entry.projectDir, detached: true, stdio: 'ignore', windowsHide: false });
  proc.unref();
  proc.on('error', (err) => console.error(`[cabinet] не удалось запустить 1cv8 (${mode}): ${err.message}`)); // ревью 2.3
  console.log(`[cabinet] ${mode}: ${binPath} (${arch})`);
  send(res, 200, { ok: true, mode, binPath, arch });
}

// Проверка доступности публикации проекта: GET на publishUrl (веб-клиент).
// Ресурсоемкость — один локальный HTTP-запрос (миллисекунды); ответ 4xx
// (например, страница входа) считается «доступна», 5xx/таймаут/обрыв — нет.
async function handleProjectsCheckPublish(req, res) {
  const body = await readBody(req);
  const url = String(body?.publishUrl ?? '').trim();
  if (!/^https?:\/\//i.test(url)) {
    send(res, 200, { online: false, reason: 'no-url' });
    return;
  }
  const started = Date.now();
  const online = await new Promise((resolve) => {
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    try {
      const u = new URL(url);
      // Ревью 3.4: https-публикации проверялись по http и всегда были «недоступна»
      const reqModule = u.protocol === 'https:' ? require('https') : http;
      const rq = reqModule.request(
        { host: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80), path: u.pathname + u.search, method: 'GET', timeout: 4000 },
        (resp) => {
          resp.resume(); // тело не нужно
          done(resp.statusCode > 0 && resp.statusCode < 500);
          rq.destroy();
        },
      );
      rq.on('timeout', () => { rq.destroy(); done(false); });
      rq.on('error', () => done(false));
      rq.end();
    } catch {
      done(false);
    }
  });
  send(res, 200, { online, ms: Date.now() - started });
}

// Статус прогона для монитора мастера: state.json + события steps.jsonl
async function handleDeployStatus(res, query) {
  const runId = String(query.get('runId') ?? '').trim();
  if (!/^[a-f0-9]{32}$/.test(runId)) {
    send(res, 400, { error: 'Некорректный runId' });
    return;
  }
  const runDir = path.join(DEPLOY_ROOT, 'runs', runId);
  const state = await readJson(path.join(runDir, 'state.json'));
  let events = [];
  try {
    const text = await fsp.readFile(path.join(runDir, 'steps.jsonl'), 'utf8');
    events = text.split(/\r?\n/).filter(Boolean).map((line) => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean);
  } catch { }
  send(res, 200, {
    status: state?.status ?? 'unknown',
    currentStep: state?.currentStep ?? '',
    error: state?.error ?? '',
    startedAt: state?.startedAt ?? '',
    finishedAt: state?.finishedAt ?? '',
    steps: state?.steps ?? {},
    events,
  });
}

// Ревью 4.1: список прогонов из runs\ — раньше монитор жил только в памяти
// мастера (закрыл окно — потерял прогон). Данные и так лежат на диске.
async function handleRunsList(res) {
  const runsRoot = path.join(DEPLOY_ROOT, 'runs');
  const out = [];
  let entries;
  try { entries = await fsp.readdir(runsRoot, { withFileTypes: true }); } catch { entries = []; }
  for (const e of entries) {
    if (!e.isDirectory() || !/^[a-f0-9]{32}$/.test(e.name)) continue;
    const runDir = path.join(runsRoot, e.name);
    const state = await readJson(path.join(runDir, 'state.json'));
    const manifest = await readJson(path.join(runDir, 'manifest.json'));
    out.push({
      runId: e.name,
      runDir,
      name: String(manifest?.name ?? ''),
      projectDir: String(manifest?.projectDir ?? ''),
      status: String(state?.status ?? 'unknown'),
      currentStep: String(state?.currentStep ?? ''),
      error: String(state?.error ?? ''),
      startedAt: String(state?.startedAt ?? manifest?.createdAt ?? ''),
      finishedAt: String(state?.finishedAt ?? ''),
    });
  }
  out.sort((a, b) => ((a.startedAt || '') < (b.startedAt || '') ? 1 : -1));
  send(res, 200, { runs: out });
}

// ---------- статика ----------

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
};

async function serveStatic(res, urlPath) {
  const rel = !urlPath || urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const distFull = path.resolve(DIST_DIR);
  const full = path.resolve(path.join(DIST_DIR, rel));
  // Ревью 2.9: сравнение через path.relative с проверкой «..» — startsWith
  // пропускал бы соседний каталог dist-other (защита не должна зависеть
  // от нормализации URL)
  const relCheck = path.relative(distFull, full);
  if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
    send(res, 404, { error: 'not found' });
    return;
  }
  let serve = full;
  if (!fs.existsSync(serve) || !fs.statSync(serve).isFile()) {
    // SPA-фолбэк: путь без расширения отдаем как index.html
    if (!/\.[A-Za-z0-9]+$/.test(rel)) serve = path.join(DIST_DIR, 'index.html');
    if (!fs.existsSync(serve)) {
      send(res, 404, { error: 'dist не собран: npm.cmd run build' });
      return;
    }
  }
  const ext = path.extname(serve).toLowerCase();
  const body = await fsp.readFile(serve);
  res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
  res.end(body);
}

// ---------- HTTP-сервер ----------

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  const p = url.pathname;
  console.log(`[cabinet] ${req.method} ${p}`);
  try {
    // Ревью 1.1: только свой Host/Origin; мутации требуют заголовок сессии.
    // Токен раздается только своему origin (чужая страница не сможет
    // прочитать ответ из-за отсутствия CORS-заголовков).
    if (!originAllowed(req) || !hostAllowed(req)) {
      return send(res, 403, { error: 'Недопустимый Origin/Host' });
    }
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.headers['x-cabinet-session'] !== SESSION_TOKEN) {
      return send(res, 403, { error: 'Нет заголовка сессии X-Cabinet-Session' });
    }
    if (p === '/api/session-token' && req.method === 'GET') return send(res, 200, { token: SESSION_TOKEN });
    if (p === '/api/settings' && req.method === 'GET') return await handleSettingsGet(res);
    if (p === '/api/settings' && req.method === 'PUT') return await handleSettingsPut(req, res);
    if (p === '/api/tools/check' && req.method === 'POST') return await handleToolsCheck(req, res);
    if (p === '/api/tools/port-check' && req.method === 'POST') return await handlePortCheck(req, res);
    if (p === '/api/tools/detect' && req.method === 'POST') return await handleToolsDetect(req, res);
    if (p === '/api/tools/browse' && req.method === 'POST') return await handleToolsBrowse(req, res);
    if (p === '/api/platforms' && req.method === 'GET') return await handlePlatforms(res);
    if (p === '/api/templates' && req.method === 'GET') return await handleTemplates(res, url.searchParams);
    if (p === '/api/templates/install' && req.method === 'POST') return await handleTemplatesInstall(req, res);
    if (p === '/api/users' && req.method === 'GET') return await handleUsers(req, res, url.searchParams);
    if (p === '/api/login' && req.method === 'POST') return await handleLogin(req, res);
    if (p === '/api/deploy' && req.method === 'POST') return await handleDeploy(req, res);
    if (p === '/api/deploy/status' && req.method === 'GET') return await handleDeployStatus(res, url.searchParams);
    if (p === '/api/runs' && req.method === 'GET') return await handleRunsList(res);
    if (p === '/api/projects' && req.method === 'GET') return await handleProjects(res);
    if (p === '/api/projects/delete' && req.method === 'POST') return await handleProjectsDelete(req, res);
    if (p === '/api/projects/rename' && req.method === 'POST') return await handleProjectsRename(req, res);
    if (p === '/api/projects/info' && req.method === 'POST') return await handleProjectsInfo(req, res);
    if (p === '/api/projects/open' && req.method === 'POST') return await handleProjectsOpen(req, res);
    if (p === '/api/projects/check-publish' && req.method === 'POST') return await handleProjectsCheckPublish(req, res);
    if (p.startsWith('/api')) return send(res, 404, { error: `unknown endpoint: ${req.method} ${p}` });
    if (req.method === 'GET' || req.method === 'HEAD') return await serveStatic(res, p);
    return send(res, 405, { error: 'method not allowed' });
  } catch (err) {
    console.error(`[cabinet] ошибка запроса: ${err.message}`);
    send(res, 500, { error: 'internal' });
  }
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.log('[cabinet] Кабинет уже запущен — открываю существующий в браузере.');
    shell.openExternal(`http://${HOST}:${PORT}/`);
    app.exit(0);
  } else {
    console.error(`[cabinet] ошибка сервера: ${err.message}`);
    app.exit(1);
  }
});

// ---------- запуск ----------

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  // Второй экземпляр: сервер уже занят, первый экземпляр покажет окно
  app.exit(0);
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    server.listen(PORT, HOST, () => {
      console.log(`[cabinet] API и статика: http://${HOST}:${PORT}/  (dist: ${DIST_DIR})`);
      Menu.setApplicationMenu(null);
      mainWindow = new BrowserWindow({
        width: 1440,
        height: 900,
        title: 'Личный кабинет — 1С Deploy',
        autoHideMenuBar: true,
        icon: fs.existsSync(ICON_PATH) ? ICON_PATH : undefined,
        show: false,
        webPreferences: {
          contextIsolation: true,
          nodeIntegration: false,
        },
      });
      // Запуск развернутым; настоящий полный экран — F11
      mainWindow.maximize();
      mainWindow.show();

      // Внешние ссылки (Глаша и т.п.) открываем в нашем окне,
      // добавляя кнопку «Вернуться в личный кабинет»
      mainWindow.webContents.on('will-navigate', (event, url) => {
        if (url.startsWith(APP_ORIGIN)) {
          if (externalMode) externalMode = false; // возврат из внешнего сайта — пропускаем
          return;
        }
        event.preventDefault();
        externalMode = true;
        mainWindow.loadURL(url).then(() => injectBackButton()).catch(() => {});
      });
      mainWindow.webContents.on('did-finish-load', () => {
        if (externalMode) injectBackButton();
      });
      // target=_blank и popup'ы внешнего сайта — в системный браузер
      mainWindow.webContents.setWindowOpenHandler(({ url }) => {
        if (url.startsWith(APP_ORIGIN)) return { action: 'allow' };
        // Ревью 1.7: только http(s) — ms-settings:, file:// и кастомные
        // протоколы не должны запускать системные обработчики
        if (!/^https?:\/\//i.test(url)) return { action: 'deny' };
        shell.openExternal(url);
        return { action: 'deny' };
      });
      // F11 — переключение настоящего полного экрана
      mainWindow.webContents.on('before-input-event', (event, input) => {
        if (input.type === 'keyDown' && input.key === 'F11') {
          mainWindow.setFullScreen(!mainWindow.isFullScreen());
        }
      });

      mainWindow.loadURL(`http://${HOST}:${PORT}/`);
      mainWindow.on('closed', () => { mainWindow = null; });

      // Apache portable: если не запущен — стартовать при открытии кабинета
      void ensureApacheRunning().catch((err) => {
        console.error(`[cabinet] автозапуск Apache не удался: ${err.message}`);
      });
    });
  });

  app.on('window-all-closed', () => {
    app.quit();
  });
}
