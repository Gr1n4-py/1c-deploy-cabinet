# 1C Deploy Cabinet

Личный кабинет в браузере для развертки и управления 1С-проектами:
список проектов, визард новой развертки (.dt → файловая/серверная база),
мониторинг прогонов, управление публикациями, подключение AI-агента и MCP.

Архитектура и принятые решения: [docs/decisions.md](docs/decisions.md) — читать первым делом.

## Стек

| Слой | Технология |
|---|---|
| UI-оболочка | Electron (BrowserWindow, локальный HTTP-сервер на 127.0.0.1:8181) |
| Frontend | TypeScript + Vite (vanilla, без фреймворка), раздается тем же сервером |
| Backend API | Node (electron/main.cjs): REST на 127.0.0.1:8181, без внешних модулей |
| Runner деплоя | PowerShell 5.1 (`runner/runner.ps1` + `runner/Modules/Core-*.psm1`), идемпотентные шаги, JSONL-события |
| Данные | Файлы: `registry.json` (реестр проектов), `%LOCALAPPDATA%\1c-deploy-cabinet\` (settings/users), `runs\` (прогоны) |

Историческое: PS-бэкенд `backend/server.ps1` (Pode-этап) перенесен в
`docs/legacy/backend/` — не развивается, не запускать (устаревший API на 8180).

## Структура

```
index.html            — каркас (только #app + точка входа, CSP-мета)
electron/main.cjs     — main-процесс Electron: API + статика dist/, spawn runner'а
src/
  main.ts             — регистрация маршрутов, запуск роутера
  router.ts           — минимальный hash-роутер
  types.ts            — общие типы (контракты данных)
  api/client.ts       — клиент API (сессионный заголовок мутаций)
  lib/                — settings, storage (фолбэк), deployDraft
  pages/              — login, desktop, settings, newProject (мастер + монитор)
  components/         — topbar, toast, ibSourcePicker, runsList (прогоны)
  styles/             — tokens.css (дизайн-токены), base.css, стили по компонентам/страницам
runner/               — этап 0: runner.ps1 + Modules/Core-*.psm1 (шаги деплоя)
docs/                 — decisions.md (решения), functionality.md (как сейчас), legacy/
prototype-legacy/     — исторический одностраничный прототип (до рефакторинга)
```

## Правила кода

- Стили — по классам, ID не использовать для стилизации; JS-хуки — `data-ref="..."`.
- Пользовательский ввод в DOM — только через `textContent`.
- Цвета/отступы — только дизайн-токены из `src/styles/tokens.css`.
- Данные через `src/lib/storage.ts` (контракт = будущий API), страницы DOM напрямую не хранят.
