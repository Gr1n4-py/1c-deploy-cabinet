import '../styles/page.css';
import '../styles/wizard.css';
import { apiGet, apiPost, type DeployResult, type DeployStatusResult, type PlatformsResult, type ToolBrowseResult } from '../api/client';
import { navigate } from '../router';
import { showToast } from '../components/toast';
import { deployDraft, resetDeployDraft, type DeployIbSource } from '../lib/deployDraft';

interface WizardState {
  name: string;
  projectDir: string;
  templateDir: string;
  /** Источник базы: .dt | шаблон конфигурации | существующая ИБ (D12). */
  ibSource: DeployIbSource;
  dtPath: string;
  /** Каталог версии выбранного шаблона (…\Разработчик\Имя\Версия). */
  templatePath: string;
  /** Источник в шаблоне: имя .dt или «1Cv8.cf» (конфигурация без данных). */
  templateSourceFile: string;
  /** Существующая ИБ (ibSource=existing): дескриптор подключения. */
  exKind: 'file' | 'server';
  exPath: string;
  exSrvr: string;
  exRef: string;
  exPublishUrl: string;
  exInstallMcp: boolean;
  platformVersion: string;
  platformBinPath: string;
  ibcmdPath: string;
  dbUser: string;
  dbPassword: string;
  prefix: string;
  publishPort: string;
  apacheDir: string;
  rulesAi: boolean;
  bslAnalyzer: boolean;
  platformContext: boolean;
  noUsers: boolean;
}

const STEP_TITLES = ['Проект', 'Платформа', 'Доступ и публикация', 'Компоненты и запуск'];

/** Типовые конфигурации: логин/пароль ИБ для быстрой подстановки.
 * Дефолт обезличен (2026-11-27): реальные логины не хранятся в коде репозитория.
 * Свои пресеты задаются в настройках кабинета —
 * %LOCALAPPDATA%\1c-deploy-cabinet\settings.json, ключ "ibPresets":
 * массив объектов {"user": "...", "password": "...", "note": "..."}.
 * Они подхватываются из GET /api/settings и существуют только на этой машине. */
interface IbPreset {
  user: string;
  password: string;
  note: string;
}

const DEFAULT_IB_PRESETS: IbPreset[] = [
  { user: 'Admin', password: '', note: 'Управление торговлей' },
  { user: 'Администратор', password: '', note: 'Бухгалтерия предприятия' },
  { user: 'Администратор', password: '', note: 'Зарплата и управление персоналом' },
  { user: 'Администратор', password: '', note: 'Розница 3.0, УНФ' },
  { user: 'Администратор узла', password: '', note: 'Розница 2.3' },
];

let ibPresets: IbPreset[] = DEFAULT_IB_PRESETS;

/** Мастер новой развертки: шаги с валидацией, «Предыдущий/Следующий шаг».
 * Источник ИБ выбирается до мастера — на вкладке «Добавить новый проект»
 * (src/components/ibSourcePicker.ts), сюда приходит готовый выбор из deployDraft. */
export function renderNewProjectPage(app: HTMLElement): void {
  // Прямой переход по хэшу без выбора источника — назад на рабочий стол
  if (!deployDraft.ready) {
    navigate('desktop');
    return;
  }
  const state: WizardState = {
    name: '',
    projectDir: '',
    templateDir: '',
    ibSource: deployDraft.ibSource,
    dtPath: deployDraft.dtPath,
    templatePath: deployDraft.templatePath,
    templateSourceFile: deployDraft.templateSourceFile,
    exKind: deployDraft.existing.kind,
    exPath: deployDraft.existing.path,
    exSrvr: deployDraft.existing.srvr,
    exRef: deployDraft.existing.ref,
    exPublishUrl: deployDraft.existing.publishUrl,
    exInstallMcp: deployDraft.existing.installMcpExt,
    platformVersion: '',
    platformBinPath: '',
    ibcmdPath: '',
    dbUser: 'Admin',
    dbPassword: '',
    prefix: 'ФК_',
    publishPort: '8080',
    apacheDir: '',
    rulesAi: true,
    bslAnalyzer: true,
    platformContext: true,
    noUsers: false,
  };

  // Сначала подтягиваем настройки (дефолты путей из кабинета), потом строим мастер —
  // так поля шага 1 сразу создаются с правильными значениями.
  const loading = document.createElement('div');
  loading.className = 'wizard-screen';
  loading.innerHTML = '<div class="wizard-card"><div class="wizard-loading">Загрузка настроек…</div></div>';
  app.appendChild(loading);

  void apiGet<{ tools?: Record<string, { path?: string }>; ibPresets?: unknown }>('/api/settings')
    .then((s) => {
      const tools = s.tools ?? {};
      const apache = tools.apache?.path ?? '';
      if (apache && !state.apacheDir) {
        state.apacheDir = apache.replace(/[\\/]+bin[\\/]+httpd\.exe$/i, '');
      }
      const root = tools.projectsRoot?.path ?? '';
      if (root && !state.projectDir) state.projectDir = root;
      const template = tools.templateDir?.path ?? '';
      if (template && !state.templateDir) state.templateDir = template;
      // Свои пресеты логинов из настроек кабинета (ibPresets в settings.json)
      if (Array.isArray(s.ibPresets)) {
        const loaded = s.ibPresets
          .filter((p): p is IbPreset => typeof p === 'object' && p !== null && typeof (p as IbPreset).user === 'string')
          .map((p) => ({
            user: p.user,
            password: typeof p.password === 'string' ? p.password : '',
            note: typeof p.note === 'string' ? p.note : '',
          }));
        if (loaded.length > 0) ibPresets = loaded;
      }
    })
    .catch(() => { /* бэкенд недоступен — поля останутся пустыми */ })
    .finally(() => {
      loading.remove();
      buildWizard(app, state);
    });
}

