/**
 * Выбор способа развертки — содержимое вкладки «Добавить новый проект»
 * (рабочий стол). Два экрана (структура 2026-11-12):
 * 1) три кнопки: «Файл выгрузки .dt» | «Из шаблона конфигурации»
 *    | «Добавить проект к уже существующей ИБ»;
 * 2) после нажатия кнопки — поля и команды выбранного способа
 *    (кнопка «← Выбрать другой источник» возвращает к выбору).
 * По «Следующий шаг» выбор сохраняется в deployDraft и открывается мастер
 * (src/pages/newProject.ts).
 */
import {
  apiGet,
  apiPost,
  type TemplateInfo,
  type TemplateInstallResult,
  type TemplatesResult,
  type ToolBrowseResult,
} from '../api/client';
import { deployDraft, type DeployIbSource } from '../lib/deployDraft';
import { showToast } from './toast';

/** Значок папки для кнопки проводника (статический SVG). */
const FOLDER_SVG =
  '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path></svg>';

/** Кэш списка шаблонов: переживает переключение вкладок рабочего стола. */
interface TemplateCache {
  root: string;
  templates: TemplateInfo[];
  loaded: boolean;
}

let cache: TemplateCache = { root: '', templates: [], loaded: false };

/**
 * Подсказка под деревом шаблонов. Без абсолютных путей: фактический каталог
 * шаблонов из настроек показывается отдельной строкой статуса после загрузки.
 */
const TPL_HINT_DEFAULT =
  'Шаблоны сканирует приложение кабинета: каталог шаблонов из настроек. Скачивание с releases.1c.ru — вручную; здесь — установка скачанного zip.';

