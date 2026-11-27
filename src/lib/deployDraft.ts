/**
 * Черновик выбора источника информационной базы: заполняется на вкладке
 * «Добавить новый проект» (компонент src/components/ibSourcePicker.ts),
 * читается мастером развертки (src/pages/newProject.ts).
 * Модуль-синглтон: hash-роутер не перезагружает страницу, состояние живет
 * между переходами. ready=true — источник выбран полностью, мастер открыт.
 */

export type DeployIbSource = 'dt' | 'template' | 'existing';

/** Дескриптор подключения существующей ИБ (D12). */
export interface DeployExistingIb {
  /** file — каталог с 1Cv8.1CD; server — база в кластере 1С. */
  kind: 'file' | 'server';
  /** Каталог файловой ИБ (kind=file). */
  path: string;
  /** Адрес кластера 1С:Предприятие, host или host:порт (kind=server). */
  srvr: string;
  /** Имя базы в кластере (kind=server). */
  ref: string;
  /** URL чужой публикации (для MCP и карточки), необязательно. */
  publishUrl: string;
  /** Установить расширение MCP_HTTPService в подключаемую базу. */
  installMcpExt: boolean;
}

export interface DeployDraft {
  ready: boolean;
  ibSource: DeployIbSource;
  dtPath: string;
  /** Каталог версии выбранного шаблона (…\Разработчик\Имя\Версия). */
  templatePath: string;
  /** Источник в шаблоне: имя .dt или «1Cv8.cf» (конфигурация без данных). */
  templateSourceFile: string;
  /** Существующая ИБ (ibSource=existing). */
  existing: DeployExistingIb;
}

export const deployDraft: DeployDraft = {
  ready: false,
  ibSource: 'dt',
  dtPath: '',
  templatePath: '',
  templateSourceFile: '',
  existing: {
    kind: 'file',
    path: '',
    srvr: '',
    ref: '',
    publishUrl: '',
    installMcpExt: true,
  },
};

/** Сброс черновика: после успешного старта прогона (ревью 2.12) — иначе
 * повторный заход по хэшу #/new-project открывал мастер со старым выбором. */
export function resetDeployDraft(): void {
  deployDraft.ready = false;
  deployDraft.ibSource = 'dt';
  deployDraft.dtPath = '';
  deployDraft.templatePath = '';
  deployDraft.templateSourceFile = '';
  deployDraft.existing = {
    kind: 'file',
    path: '',
    srvr: '',
    ref: '',
    publishUrl: '',
    installMcpExt: true,
  };
}
