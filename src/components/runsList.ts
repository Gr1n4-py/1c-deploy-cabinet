/**
 * Вкладка «Прогоны» (ревью 4.1): список прогонов из runs\ через GET /api/runs.
 * Раньше монитор деплоя жил только в памяти мастера — закрыл окно, потерял
 * прогон. Здесь видна история и живой статус любого прогона.
 */
import { apiGet, type DeployStatusResult } from '../api/client';
import '../styles/runs.css';

interface RunInfo {
  runId: string;
  runDir: string;
  name: string;
  projectDir: string;
  status: string;
  currentStep: string;
  error: string;
  startedAt: string;
  finishedAt: string;
}

interface RunsResult {
  runs: RunInfo[];
}

const STATUS_LABEL: Record<string, string> = {
  running: 'Выполняется',
  success: 'Успешно',
  error: 'Ошибка',
  unknown: 'Нет данных',
};

function fmtDate(iso: string): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '—';
  const d = new Date(t);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function fmtDuration(fromIso: string, toIso: string): string {
  const a = Date.parse(fromIso);
  const b = Date.parse(toIso);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return '';
  const sec = Math.round((b - a) / 1000);
  const min = Math.floor(sec / 60);
  return min > 0 ? `${min} мин ${sec % 60} с` : `${sec} с`;
}

export function renderRunsTab(): HTMLElement {
  const wrap = document.createElement('div');
  wrap.className = 'runs-tab';

  const head = document.createElement('div');
  head.className = 'runs-head';
  const title = document.createElement('h2');
  title.textContent = 'Прогоны развертки';
  head.appendChild(title);
  const refreshBtn = document.createElement('button');
  refreshBtn.className = 'runs-refresh';
  refreshBtn.type = 'button';
  refreshBtn.textContent = 'Обновить';
  head.appendChild(refreshBtn);
  wrap.appendChild(head);

  const hint = document.createElement('p');
  hint.className = 'runs-hint';
  hint.textContent = 'История прогонов из каталога runs. Нажмите на строку — детали и шаги прогона.';
  wrap.appendChild(hint);

  const list = document.createElement('div');
  list.className = 'runs-list';
  wrap.appendChild(list);

  const details = document.createElement('div');
  details.className = 'runs-details';
  wrap.appendChild(details);

  let timer: number | undefined;
  let selected = '';
  let currentRuns: RunInfo[] = [];

  function stopTimer(): void {
    if (timer !== undefined) {
      window.clearInterval(timer);
      timer = undefined;
    }
  }

  function renderRows(): void {
    list.replaceChildren();
    if (currentRuns.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'runs-empty';
      empty.textContent = 'Прогонов пока нет — они появятся после первой развертки.';
      list.appendChild(empty);
      return;
    }
    const lastRun = (() => {
      try { return String((JSON.parse(localStorage.getItem('cabinet_lastRun') ?? '{}') as { runId?: string }).runId ?? ''); } catch { return ''; }
    })();
    for (const r of currentRuns) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = `runs-row status-${r.status}${r.runId === selected ? ' selected' : ''}`;
      const left = document.createElement('span');
      left.className = 'runs-row-main';
      const name = document.createElement('strong');
      name.textContent = r.name || '(без имени)';
      left.appendChild(name);
      if (r.runId === lastRun && r.status === 'running') {
        const live = document.createElement('span');
        live.className = 'runs-live';
        live.textContent = 'текущий прогон';
        left.appendChild(live);
      }
      const path = document.createElement('span');
      path.className = 'runs-row-path';
      path.textContent = r.projectDir || r.runDir;
      left.appendChild(path);
      row.appendChild(left);

      const right = document.createElement('span');
      right.className = 'runs-row-side';
      const status = document.createElement('span');
      status.textContent = STATUS_LABEL[r.status] ?? r.status;
      right.appendChild(status);
      const when = document.createElement('span');
      when.className = 'runs-row-when';
      when.textContent = `${fmtDate(r.startedAt)}${r.finishedAt ? ` · ${fmtDuration(r.startedAt, r.finishedAt)}` : ''}`;
      right.appendChild(when);
      row.appendChild(right);

      row.addEventListener('click', () => {
        selected = r.runId;
        renderRows();
        void renderDetails(r);
      });
      list.appendChild(row);
    }
  }

  async function renderDetails(run: RunInfo): Promise<void> {
    details.replaceChildren();
    const h = document.createElement('h3');
    h.textContent = `Прогон ${run.runId.slice(0, 8)}… — ${run.name || '(без имени)'}`;
    details.appendChild(h);
    let s: DeployStatusResult | null = null;
    try {
      s = await apiGet<DeployStatusResult>(`/api/deploy/status?runId=${encodeURIComponent(run.runId)}`);
    } catch {
      const p = document.createElement('p');
      p.textContent = 'Статус недоступен — приложение не отвечает. Прогон: ' + run.runDir;
      details.appendChild(p);
      return;
    }
    const meta = document.createElement('p');
    meta.className = 'runs-details-meta';
    meta.textContent =
      `Статус: ${STATUS_LABEL[s.status] ?? s.status}` +
      (s.currentStep ? ` · Текущий шаг: ${s.currentStep}` : '') +
      (s.startedAt ? ` · Старт: ${fmtDate(s.startedAt)}` : '') +
      (s.finishedAt ? ` · Завершение: ${fmtDate(s.finishedAt)}` : '');
    details.appendChild(meta);
    if (s.error) {
      const err = document.createElement('p');
      err.className = 'runs-details-error';
      err.textContent = `Ошибка: ${s.error}`;
      details.appendChild(err);
    }
    const latest: Record<string, { phase: string; detail: string }> = {};
    for (const e of s.events) latest[e.step] = { phase: e.phase, detail: e.detail };
    const stepsBox = document.createElement('div');
    stepsBox.className = 'runs-steps';
    for (const [step, info] of Object.entries(latest)) {
      const line = document.createElement('div');
      line.className = `runs-step ${info.phase}`;
      line.textContent = `${step}: ${info.detail}`;
      stepsBox.appendChild(line);
    }
    if (stepsBox.childElementCount === 0) {
      const p = document.createElement('p');
      p.textContent = 'События шагов не найдены (steps.jsonl пуст или отсутствует).';
      stepsBox.appendChild(p);
    }
    details.appendChild(stepsBox);
    const journal = document.createElement('p');
    journal.className = 'runs-details-meta';
    journal.textContent = `Файлы прогона: ${run.runDir}`;
    details.appendChild(journal);
  }

  async function refresh(): Promise<void> {
    try {
      const r = await apiGet<RunsResult>('/api/runs');
      currentRuns = r.runs;
      renderRows();
      // живой прогон — обновляем вкладку автоматически
      if (currentRuns.some((x) => x.status === 'running')) {
        if (timer === undefined) timer = window.setInterval(() => void refresh(), 3000);
      } else {
        stopTimer();
      }
      if (selected) {
        const sel = currentRuns.find((x) => x.runId === selected);
        if (sel) void renderDetails(sel);
      }
    } catch {
      list.replaceChildren();
      const empty = document.createElement('div');
      empty.className = 'runs-empty';
      empty.textContent = 'Не удалось получить список прогонов — запустите приложение кабинета.';
      list.appendChild(empty);
      stopTimer();
    }
  }

  refreshBtn.addEventListener('click', () => void refresh());
  // останов таймера при уходе со вкладки: content.replaceChildren() отсоединяет узел
  const observer = new MutationObserver(() => {
    if (!wrap.isConnected) {
      stopTimer();
      observer.disconnect();
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });

  void refresh();
  return wrap;
}