export function renderIbSourcePicker(root: HTMLElement, onNext: () => void): void {
  // Выбранный способ развертки: '' — показываются три кнопки выбора.
  // Локальное состояние: при каждом открытии вкладки — снова выбор способа.
  let picked: DeployIbSource | '' = '';
  let ibSource: DeployIbSource = deployDraft.ibSource;
  let dtPath = deployDraft.dtPath;
  let templatePath = deployDraft.templatePath;
  let templateSourceFile = deployDraft.templateSourceFile;
  let installingZip = false;
  // true — дерево показывает шаблоны из папки, указанной пользователем вручную
  let manualActive = false;
  // Дескриптор существующей ИБ (D12); публикация файловой ИБ выполняется всегда
  let exKind = deployDraft.existing.kind;
  let exPath = deployDraft.existing.path;
  let exSrvr = deployDraft.existing.srvr;
  let exRef = deployDraft.existing.ref;
  let exPublishUrl = deployDraft.existing.publishUrl;
  let exInstallMcp = deployDraft.existing.installMcpExt;

  // ---------- экран 1: выбор способа развертки ----------

  const pickWrap = document.createElement('div');
  pickWrap.className = 'wpick';
  const pickModes: { value: DeployIbSource; title: string; note: string }[] = [
    {
      value: 'dt',
      title: 'Файл выгрузки .dt',
      note: 'Развернуть проект из готовой выгрузки информационной базы',
    },
    {
      value: 'template',
      title: 'Из шаблона конфигурации',
      note: 'Установленный шаблон типовой конфигурации: демо-выгрузка или чистая база из 1Cv8.cf',
    },
    {
      value: 'existing',
      title: 'Добавить проект к уже существующей ИБ',
      note: 'Подключить готовую файловую или серверную базу к AI-разработке',
    },
  ];
  for (const mode of pickModes) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'wpick-btn';
    const title = document.createElement('span');
    title.className = 'wpick-title';
    title.textContent = mode.title;
    const note = document.createElement('span');
    note.className = 'wpick-note';
    note.textContent = mode.note;
    btn.appendChild(title);
    btn.appendChild(note);
    btn.addEventListener('click', () => {
      if (picked === mode.value) return;
      picked = mode.value;
      ibSource = mode.value;
      syncDraft();
      applyVisibility();
      refresh();
    });
    pickWrap.appendChild(btn);
  }
  root.appendChild(pickWrap);

  // ---------- вариант а): файл выгрузки .dt ----------

  const dtWrap = document.createElement('div');
  dtWrap.className = 'wfield';
  const dtLabel = document.createElement('label');
  dtLabel.className = 'wfield-label';
  const dtSpan = document.createElement('span');
  dtSpan.textContent = 'Файл выгрузки .dt *';
  dtLabel.appendChild(dtSpan);
  const dtRow = document.createElement('div');
  dtRow.className = 'wfield-input-row';
  const dtInput = document.createElement('input');
  dtInput.type = 'text';
  dtInput.className = 'wfield-input';
  dtInput.placeholder = 'C:\\dumps\\МойПроект.dt';
  dtInput.spellcheck = false;
  dtInput.autocomplete = 'off';
  dtInput.value = dtPath;
  const dtBrowse = document.createElement('button');
  dtBrowse.type = 'button';
  dtBrowse.className = 'wfield-browse';
  dtBrowse.title = 'Выбрать файл (.dt)';
  dtBrowse.setAttribute('aria-label', 'Выбрать файл выгрузки .dt');
  dtBrowse.innerHTML = FOLDER_SVG;
  dtBrowse.addEventListener('click', () => {
    if (dtBrowse.disabled) return;
    dtBrowse.disabled = true;
    void apiPost<ToolBrowseResult>('/api/tools/browse', { kind: 'file', filter: 'dt', defaultPath: dtPath }, 150000)
      .then((r) => {
        if (r.found && r.path) {
          dtPath = r.path;
          dtInput.value = r.path;
          syncDraft();
          refresh();
          showToast(`Выбрано: ${r.path}`);
        }
      })
      .catch(() => showToast('Проводник недоступен — запустите приложение кабинета', 'warn'))
      .finally(() => { dtBrowse.disabled = false; });
  });
  dtRow.appendChild(dtInput);
  dtRow.appendChild(dtBrowse);
  dtLabel.appendChild(dtRow);
  dtWrap.appendChild(dtLabel);
  const dtHint = document.createElement('div');
  dtHint.className = 'wfield-hint';
  dtHint.textContent = 'Существующая выгрузка информационной базы.';
  dtWrap.appendChild(dtHint);
  const dtError = document.createElement('div');
  dtError.className = 'wfield-error';
  dtWrap.appendChild(dtError);
  dtInput.addEventListener('input', () => {
    dtPath = dtInput.value;
    syncDraft();
    refresh();
  });
  root.appendChild(dtWrap);

  // ---------- вариант б): шаблон конфигурации ----------

  const tplWrap = document.createElement('div');
  tplWrap.className = 'wfield';
  const tplLabel = document.createElement('div');
  tplLabel.className = 'wfield-label';
  tplLabel.textContent = 'Установленный шаблон конфигурации *';
  tplWrap.appendChild(tplLabel);

  const tree = document.createElement('div');
  tree.className = 'wtree';
  tplWrap.appendChild(tree);

  const status = document.createElement('div');
  status.className = 'wfield-hint';
  tplWrap.appendChild(status);

  const tplError = document.createElement('div');
  tplError.className = 'wfield-error';
  tplWrap.appendChild(tplError);
  root.appendChild(tplWrap);

  const buttonsRow = document.createElement('div');
  buttonsRow.className = 'wtemplate-actions';
  const installBtn = document.createElement('button');
  installBtn.className = 'wbtn';
  installBtn.type = 'button';
  installBtn.textContent = installingZip ? 'Установка…' : 'Установить из zip архива, скачанного с releases.1c.ru…';
  installBtn.disabled = installingZip;
  installBtn.addEventListener('click', () => {
    if (installBtn.disabled) return;
    void apiPost<ToolBrowseResult>('/api/tools/browse', { kind: 'file', filter: 'zip', defaultPath: '' }, 150000)
      .then(async (r) => {
        if (!r.found || !r.path) return;
        installingZip = true;
        installBtn.disabled = true;
        installBtn.textContent = 'Установка…';
        try {
          // До 7 минут: распаковка архива + тихая установка setup.exe (до 150 с)
          const res = await apiPost<TemplateInstallResult>('/api/templates/install', { zipPath: r.path }, 420000);
          if (res.installer) {
            // Тихая установка не сработала — открыт установщик в обычном окне
            showToast(
              res.message ?? 'Установщик шаблона открыт — укажите в нем путь каталога шаблонов, после установки нажмите «Обновить список»',
              'warn',
              12000,
            );
          } else {
            showToast(`Шаблон установлен: ${res.installed.join(', ')}`);
            await loadTemplates(true);
            renderTemplates();
          }
        } catch (err) {
          const data = (err as { data?: { error?: string } }).data;
          showToast(data?.error ?? 'Не удалось установить шаблон из архива', 'warn');
        } finally {
          installingZip = false;
          installBtn.disabled = false;
          installBtn.textContent = 'Установить из zip архива, скачанного с releases.1c.ru…';
        }
      })
      .catch(() => showToast('Проводник недоступен — запустите приложение кабинета', 'warn'));
  });
  const manualBtn = document.createElement('button');
  manualBtn.className = 'wbtn';
  manualBtn.type = 'button';
  manualBtn.title = 'Показать шаблоны из произвольной папки — если шаблон установлен не в каталог шаблонов из настроек';
  manualBtn.textContent = 'Указать папку с шаблоном…';
  manualBtn.addEventListener('click', () => {
    if (manualBtn.disabled) return;
    manualBtn.disabled = true;
    void apiPost<ToolBrowseResult>('/api/tools/browse', { kind: 'dir', filter: '', defaultPath: cache.root }, 150000)
      .then(async (r) => {
        if (!r.found || !r.path) return;
        try {
          const res = await apiGet<TemplatesResult>(`/api/templates?dir=${encodeURIComponent(r.path)}`);
          cache = { root: res.root, templates: res.templates, loaded: true };
          manualActive = true;
          renderTemplates();
          showToast(
            res.templates.length > 0 ? `Найдено шаблонов: ${res.templates.length}` : 'В указанной папке шаблонов не найдено',
            res.templates.length > 0 ? 'ok' : 'warn',
          );
        } catch (err) {
          const data = (err as { data?: { error?: string } }).data;
          showToast(data?.error ?? 'Не удалось просканировать папку', 'warn');
        }
      })
      .catch(() => showToast('Проводник недоступен — запустите приложение кабинета', 'warn'))
      .finally(() => { manualBtn.disabled = false; });
  });
  const refreshBtn = document.createElement('button');
  refreshBtn.className = 'wbtn';
  refreshBtn.type = 'button';
  refreshBtn.textContent = 'Обновить список';
  refreshBtn.addEventListener('click', () => {
    void loadTemplates(true).then(renderTemplates);
  });
  buttonsRow.appendChild(installBtn);
  buttonsRow.appendChild(manualBtn);
  buttonsRow.appendChild(refreshBtn);
  root.appendChild(buttonsRow);

  const tplHint = document.createElement('div');
  tplHint.className = 'wfield-hint';
  tplHint.textContent = TPL_HINT_DEFAULT;
  root.appendChild(tplHint);

  // Источник базы из шаблона — появляется после выбора шаблона в дереве
  const sourceWrap = document.createElement('div');
  sourceWrap.className = 'wfield';
  const sourceLabel = document.createElement('label');
  sourceLabel.className = 'wfield-label';
  const sourceSpan = document.createElement('span');
  sourceSpan.textContent = 'Источник базы из шаблона *';
  sourceLabel.appendChild(sourceSpan);
  const sourceSel = document.createElement('select');
  sourceSel.className = 'wfield-input';
  sourceLabel.appendChild(sourceSel);
  sourceWrap.appendChild(sourceLabel);
  const sourceHint = document.createElement('div');
  sourceHint.className = 'wfield-hint';
  sourceHint.textContent = 'По умолчанию — выгрузка с демо-данными (база с данными для тестирования). «Только конфигурация (1Cv8.cf)» — абсолютно пустая база, без данных.';
  sourceWrap.appendChild(sourceHint);
  sourceSel.addEventListener('change', () => {
    templateSourceFile = sourceSel.value;
    syncDraft();
    refresh();
  });
  root.appendChild(sourceWrap);

  // ---------- вариант в): существующая ИБ (D12) ----------

  const exWrap = document.createElement('div');
  exWrap.className = 'wfield';

  const exKindLabel = document.createElement('div');
  exKindLabel.className = 'wfield-label';
  exKindLabel.textContent = 'Тип существующей базы *';
  exWrap.appendChild(exKindLabel);
  const exKindToggle = document.createElement('div');
  exKindToggle.className = 'wsource-toggle';
  for (const k of [
    { value: 'file' as const, label: 'Файловая (каталог с 1Cv8.1CD)' },
    { value: 'server' as const, label: 'Серверная (кластер 1С)' },
  ]) {
    const item = document.createElement('label');
    item.className = 'wsource-item';
    const radio = document.createElement('input');
    radio.type = 'radio';
    radio.name = 'ex-ib-kind';
    radio.checked = exKind === k.value;
    const text = document.createElement('span');
    text.textContent = k.label;
    item.appendChild(radio);
    item.appendChild(text);
    radio.addEventListener('change', () => {
      if (exKind === k.value) return;
      exKind = k.value;
      syncDraft();
      applyVisibility();
      refresh();
    });
    exKindToggle.appendChild(item);
  }
  exWrap.appendChild(exKindToggle);

  /** Текстовое поле формы существующей ИБ (структура как у поля .dt). */
  function exTextField(
    labelText: string,
    placeholder: string,
    hint: string,
    get: () => string,
    set: (v: string) => void,
    browseDir = false,
  ): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = 'wfield';
    const label = document.createElement('label');
    label.className = 'wfield-label';
    const span = document.createElement('span');
    span.textContent = labelText;
    label.appendChild(span);
    const row = document.createElement('div');
    row.className = 'wfield-input-row';
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'wfield-input';
    input.placeholder = placeholder;
    input.spellcheck = false;
    input.autocomplete = 'off';
    input.value = get();
    input.addEventListener('input', () => {
      set(input.value);
      syncDraft();
      refresh();
    });
    row.appendChild(input);
    if (browseDir) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'wfield-browse';
      btn.title = 'Выбрать папку';
      btn.setAttribute('aria-label', `Выбрать: ${labelText}`);
      btn.innerHTML = FOLDER_SVG;
      btn.addEventListener('click', () => {
        if (btn.disabled) return;
        btn.disabled = true;
        void apiPost<ToolBrowseResult>('/api/tools/browse', { kind: 'dir', filter: '', defaultPath: get() }, 150000)
          .then((r) => {
            if (r.found && r.path) {
              set(r.path);
              input.value = r.path;
              syncDraft();
              refresh();
              showToast(`Выбрано: ${r.path}`);
            }
          })
          .catch(() => showToast('Проводник недоступен — запустите приложение кабинета', 'warn'))
          .finally(() => { btn.disabled = false; });
      });
      row.appendChild(btn);
    }
    label.appendChild(row);
    wrap.appendChild(label);
    const hintEl = document.createElement('div');
    hintEl.className = 'wfield-hint';
    hintEl.textContent = hint;
    wrap.appendChild(hintEl);
    return wrap;
  }

  /** Чекбокс формы существующей ИБ. */
  function exCheckbox(labelText: string, get: () => boolean, set: (v: boolean) => void): HTMLElement {
    const wrap = document.createElement('label');
    wrap.className = 'wcheck';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = get();
    const text = document.createElement('span');
    text.textContent = labelText;
    wrap.appendChild(input);
    wrap.appendChild(text);
    input.addEventListener('change', () => {
      set(input.checked);
      syncDraft();
      refresh();
    });
    return wrap;
  }

  const exPathWrap = exTextField(
    'Каталог файловой ИБ *',
    'C:\\1C_Bases\\InfoBase7',
    'Существующий каталог базы, в котором лежит файл 1Cv8.1CD. Сам каталог не изменяется.',
    () => exPath,
    (v) => { exPath = v; },
    true,
  );
  const exSrvrWrap = exTextField(
    'Сервер (кластер) *',
    'localhost',
    'Адрес сервера 1С:Предприятия. Порт агента, если не стандартный (1540), — через двоеточие: host:1641.',
    () => exSrvr,
    (v) => { exSrvr = v; },
  );
  const exRefWrap = exTextField(
    'Имя базы в кластере *',
    'infobase1',
    'Имя информационной базы, как оно задано в кластере серверов.',
    () => exRef,
    (v) => { exRef = v; },
  );
  const exPubWrap = exTextField(
    'URL публикации',
    'http://localhost:8080/base',
    'Необязательно: адрес уже существующей веб-публикации базы — нужен для MCP-инструментов агента и статуса публикации в карточке.',
    () => exPublishUrl,
    (v) => { exPublishUrl = v; },
  );
  const exMcpCheck = exCheckbox(
    'Установить расширение MCP_HTTPService в эту базу (для агента; изменяет конфигурацию расширений)',
    () => exInstallMcp,
    (v) => { exInstallMcp = v; },
  );
  exWrap.appendChild(exPathWrap);
  exWrap.appendChild(exSrvrWrap);
  exWrap.appendChild(exRefWrap);
  exWrap.appendChild(exPubWrap);
  exWrap.appendChild(exMcpCheck);
  const exHint = document.createElement('div');
  exHint.className = 'wfield-hint';
  exHint.textContent =
    'Существующая база не изменяется и не создается заново: кабинет подключится к ней, выгрузит исходники конфигурации и расширений (src/cf, src/cfe) и настроит проект для AI-разработки. ' +
    'Файловая база публикуется в portable Apache всегда (порт и каталог задаются в мастере); для серверной базы публикацию и управление сеансами выполняет администратор сервера, ' +
    'занятость базы проверяется мягко (без завершения сеансов).';
  exWrap.appendChild(exHint);
  const exError = document.createElement('div');
  exError.className = 'wfield-error';
  exWrap.appendChild(exError);
  root.appendChild(exWrap);

  // ---------- подвал: возврат к выбору способа и «Следующий шаг» ----------

  const backBtn = document.createElement('button');
  backBtn.className = 'wbtn wsource-back';
  backBtn.type = 'button';
  backBtn.textContent = '← Выбрать другой источник';
  backBtn.addEventListener('click', () => {
    if (!picked) return;
    picked = '';
    applyVisibility();
  });
  root.appendChild(backBtn);

  const nextBtn = document.createElement('button');
  nextBtn.className = 'accent-btn wsource-next';
  nextBtn.type = 'button';
  nextBtn.textContent = 'Следующий шаг →';
  nextBtn.addEventListener('click', () => {
    if (nextBtn.disabled) return;
    syncDraft();
    deployDraft.ready = true;
    onNext();
  });
  root.appendChild(nextBtn);

  // ---------- логика ----------

  /** Подсказка под кнопками шаблонов: путь каталога показывает статус после загрузки. */
  function tplHintText(): string {
    return manualActive
      ? 'Показаны шаблоны из указанной вручную папки. «Обновить список» вернет каталог шаблонов из настроек.'
      : TPL_HINT_DEFAULT;
  }

  function syncDraft(): void {
    deployDraft.ibSource = ibSource;
    deployDraft.dtPath = dtPath;
    deployDraft.templatePath = templatePath;
    deployDraft.templateSourceFile = templateSourceFile;
    deployDraft.existing = {
      kind: exKind,
      path: exPath,
      srvr: exSrvr,
      ref: exRef,
      publishUrl: exPublishUrl,
      installMcpExt: exInstallMcp,
    };
  }

  function applyVisibility(): void {
    // Видимость форм определяется только picked: «Выбрать другой источник»
    // сбрасывает picked='' и гарантированно прячет все поля способа
    const template = picked === 'template';
    const existing = picked === 'existing';
    pickWrap.style.display = picked ? 'none' : '';
    backBtn.style.display = picked ? '' : 'none';
    nextBtn.style.display = picked ? '' : 'none';
    dtWrap.style.display = picked === 'dt' ? '' : 'none';
    tplWrap.style.display = template ? '' : 'none';
    buttonsRow.style.display = template ? '' : 'none';
    tplHint.style.display = template ? '' : 'none';
    const sourceVisible = template && Boolean(templatePath);
    sourceWrap.style.display = sourceVisible ? '' : 'none';
    if (template) {
      // Дерево — часть DOM этого открытия вкладки: рисуем при каждом выборе
      if (cache.loaded) afterTemplatesLoaded();
      else void loadTemplates().then(afterTemplatesLoaded);
    }
    exWrap.style.display = existing ? '' : 'none';
    if (existing) {
      const server = exKind === 'server';
      exPathWrap.style.display = server ? 'none' : '';
      exSrvrWrap.style.display = server ? '' : 'none';
      exRefWrap.style.display = server ? '' : 'none';
      // Файловая ИБ публикуется всегда (как при развертке новой базы) — поле
      // URL публикации нужно только серверной (публикацию делает админ сервера)
      exPubWrap.style.display = server ? '' : 'none';
      exMcpCheck.style.display = '';
    }
  }

  /** После загрузки реестра шаблонов: отрисовать дерево и восстановить выбор. */
  function afterTemplatesLoaded(): void {
    renderTemplates();
    const selected = cache.templates.find((t) => t.dir === templatePath);
    if (selected) fillSourceSelect(selected);
  }

  function refresh(): void {
    const dtErr = picked === 'dt' && !dtPath.trim() ? 'Выберите файл выгрузки .dt' : '';
    const tplErr = picked === 'template' && !templatePath ? 'Выберите шаблон конфигурации в дереве' : '';
    const srcErr = picked === 'template' && templatePath && !templateSourceFile ? 'Выберите источник базы из шаблона' : '';
    const exErrs: string[] = [];
    if (picked === 'existing') {
      if (exKind === 'file') {
        if (!exPath.trim()) exErrs.push('Укажите каталог файловой ИБ');
      } else {
        if (!exSrvr.trim()) exErrs.push('Укажите адрес сервера (кластера)');
        if (!exRef.trim()) exErrs.push('Укажите имя базы в кластере');
        if (exPublishUrl.trim() && !/^https?:\/\//i.test(exPublishUrl.trim())) {
          exErrs.push('URL публикации должен начинаться с http:// или https://');
        }
      }
    }
    const exErr = exErrs.join(' · ');
    dtError.textContent = dtErr;
    tplError.textContent = tplErr || srcErr;
    exError.textContent = exErr;
    nextBtn.disabled = Boolean(dtErr || tplErr || srcErr || exErr);
    const sourceVisible = picked === 'template' && Boolean(templatePath);
    sourceWrap.style.display = sourceVisible ? '' : 'none';
  }

  async function loadTemplates(force = false): Promise<void> {
    if (!force && cache.loaded) return;
    status.textContent = 'Загрузка шаблонов…';
    try {
      const r = await apiGet<TemplatesResult>('/api/templates');
      cache = { root: r.root, templates: r.templates, loaded: true };
      manualActive = false;
      status.textContent = '';
    } catch {
      cache = { root: '', templates: [], loaded: false };
      manualActive = false;
      status.textContent = 'Не удалось получить список шаблонов — запустите приложение кабинета';
    }
  }

  function renderTemplates(): void {
    tplHint.textContent = tplHintText();
    tree.replaceChildren();
    if (!cache.loaded) {
      if (!status.textContent) status.textContent = 'Шаблоны не загружены';
      return;
    }
    if (cache.templates.length === 0) {
      status.textContent = cache.root
        ? `В каталоге шаблонов не найдено установленных шаблонов: ${cache.root}`
        : 'Каталог шаблонов не задан — укажите его в настройках кабинета (Каталог шаблонов конфигураций)';
      return;
    }
    status.textContent = cache.root ? `Каталог шаблонов: ${cache.root}` : '';
    // Дерево: поставщик → конфигурация → версии (листья с выбором)
    const vendors = new Map<string, Map<string, TemplateInfo[]>>();
    for (const t of cache.templates) {
      const names = vendors.get(t.vendor) ?? new Map<string, TemplateInfo[]>();
      const versions = names.get(t.name) ?? [];
      versions.push(t);
      names.set(t.name, versions);
      vendors.set(t.vendor, names);
    }
    for (const [vendor, names] of vendors) {
      const vendorChildren = document.createElement('div');
      vendorChildren.className = 'wtree-children';
      for (const [name, versions] of names) {
        const nameChildren = document.createElement('div');
        nameChildren.className = 'wtree-children';
        for (const t of versions) nameChildren.appendChild(leafNode(t));
        vendorChildren.appendChild(branchNode(name, nameChildren, 'name'));
      }
      tree.appendChild(branchNode(vendor, vendorChildren, 'vendor'));
    }
  }

  /** Ветка дерева: строка с кареткой + свернутый контейнер дочерних узлов. */
  function branchNode(labelText: string, children: HTMLElement, level: 'vendor' | 'name'): HTMLElement {
    const node = document.createElement('div');
    node.className = `wtree-node wtree-branch-${level}`;
    const row = document.createElement('div');
    row.className = `wtree-row wtree-${level}`;
    const caret = document.createElement('span');
    caret.className = 'wtree-caret';
    caret.textContent = '▾';
    const label = document.createElement('span');
    label.textContent = labelText;
    row.appendChild(caret);
    row.appendChild(label);
    row.addEventListener('click', () => {
      const hidden = children.classList.toggle('wtree-collapsed');
      caret.textContent = hidden ? '▸' : '▾';
    });
    node.appendChild(row);
    node.appendChild(children);
    return node;
  }

  /** Лист дерева — версия шаблона с радио-выбором. */
  function leafNode(t: TemplateInfo): HTMLElement {
    const item = document.createElement('label');
    item.className = 'wtree-leaf';
    const radio = document.createElement('input');
    radio.type = 'radio';
    radio.name = 'wtree-template';
    radio.checked = templatePath === t.dir;
    const text = document.createElement('span');
    const strong = document.createElement('strong');
    strong.textContent = t.version;
    text.appendChild(strong);
    const mono = document.createElement('div');
    mono.className = 'wplatform-path';
    const parts: string[] = [];
    if (t.cfPath) parts.push('конфигурация (1Cv8.cf)');
    for (const s of t.sources) parts.push(s.demo ? `демо-выгрузка (${s.file})` : `выгрузка (${s.file})`);
    mono.textContent = parts.join(' · ') || t.dir;
    text.appendChild(mono);
    item.appendChild(radio);
    item.appendChild(text);
    radio.addEventListener('change', () => {
      templatePath = t.dir;
      // Источник по умолчанию — выгрузка с демо-данными (для тестирования),
      // иначе любая .dt; «только конфигурация» (cf, пустая база) — не дефолт
      const preferred = t.sources.find((s) => s.demo) ?? t.sources[0] ?? (t.cfPath ? { file: '1Cv8.cf' } : null);
      templateSourceFile = preferred ? preferred.file : '';
      syncDraft();
      fillSourceSelect(t);
      refresh();
    });
    return item;
  }

  function fillSourceSelect(t: TemplateInfo): void {
    sourceSel.replaceChildren();
    const empty = document.createElement('option');
    empty.value = '';
    empty.textContent = '— выбрать —';
    sourceSel.appendChild(empty);
    for (const s of t.sources) {
      const o = document.createElement('option');
      o.value = s.file;
      o.textContent = `${s.label} (${s.file})`;
      sourceSel.appendChild(o);
    }
    if (t.cfPath) {
      const o = document.createElement('option');
      o.value = '1Cv8.cf';
      o.textContent = 'Только конфигурация (1Cv8.cf) — база без данных';
      sourceSel.appendChild(o);
    }
    sourceSel.value = templateSourceFile;
  }

  applyVisibility();
  refresh();
}