function buildWizard(app: HTMLElement, state: WizardState): void {
  let step = 0;
  let platforms: PlatformsResult['platforms'] = [];
  let platformsError = '';
  let platformsLoadedOnce = false;
  let deploying = false;
  // Действие при непустой папке проекта (спрашивается у пользователя, 2026-11-13)
  let dirAction: 'ask' | 'overwrite' | 'skip' = 'ask';
  let deployErrors: string[] = [];
  let done: DeployResult | null = null;
  let pollTimer: number | undefined;
  let pollFailures = 0;

  function stopPoll(): void {
    if (pollTimer !== undefined) {
      window.clearInterval(pollTimer);
      pollTimer = undefined;
    }
  }

  const page = document.createElement('div');
  page.className = 'wizard-screen';
  page.innerHTML = `
    <div class="wizard-card">
      <div class="wizard-head">
        <h2 class="wizard-title">Новая развертка</h2>
        <button class="wizard-close" data-ref="close" type="button" title="Закрыть помощник (данные не сохраняются)">×</button>
      </div>
      <div class="wizard-steps" data-ref="steps-indicator"></div>
      <div class="wizard-body" data-ref="body"></div>
      <div class="wizard-errors" data-ref="deploy-errors"></div>
      <div class="wizard-footer">
        <button class="wbtn" data-ref="prev" type="button">← Предыдущий шаг</button>
        <button class="wbtn wbtn-primary" data-ref="next" type="button">Следующий шаг →</button>
      </div>
    </div>
  `;
  app.appendChild(page);

  const closeBtn = page.querySelector<HTMLButtonElement>('[data-ref="close"]')!;
  closeBtn.addEventListener('click', () => navigate('desktop'));

  const body = page.querySelector<HTMLElement>('[data-ref="body"]')!;
  const indicator = page.querySelector<HTMLElement>('[data-ref="steps-indicator"]')!;
  const prevBtn = page.querySelector<HTMLButtonElement>('[data-ref="prev"]')!;
  const nextBtn = page.querySelector<HTMLButtonElement>('[data-ref="next"]')!;
  const deployErrorsEl = page.querySelector<HTMLElement>('[data-ref="deploy-errors"]')!;

  // ---------- валидация ----------

  type FieldCheck = { check: () => string | null; errorEl: HTMLElement; input?: HTMLInputElement };
  let fieldChecks: FieldCheck[] = [];

  function required(value: string, message: string): string | null {
    return value.trim() ? null : message;
  }

  function updateErrors(): void {
    for (const f of fieldChecks) {
      const message = f.check();
      if (f.errorEl) f.errorEl.textContent = message ?? '';
      if (f.input) f.input.classList.toggle('invalid', message !== null);
    }
    updateFooter();
  }

  function updateFooter(): void {
    prevBtn.disabled = done !== null;
    prevBtn.textContent = step === 0 && done === null ? '← Выбрать другой источник' : '← Предыдущий шаг';
    if (done !== null) {
      nextBtn.style.display = 'none';
      return;
    }
    nextBtn.style.display = '';
    const stepErrors = fieldChecks.some((f) => f.check() !== null);
    if (step < STEP_TITLES.length - 1) {
      nextBtn.textContent = 'Следующий шаг →';
      nextBtn.disabled = stepErrors;
    } else {
      nextBtn.textContent = deploying ? 'Создание…' : 'Развернуть';
      nextBtn.disabled = stepErrors || deploying;
    }
  }

  // ---------- элементы формы ----------

  function textField(
    labelText: string,
    key: keyof WizardState,
    opts: { required?: boolean; placeholder?: string; hint?: string; browse?: 'dir' | 'dt'; exempt?: () => boolean } = {},
  ): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = 'wfield';
    const label = document.createElement('label');
    label.className = 'wfield-label';
    const span = document.createElement('span');
    span.textContent = opts.required ? `${labelText} *` : labelText;
    label.appendChild(span);
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'wfield-input';
    input.placeholder = opts.placeholder ?? '';
    input.spellcheck = false;
    input.autocomplete = 'off';
    input.value = String(state[key] ?? '');

    if (opts.browse) {
      // Поле + кнопка проводника рядом; проводник стартует с текущего пути поля
      const row = document.createElement('div');
      row.className = 'wfield-input-row';
      const browseBtn = document.createElement('button');
      browseBtn.type = 'button';
      browseBtn.className = 'wfield-browse';
      browseBtn.title = opts.browse === 'dt' ? 'Выбрать файл (.dt)' : 'Выбрать папку';
      browseBtn.setAttribute('aria-label', `Выбрать: ${labelText}`);
      browseBtn.innerHTML =
        '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path></svg>';
      browseBtn.addEventListener('click', () => {
        if (browseBtn.disabled) return;
        browseBtn.disabled = true;
        const kind = opts.browse === 'dt' ? 'file' : 'dir';
        const filter = opts.browse === 'dt' ? 'dt' : '';
        void apiPost<ToolBrowseResult>('/api/tools/browse', { kind, filter, defaultPath: String(state[key] ?? '') }, 150000)
          .then((r) => {
            if (r.found && r.path) {
              (state[key] as string) = r.path;
              input.value = r.path;
              touched.set(key, true);
              updateErrors();
              showToast(`Выбрано: ${r.path}`);
            }
          })
          .catch(() => showToast('Проводник недоступен — запустите приложение кабинета', 'warn'))
          .finally(() => { browseBtn.disabled = false; });
      });
      row.appendChild(input);
      row.appendChild(browseBtn);
      label.appendChild(row);
    } else {
      label.appendChild(input);
    }
    wrap.appendChild(label);

    const error = document.createElement('div');
    error.className = 'wfield-error';
    wrap.appendChild(error);
    if (opts.hint) {
      const hint = document.createElement('div');
      hint.className = 'wfield-hint';
      hint.textContent = opts.hint;
      wrap.appendChild(hint);
    }
    input.addEventListener('input', () => {
      (state[key] as string) = input.value;
      touched.set(key, true);
      updateErrors();
    });
    fieldInputs.set(key, input);
    fieldChecks.push({
      input,
      errorEl: error,
      check: opts.required
        ? () => (opts.exempt?.() ? null : required(input.value, `Заполните поле «${labelText}»`))
        : () => null,
    });
    return wrap;
  }

  // Поля, правленые пользователем вручную, — автозаполнение их не перетирает
  const touched = new Map<string, boolean>();
  const fieldInputs = new Map<string, HTMLInputElement>();

  function checkboxField(labelText: string, key: 'rulesAi' | 'bslAnalyzer' | 'platformContext' | 'noUsers'): HTMLElement {
    const wrap = document.createElement('label');
    wrap.className = 'wcheck';
    wrap.dataset.ref = key;
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = state[key];
    const text = document.createElement('span');
    text.textContent = labelText;
    wrap.appendChild(input);
    wrap.appendChild(text);
    input.addEventListener('change', () => {
      state[key] = input.checked;
    });
    return wrap;
  }

  // ---------- шаги ----------

  function renderStep(): void {
    fieldChecks = [];
    deployErrorsEl.textContent = '';
    body.replaceChildren();
    indicator.textContent = done !== null
      ? 'Выполняется развертка'
      : `Шаг ${step + 1} из ${STEP_TITLES.length} · ${STEP_TITLES[step]}`;
    if (done !== null) {
      renderMonitor();
      updateFooter();
      return;
    }
    if (step === 0) renderStepProject();
    if (step === 1) renderStepPlatform();
    if (step === 2) renderStepAccess();
    if (step === 3) renderStepFeatures();
    updateErrors();
  }

  function renderStepProject(): void {
    // Выбранный источник ИБ — напоминание (меняется на вкладке рабочего стола)
    const srcNote = document.createElement('div');
    srcNote.className = 'wizard-source-note';
    if (state.ibSource === 'existing') {
      srcNote.textContent = state.exKind === 'server'
        ? `Источник ИБ: существующая серверная база ${state.exSrvr}\\${state.exRef}`
        : `Источник ИБ: существующая файловая база ${state.exPath}`;
    } else if (state.ibSource === 'dt') {
      srcNote.textContent = `Источник ИБ: файл выгрузки ${state.dtPath}`;
    } else {
      srcNote.textContent = `Источник ИБ: шаблон конфигурации ${state.templatePath}${state.templateSourceFile ? ` (${state.templateSourceFile})` : ''}`;
    }
    body.appendChild(srcNote);

    body.appendChild(textField('Имя проекта', 'name', { required: true, placeholder: 'например, МойПроект' }));
    body.appendChild(textField('Папка проекта', 'projectDir', {
      required: true,
      placeholder: 'C:\\1C_Bases\\AI\\projects\\МойПроект',
      hint: 'Будет создана при развертке, если ее еще нет.',
      browse: 'dir',
    }));
    body.appendChild(textField('Шаблон проекта', 'templateDir', {
      placeholder: 'C:\\1C_Bases\\AI\\1c-deploy_new\\template',
      hint: 'Необязательно: env.json, packagedef, .kilo, tools/mcp-1c.',
      browse: 'dir',
    }));
  }

  function renderStepPlatform(): void {
    const wrap = document.createElement('div');
    wrap.className = 'wfield';

    const label = document.createElement('div');
    label.className = 'wfield-label';
    label.textContent = 'Установленная платформа 1С *';
    wrap.appendChild(label);

    const list = document.createElement('div');
    list.className = 'wplatform-list';
    wrap.appendChild(list);

    const error = document.createElement('div');
    error.className = 'wfield-error';
    wrap.appendChild(error);
    body.appendChild(wrap);

    const refresh = document.createElement('button');
    refresh.className = 'wbtn';
    refresh.type = 'button';
    refresh.textContent = 'Обновить список';
    refresh.addEventListener('click', () => {
      void loadPlatforms().then(() => renderPlatformList(list, error));
    });
    body.appendChild(refresh);

    const hint = document.createElement('div');
    hint.className = 'wfield-hint';
    hint.textContent = 'Поиск выполняет приложение кабинета: каталог C:\\Program Files\\1cv8.';
    body.appendChild(hint);

    fieldChecks.push({
      errorEl: error,
      check: () => (state.platformVersion ? null : 'Выберите платформу'),
    });

    if (!platformsLoadedOnce) {
      void loadPlatforms().then(() => renderPlatformList(list, error));
    } else {
      renderPlatformList(list, error);
    }
  }

  async function loadPlatforms(): Promise<void> {
    platformsError = '';
    try {
      const r = await apiGet<PlatformsResult>('/api/platforms');
      platforms = r.platforms;
      platformsLoadedOnce = true;
      // По умолчанию — самая свежая платформа (список отсортирован по убыванию версий).
      // Ревью 2.11: блок был продублирован copy-paste — оставлен один.
      if (!state.platformVersion && platforms.length > 0) {
        const p = platforms[0];
        state.platformVersion = p.version;
        state.platformBinPath = p.binPath;
        state.ibcmdPath = p.ibcmdPath;
      }
    } catch {
      platforms = [];
      platformsError = 'Не удалось получить список — запустите приложение кабинета';
    }
  }

  function renderPlatformList(list: HTMLElement, error: HTMLElement): void {
    list.replaceChildren();
    if (platformsError) {
      error.textContent = platformsError;
      return;
    }
    if (platforms.length === 0) {
      error.textContent = 'Установленные платформы 1С не найдены';
      return;
    }
    for (const p of platforms) {
      const item = document.createElement('label');
      item.className = 'wplatform-item';
      const radio = document.createElement('input');
      radio.type = 'radio';
      radio.name = 'platform';
      radio.value = p.version;
      radio.checked = state.platformVersion === p.version;
      const text = document.createElement('span');
      const strong = document.createElement('strong');
      strong.textContent = p.version;
      text.appendChild(strong);
      const mono = document.createElement('div');
      mono.className = 'wplatform-path';
      mono.textContent = p.binPath;
      text.appendChild(mono);
      item.appendChild(radio);
      item.appendChild(text);
      radio.addEventListener('change', () => {
        state.platformVersion = p.version;
        state.platformBinPath = p.binPath;
        state.ibcmdPath = p.ibcmdPath;
        updateErrors();
      });
      list.appendChild(item);
    }
    // Дефолтный выбор платформы активирует кнопку «Следующий шаг»
    updateErrors();
  }

  function renderStepAccess(): void {
    // Флаг «без пользователей»: пользователь и пароль становятся необязательными
    body.appendChild(checkboxField('Информационная база без пользователей', 'noUsers'));

    // Выбор логина из списка типовых конфигураций: подставляет логин и пароль
    const selWrap = document.createElement('div');
    selWrap.className = 'wfield';
    const selLabel = document.createElement('label');
    selLabel.className = 'wfield-label';
    selLabel.textContent = 'Выберите логин\\пароль из списка типовых баз или укажите произвольный';
    const sel = document.createElement('select');
    sel.className = 'wfield-input';
    const optNone = document.createElement('option');
    optNone.value = '';
    optNone.textContent = '— выбрать из списка —';
    sel.appendChild(optNone);
    ibPresets.forEach((preset, i) => {
      const o = document.createElement('option');
      o.value = String(i);
      o.textContent = `${preset.user} — ${preset.note}`;
      sel.appendChild(o);
    });
    selLabel.appendChild(sel);
    selWrap.appendChild(selLabel);
    const selNote = document.createElement('div');
    selNote.className = 'wfield-hint';
    selNote.textContent = 'Нужен пользователь с полными правами.';
    selWrap.appendChild(selNote);
    body.appendChild(selWrap);

    sel.addEventListener('change', () => {
      if (state.noUsers) return;
      const idx = parseInt(sel.value, 10);
      if (Number.isNaN(idx) || !ibPresets[idx]) return;
      const preset = ibPresets[idx];
      state.dbUser = preset.user;
      state.dbPassword = preset.password;
      const userInput = fieldInputs.get('dbUser');
      if (userInput) userInput.value = preset.user;
      const pwdInput = fieldInputs.get('dbPassword');
      if (pwdInput && preset.password) pwdInput.value = preset.password;
      selNote.textContent = `Типовая база: ${preset.note}.`;
      updateErrors();
    });

    body.appendChild(textField('Пользователь ИБ', 'dbUser', {
      required: true,
      placeholder: 'Admin',
      exempt: () => state.noUsers,
    }));

    body.appendChild(textField('Пароль ИБ', 'dbPassword', {
      hint: 'Не сохраняется в файлах кабинета — существует только в памяти мастера, пока не нажато «Развернуть». Шифрованное хранение (DPAPI) появится на этапе 0.',
    }));
    body.appendChild(textField('Префикс объектов', 'prefix', { required: true, placeholder: 'ФК_' }));

    // Публикация: Apache нужен любой новой ИБ и существующей файловой
    // (публикация выполняется всегда, как при развертке новой базы).
    // Для серверной ИБ публикацию делает администратор сервера.
    const needApache = !(state.ibSource === 'existing' && state.exKind === 'server');
    if (needApache) {
      body.appendChild(textField('Порт публикации', 'publishPort', {
        required: true,
        placeholder: '8080',
        hint: 'Порт portable Apache, больше 1024.',
      }));
      // Ревью 4.2: занятость порта проверяем заранее, в мастере, а не падением
      // шага 09 публикации через полчаса
      const portInput = fieldInputs.get('publishPort');
      if (portInput) {
        const portStatus = document.createElement('div');
        portStatus.className = 'wfield-hint';
        const portWrap = portInput.closest('.wfield');
        if (portWrap) portWrap.appendChild(portStatus);
        let portTimer: number | undefined;
        const checkPort = (): void => {
          window.clearTimeout(portTimer);
          const raw = state.publishPort.trim();
          if (!/^\d+$/.test(raw) || Number(raw) < 1025 || Number(raw) > 65535) {
            portStatus.textContent = '';
            return;
          }
          portTimer = window.setTimeout(() => {
            portStatus.textContent = 'Проверяю занятость порта…';
            void apiPost<{ port: number; busy: boolean }>('/api/tools/port-check', { port: Number(raw) }, 4000)
              .then((r) => {
                portStatus.textContent = r.busy
                  ? `Порт ${r.port} уже занят другим процессом — выберите другой порт.`
                  : `Порт ${r.port} свободен.`;
              })
              .catch(() => { portStatus.textContent = ''; });
          }, 600);
        };
        portInput.addEventListener('input', checkPort);
        checkPort();
      }
      body.appendChild(textField('Каталог Apache', 'apacheDir', {
        required: true,
        placeholder: 'C:\\1C_Bases\\AI\\tools\\apache_portable\\Apache24',
        browse: 'dir',
      }));
    }
    else if (state.ibSource === 'existing') {
      body.appendChild(textField('URL публикации', 'exPublishUrl', {
        placeholder: 'http://localhost:8080/base',
        hint: 'Необязательно: уже существующая веб-публикация базы — нужна для MCP-инструментов агента и статуса публикации в карточке.',
      }));
    }

    // Ручной ввод логина сбрасывает выбор из списка
    const userInput = fieldInputs.get('dbUser');
    if (userInput) {
      userInput.addEventListener('input', () => {
        sel.value = '';
        selNote.textContent = state.noUsers ? 'Информационная база без пользователей.' : 'Нужен пользователь с полными правами.';
      });
    }

    function applyNoUsers(): void {
      const disabled = state.noUsers;
      if (disabled) {
        // Логин и пароль очищаются — базе пользователи не нужны
        state.dbUser = '';
        state.dbPassword = '';
        sel.value = '';
      }
      const userInput = fieldInputs.get('dbUser');
      if (userInput) {
        userInput.disabled = disabled;
        userInput.value = state.dbUser;
      }
      const pwdInput = fieldInputs.get('dbPassword');
      if (pwdInput) {
        pwdInput.disabled = disabled;
        pwdInput.value = state.dbPassword;
      }
      sel.disabled = disabled;
      selNote.textContent = disabled
        ? 'Информационная база без пользователей — логин и пароль не требуются.'
        : 'Нужен пользователь с полными правами.';
    }
    const noUsersInput = body.querySelector<HTMLInputElement>('[data-ref="noUsers"] input');
    if (noUsersInput) noUsersInput.addEventListener('change', () => {
      state.noUsers = noUsersInput.checked;
      applyNoUsers();
      updateErrors();
    });
  }

  function renderStepFeatures(): void {
    const label = document.createElement('div');
    label.className = 'wfield-label';
    label.textContent = 'Дополнительные компоненты (можно включить позже)';
    body.appendChild(label);

    body.appendChild(checkboxField('Правила AI-агента (ai_rules_1c) — Git нужен только для обновления с GitHub, иначе из шаблона', 'rulesAi'));
    body.appendChild(checkboxField('BSL Analyzer — анализ кода 1С для AI', 'bslAnalyzer'));
    body.appendChild(checkboxField('Справочник платформы (mcp-bsl-platform-context) — требуется Java 17+', 'platformContext'));

    const previewLabel = document.createElement('div');
    previewLabel.className = 'wfield-label';
    previewLabel.style.marginTop = '16px';
    previewLabel.textContent = 'Манифест развертки';
    body.appendChild(previewLabel);

    const pre = document.createElement('pre');
    pre.className = 'wizard-preview';
    const manifest = {
      ...buildManifest(),
      platformPath: state.platformBinPath
        ? state.platformBinPath.replace(/[\\/]+bin[\\/]+1cv8\.exe$/i, '')
        : '',
      dbPassword: state.dbPassword ? '(введен, не сохраняется)' : '(не задан)',
    };
    pre.textContent = JSON.stringify(manifest, null, 2);
    body.appendChild(pre);
  }

  function buildManifest() {
    // Источник базы: .dt (файл или выгрузка из шаблона) либо 1Cv8.cf шаблона (D13);
    // существующая ИБ (D12) — дескриптор подключения без источника базы
    let dtPath = '';
    let templateCfPath = '';
    let existing: {
      kind: 'file' | 'server';
      path: string;
      srvr: string;
      ref: string;
      publishUrl: string;
      installMcpExt: boolean;
      publish: boolean;
    } | null = null;
    if (state.ibSource === 'existing') {
      existing = {
        kind: state.exKind,
        path: state.exKind === 'file' ? state.exPath.trim() : '',
        srvr: state.exKind === 'server' ? state.exSrvr.trim() : '',
        ref: state.exKind === 'server' ? state.exRef.trim() : '',
        publishUrl: state.exPublishUrl.trim(),
        installMcpExt: state.exInstallMcp,
        // Файловая ИБ публикуется всегда (как при развертке новой базы);
        // серверную публикует администратор сервера
        publish: state.exKind === 'file',
      };
    } else if (state.ibSource === 'dt') {
      dtPath = state.dtPath;
    } else if (state.templatePath && state.templateSourceFile) {
      if (/\.dt$/i.test(state.templateSourceFile)) {
        dtPath = `${state.templatePath}\\${state.templateSourceFile}`;
      } else if (state.templateSourceFile.toLowerCase() === '1cv8.cf') {
        templateCfPath = `${state.templatePath}\\1Cv8.cf`;
      }
    }
    const needApache = !(state.ibSource === 'existing' && state.exKind === 'server');
    return {
      name: state.name,
      projectDir: state.projectDir,
      templateDir: state.templateDir,
      ibSource: state.ibSource,
      dtPath,
      templateCfPath,
      ...(existing ? { existing } : {}),
      platformVersion: state.platformVersion,
      platformBinPath: state.platformBinPath,
      platformPath: state.platformBinPath
        ? state.platformBinPath.replace(/[\\/]+bin[\\/]+1cv8\.exe$/i, '')
        : '',
      ibcmdPath: state.ibcmdPath,
      dbUser: state.dbUser,
      // Пароль обязателен в манифесте: без него mcp-1c/Конфигуратор получают
      // пустой пароль и падают с «Пользователь ИБ не идентифицирован»
      // (баг 2026-11-13). Ограничение D7: пароль лежит в manifest.json
      // прогона открытым текстом до внедрения DPAPI.
      dbPassword: state.dbPassword,
      prefix: state.prefix,
      publishPort: needApache ? Number(state.publishPort) : 0,
      apacheDir: needApache ? state.apacheDir : '',
      allowNonEmptyProjectDir: dirAction === 'overwrite',
      skipProjectStep: dirAction === 'skip',
      features: {
        rulesAi: state.rulesAi,
        bslAnalyzer: state.bslAnalyzer,
        platformContext: state.platformContext,
      },
      noUsers: state.noUsers,
    };
  }

  function renderMonitor(): void {
    if (!done) return;
    stopPoll();
    body.replaceChildren();
    const box = document.createElement('div');
    box.className = 'wizard-done';
    const h = document.createElement('h3');
    h.textContent = 'Выполняется развертка';
    box.appendChild(h);

    const monitorWrap = document.createElement('div');
    monitorWrap.className = 'monitor-steps';
    box.appendChild(monitorWrap);

    const curLine = document.createElement('div');
    curLine.className = 'wfield-hint';
    box.appendChild(curLine);

    const errBox = document.createElement('div');
    errBox.className = 'wizard-errors';
    box.appendChild(errBox);

    const doneWrap = document.createElement('div');
    box.appendChild(doneWrap);

    body.appendChild(box);

    // Список шагов runner (id должны совпадать с runner.ps1; 04-ib-connect
    // удален 2026-11-13 — существующая ИБ подключается без rac-проверки)
    const STEP_LIST: [string, string][] = [
      ['00-validate', 'Проверка манифеста'],
      ['01-platform', 'Платформа и ibcmd'],
      ['02-project', 'Создание проекта и копирование эталона'],
      ['03-config', 'Конфигурация .dev.env / env.json'],
      ['04-ib-create', 'Создание ИБ (источник базы)'],
      ['05-locks', 'Блокировки / занятость базы'],
      ['06-mcp-ext', 'Установка расширения MCP_HTTPService'],
      ['07-cf-dump', 'Выгрузка конфигурации (src/cf)'],
      ['08-cfe-dump', 'Выгрузка расширений (src/cfe)'],
      ['09-publish', 'Публикация (Apache)'],
      ['10-rules', 'Правила AI-агента (ai_rules_1c)'],
      ['11-bsl-analyzer', 'bsl-analyzer'],
      ['12-platform-context', 'Справочник платформы'],
      ['13-mcp-config', 'MCP-конфиг проекта'],
      // Ревью 2.6: регистрация в реестре стала шагом 14-registry (best-effort)
      ['14-registry', 'Регистрация в реестре проектов'],
    ];

    function renderRows(latest: Record<string, { phase: string; detail: string }>): void {
      monitorWrap.replaceChildren();
      for (const [id, title] of STEP_LIST) {
        const st = latest[id]?.phase ?? 'pending';
        const row = document.createElement('div');
        row.className = 'monitor-step ' + st;
        const dot = document.createElement('span');
        dot.className = 'monitor-dot';
        // Текущий шаг — вращающийся кружок (как спиннер удаления проекта)
        if (st === 'start') {
          dot.classList.add('monitor-dot-running');
        } else {
          dot.textContent = st === 'success' ? '✓' : st === 'error' ? '✕' : '·';
        }
        const label = document.createElement('span');
        label.textContent = st === 'success'
          ? title
          : latest[id]?.detail
            ? `${title} — ${latest[id].detail}`
            : title;
        row.appendChild(dot);
        row.appendChild(label);
        monitorWrap.appendChild(row);
      }
    }

  function renderFinal(status: 'success' | 'error', detail = ''): void {
    if (doneWrap.childElementCount > 0) return;
    const sep = document.createElement('hr');
    sep.className = 'monitor-sep';
    doneWrap.appendChild(sep);
    const msg = document.createElement('p');
    if (status === 'success') {
      msg.textContent = 'Развертка выполнена полностью. Откройте папку проекта в VS Code (полный перезапуск VS Code — для MCP-серверов).';
    } else {
      msg.textContent = 'Развертка прервана с ошибкой — подробности выше и в журнале прогона.';
    }
    doneWrap.appendChild(msg);
    if (detail) {
      const d = document.createElement('p');
      d.textContent = detail;
      doneWrap.appendChild(d);
    }
    const btn = document.createElement('button');
    btn.className = 'wbtn wbtn-primary';
    btn.type = 'button';
    btn.textContent = '← На рабочий стол';
    btn.addEventListener('click', () => navigate('desktop'));
    doneWrap.appendChild(btn);
  }

    async function poll(): Promise<void> {
      if (!done) return;
      if (!page.isConnected) { stopPoll(); return; }
      try {
        const s = await apiGet<DeployStatusResult>(`/api/deploy/status?runId=${encodeURIComponent(done.runId)}`);
        pollFailures = 0;
        if (errBox.dataset.lost) {
          delete errBox.dataset.lost;
          errBox.textContent = '';
        }
        const latest: Record<string, { phase: string; detail: string }> = {};
        for (const e of s.events) latest[e.step] = { phase: e.phase, detail: e.detail };
        renderRows(latest);
        curLine.textContent = s.currentStep
          ? `Текущий шаг: ${s.currentStep} — ${latest[s.currentStep]?.detail ?? ''}`.trimEnd()
          : '';
        if (s.status === 'success') {
          stopPoll();
          h.textContent = 'Развертка выполнена';
          let duration = '';
          const startMs = Date.parse(s.startedAt);
          const endMs = Date.parse(s.finishedAt);
          if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
            const totalSec = Math.round((endMs - startMs) / 1000);
            const min = Math.floor(totalSec / 60);
            const sec = totalSec % 60;
            duration = `Общее время развертки: ${min} мин ${sec} с.`;
          }
          renderFinal('success', duration);
        } else if (s.status === 'error') {
          stopPoll();
          h.textContent = 'Развертка прервана';
          errBox.textContent = s.error || 'Ошибка выполнения';
          renderFinal('error', s.error || '');
        }
      } catch {
        // Ревью 2.4: молчаливый вечный спиннер при потере бэкенда — после
        // нескольких неудач показываем понятную плашку, прогон продолжается
        pollFailures++;
        if (pollFailures >= 4) {
          errBox.dataset.lost = '1';
          errBox.textContent =
            `Связь с приложением потеряна (проверок не прошло: ${pollFailures}). ` +
            `Сам прогон продолжается — каталог прогона: ${done?.runDir ?? ''}. ` +
            'После восстановления связи монитор обновится сам.';
        }
      }
    }

    pollTimer = window.setInterval(() => void poll(), 1500);
    void poll();
  }

  // ---------- навигация по шагам ----------

  function goPrev(): void {
    // С первого шага — назад к выбору источника ИБ на рабочем столе
    if (step === 0) {
      navigate('desktop');
      return;
    }
    step -= 1;
    renderStep();
  }

  function goNext(): void {
    const invalid = fieldChecks.some((f) => f.check() !== null);
    if (invalid) return;
    if (step < STEP_TITLES.length - 1) {
      step += 1;
      renderStep();
      return;
    }
    void deploy();
  }

  /** Диалог «папка проекта не пуста»: перезаписать / пропустить шаг / отменить. */
  function showProjectDirAsk(projectDir: string): void {
    const overlay = document.createElement('div');
    overlay.className = 'deploy-ask-overlay';
    const card = document.createElement('div');
    card.className = 'deploy-ask-card';
    const h = document.createElement('h3');
    h.textContent = 'Папка проекта не пуста';
    card.appendChild(h);
    const path = document.createElement('p');
    path.className = 'deploy-ask-path';
    path.textContent = projectDir;
    card.appendChild(path);
    const ask = document.createElement('p');
    ask.className = 'wfield-hint';
    ask.textContent = 'Что сделать с существующей папкой?';
    card.appendChild(ask);

    const pick = document.createElement('div');
    pick.className = 'wpick';
    const options: { title: string; note: string; action: 'overwrite' | 'skip' }[] = [
      {
        title: 'Перезаписать все файлы',
        note: 'Эталон (env.json, .kilo, tools/mcp-1c и структура каталогов) будет скопирован поверх существующих файлов',
        action: 'overwrite',
      },
      {
        title: 'Пропустить шаг создания проекта',
        note: 'Папка останется как есть — выполнятся конфигурация (.dev.env / env.json), ИБ, дампы и остальные шаги',
        action: 'skip',
      },
    ];
    for (const o of options) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'wpick-btn';
      const title = document.createElement('span');
      title.className = 'wpick-title';
      title.textContent = o.title;
      const note = document.createElement('span');
      note.className = 'wpick-note';
      note.textContent = o.note;
      btn.appendChild(title);
      btn.appendChild(note);
      btn.addEventListener('click', () => {
        overlay.remove();
        dirAction = o.action;
        void deploy();
      });
      pick.appendChild(btn);
    }
    card.appendChild(pick);

    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'wbtn deploy-ask-cancel';
    cancel.textContent = 'Отменить развертку';
    cancel.addEventListener('click', () => {
      overlay.remove();
      dirAction = 'ask';
      deploying = false;
      deployErrors = [];
      deployErrorsEl.textContent = '';
      updateFooter();
    });
    card.appendChild(cancel);

    overlay.appendChild(card);
    document.body.appendChild(overlay);
  }

  async function deploy(): Promise<void> {
    deploying = true;
    deployErrors = [];
    updateFooter();
    try {
      done = await apiPost<DeployResult>('/api/deploy', buildManifest());
      // Ревью 2.12: сброс черновика после успешного старта — иначе повторный
      // заход по хэшу #/new-project открывал мастер со старым выбором источника
      resetDeployDraft();
      // Ревью 2.4/4.1: последний прогон — для «вернуться к монитору» и истории
      try {
        localStorage.setItem('cabinet_lastRun', JSON.stringify({
          runId: done.runId,
          runDir: done.runDir,
          name: state.name,
          startedAt: new Date().toISOString(),
        }));
      } catch { /* localStorage недоступен — не критично */ }
      showToast('Развертка создана');
    } catch (err) {
      const data = (err as { data?: { code?: string; errors?: string[]; projectDir?: string } }).data;
      if (data?.code === 'projectDirNotEmpty') {
        deploying = false;
        showProjectDirAsk(data.projectDir ?? state.projectDir);
        return;
      }
      deployErrors = data?.errors ?? ['Не удалось связаться с бэкендом — запустите приложение кабинета'];
    }
    deploying = false;
    renderStep();
    if (deployErrors.length > 0) {
      deployErrorsEl.textContent = deployErrors.join(' · ');
    }
  }

  prevBtn.addEventListener('click', goPrev);
  nextBtn.addEventListener('click', goNext);
  renderStep();
}
