/**
 * Клиент API кабинета (бэкенд — HTTP-сервер внутри electron/main.cjs на
 * 127.0.0.1:8181). В дев-режиме /api проксируется Vite на 8181; в проде API и
 * статика на одном origin. Ошибки не глотаются: страницы решают, как показать сбой.
 */

export class ApiError extends Error {
  readonly status: number;
  readonly data: unknown;

  constructor(status: number, data: unknown) {
    const detail =
      data && typeof data === 'object' && 'error' in data
        ? String((data as { error: unknown }).error)
        : '';
    super(detail || `HTTP ${status}`);
    this.name = 'ApiError';
    this.status = status;
    this.data = data;
  }
}

// Токен сессии мутаций (ревью 1.1): бэкенд требует заголовок X-Cabinet-Session
// на POST/PUT. Токен раздается только своему origin, чужая страница не может
// ни установить кастомный заголовок (preflight отклоняется), ни прочитать ответ.
let sessionToken: string | null = null;
let sessionTokenPromise: Promise<string | null> | null = null;

async function loadSessionToken(): Promise<string | null> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 4000);
  try {
    const res = await fetch('/api/session-token', { signal: controller.signal });
    if (!res.ok) return null;
    const data = (await res.json()) as { token?: unknown };
    return typeof data.token === 'string' ? data.token : null;
  } catch {
    return null;
  } finally {
    window.clearTimeout(timer);
  }
}

function getSessionToken(): Promise<string | null> {
  if (sessionToken) return Promise.resolve(sessionToken);
  if (!sessionTokenPromise) {
    sessionTokenPromise = loadSessionToken().then((t) => {
      if (t) {
        sessionToken = t;
      } else {
        sessionTokenPromise = null; // не удалось — попробовать при следующем запросе
      }
      return t;
    });
  }
  return sessionTokenPromise;
}

async function request<T>(method: string, path: string, body?: unknown, timeoutMs = 30000): Promise<T> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (method !== 'GET') {
    const token = await getSessionToken();
    if (token) headers['X-Cabinet-Session'] = token;
  }
  try {
    const res = await fetch(path, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const text = await res.text();
    let data: unknown = null;
    if (text) {
      try { data = JSON.parse(text) as unknown; } catch { data = text; }
    }
    if (!res.ok) {
      throw new ApiError(res.status, data);
    }
    return data as T;
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new ApiError(0, { error: 'Бэкенд не отвечает (превышено время ожидания)' });
    }
    throw err;
  } finally {
    window.clearTimeout(timer);
  }
}

export const apiGet = <T>(path: string, timeoutMs?: number): Promise<T> => request<T>('GET', path, undefined, timeoutMs);
export const apiPost = <T>(path: string, body?: unknown, timeoutMs?: number): Promise<T> => request<T>('POST', path, body, timeoutMs);
export const apiPut = <T>(path: string, body?: unknown, timeoutMs?: number): Promise<T> => request<T>('PUT', path, body, timeoutMs);

// ---------- типы ответов бэкенда ----------

export interface ToolCheckResult {
  exists: boolean;
}

export interface ToolDetectResult {
  found: boolean;
  path: string;
}

export interface ToolBrowseResult {
  found: boolean;
  path: string;
}

export interface PlatformInfo {
  version: string;
  binPath: string;
  ibcmdPath: string;
}

export interface PlatformsResult {
  platforms: PlatformInfo[];
}

/** Источник базы в шаблоне конфигурации: выгрузка (.dt) из секции [ConfigN] 1cv8.mft. */
export interface TemplateSourceInfo {
  /** Имя файла в каталоге версии шаблона. */
  file: string;
  /** true — демонстрационная выгрузка (из Catalog «...демонстрационная база»). */
  demo: boolean;
  label: string;
}

/** Установленный шаблон конфигурации: <каталог шаблонов>\Разработчик\Имя\Версия (D13). */
export interface TemplateInfo {
  vendor: string;
  name: string;
  version: string;
  dir: string;
  /** Путь к 1Cv8.cf; пустая строка — конфигурации в шаблоне нет. */
  cfPath: string;
  mft: { vendor: string; name: string; version: string; appVersion: string } | null;
  sources: TemplateSourceInfo[];
}

export interface TemplatesResult {
  root: string;
  templates: TemplateInfo[];
}

export interface TemplateInstallResult {
  ok: boolean;
  installed: string[];
  /** true — вместо тихой установки открыт установщик setup.exe (обычное окно). */
  installer?: boolean;
  /** Пояснение для пользователя (путь установки, про «Обновить список»). */
  message?: string;
}

export interface DeployResult {
  runId: string;
  runDir: string;
  manifestPath: string;
}

export interface DeployStatusEvent {
  ts: string;
  step: string;
  phase: string;
  detail: string;
}

export interface DeployStatusResult {
  status: string;
  currentStep: string;
  error: string;
  startedAt: string;
  finishedAt: string;
  steps: Record<string, string>;
  events: DeployStatusEvent[];
}

export interface ProjectExtensionInfo {
  name: string;
  synonym: string;
  version: string;
  /** Назначение из Configuration.xml: AddOn | Patch | Customization. */
  purpose: string;
}

/** Детали проекта, собранные бэкендом из выгрузки исходников (src/cf, src/cfe, .dev.env). */
export interface ProjectInfo {
  configName: string;
  configSynonym: string;
  configVersion: string;
  configVendor: string;
  compatibilityMode: string;
  ibKind: 'file' | 'server';
  ibPath: string;
  ibServer: string;
  ibRef: string;
  dbUser: string;
  platformVersion: string;
  platformPath: string;
  publishUrl: string;
  extensions: ProjectExtensionInfo[];
  /** Имена расширений с назначением Patch — объединяются одной строкой. */
  patches: string[];
}

export interface ProjectInfoResult {
  ok: boolean;
  info: ProjectInfo;
  infoUpdatedAt: string;
}

export interface ProjectRecord {
  name: string;
  projectDir: string;
  createdAt?: string;
  lastDeployAt?: string;
  publishUrl?: string;
  info?: ProjectInfo | null;
  infoUpdatedAt?: string;
}

export interface ProjectsResult {
  projects: ProjectRecord[];
}

/** Дескриптор подключения существующей ИБ (D12, поле existing манифеста). */
export interface DeployExistingIb {
  kind: 'file' | 'server';
  /** Каталог файловой ИБ с 1Cv8.1CD (kind=file). */
  path: string;
  /** Адрес кластера 1С (kind=server). */
  srvr: string;
  /** Имя базы в кластере (kind=server). */
  ref: string;
  /** URL чужой публикации — для MCP и карточки (необязательно). */
  publishUrl: string;
  installMcpExt: boolean;
  /** Публикация файловой ИБ в Apache — всегда true (проставляет мастер). */
  publish: boolean;
}

export interface DeployManifest {
  name: string;
  projectDir: string;
  templateDir: string;
  /** Режим источника базы: dt | template | existing (D12). */
  ibSource: 'dt' | 'template' | 'existing';
  /** Источник базы: файл выгрузки .dt или 1Cv8.cf шаблона конфигурации (D13). */
  dtPath: string;
  templateCfPath?: string;
  /** Дескриптор существующей ИБ (ibSource=existing). */
  existing?: DeployExistingIb;
  platformVersion: string;
  platformBinPath: string;
  ibcmdPath: string;
  dbUser: string;
  prefix: string;
  publishPort: number;
  apacheDir: string;
  features: {
    rulesAi: boolean;
    bslAnalyzer: boolean;
    platformContext: boolean;
  };
  noUsers?: boolean;
}
