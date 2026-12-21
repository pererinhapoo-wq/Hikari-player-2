import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  ADMIN_POLL_INTERVAL_MS,
  ADMIN_POLL_MAX_BACKOFF_MS,
  computeAdminPollDelayMs,
  createVisibilityAwarePoller,
} from '@/lib/admin-polling';

class FakeDocument {
  hidden = false;
  private listeners = new Map<string, Set<() => void>>();

  addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
    if (typeof listener !== 'function') return;
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener as () => void);
  }

  removeEventListener(type: string, listener: EventListenerOrEventListenerObject) {
    if (typeof listener !== 'function') return;
    this.listeners.get(type)?.delete(listener as () => void);
  }

  setHidden(next: boolean) {
    this.hidden = next;
    for (const listener of this.listeners.get('visibilitychange') ?? []) {
      listener();
    }
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }
}

function createFakeTimers() {
  let nextId = 1;
  const scheduled = new Map<number, { cb: () => void; ms: number }>();

  const setTimer = (cb: () => void, ms: number) => {
    const id = nextId++;
    scheduled.set(id, { cb, ms });
    return id as unknown as ReturnType<typeof setTimeout>;
  };

  const clearTimer = (id: ReturnType<typeof setTimeout>) => {
    scheduled.delete(id as unknown as number);
  };

  const getNextDelay = (): number | null => {
    const first = scheduled.values().next().value;
    return first ? first.ms : null;
  };

  const pendingCount = () => scheduled.size;

  const runNext = async () => {
    const first = scheduled.entries().next();
    if (first.done) return false;
    const [id, entry] = first.value;
    scheduled.delete(id);
    entry.cb();
    // Flush queued microtasks
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    return true;
  };

  return { setTimer, clearTimer, getNextDelay, pendingCount, runNext };
}

describe('Etapa 6 — Otimização de requisições do painel administrativo (/admin e /dashboard)', () => {
  describe('computeAdminPollDelayMs', () => {
    it('aplica backoff exponencial limitado a 30s após erros consecutivos', () => {
      expect(computeAdminPollDelayMs(0)).toBe(ADMIN_POLL_INTERVAL_MS);
      expect(computeAdminPollDelayMs(1)).toBe(8000);
      expect(computeAdminPollDelayMs(2)).toBe(16000);
      expect(computeAdminPollDelayMs(3)).toBe(ADMIN_POLL_MAX_BACKOFF_MS);
      expect(computeAdminPollDelayMs(10)).toBe(ADMIN_POLL_MAX_BACKOFF_MS);
    });
  });

  describe('createVisibilityAwarePoller', () => {
    it('pausa quando a aba fica oculta e retoma quando volta a ficar visível', async () => {
      const doc = new FakeDocument();
      const timers = createFakeTimers();
      let calls = 0;

      const poller = createVisibilityAwarePoller({
        doc,
        setTimer: timers.setTimer,
        clearTimer: timers.clearTimer,
        immediate: false,
        task: async () => {
          calls += 1;
          return { ok: true };
        },
      });

      poller.start();
      expect(calls).toBe(0);
      expect(timers.pendingCount()).toBe(1);
      expect(timers.getNextDelay()).toBe(ADMIN_POLL_INTERVAL_MS);

      // Aba fica oculta: cancela o timer pendente e não chama Worker
      doc.setHidden(true);
      expect(timers.pendingCount()).toBe(0);
      expect(calls).toBe(0);

      // Aba volta a ficar visível: dispara retomada e agenda próximo ciclo
      doc.setHidden(false);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(calls).toBe(1);
      expect(timers.pendingCount()).toBe(1);
      expect(timers.getNextDelay()).toBe(ADMIN_POLL_INTERVAL_MS);

      poller.stop();
      expect(timers.pendingCount()).toBe(0);
      expect(doc.listenerCount('visibilitychange')).toBe(0);
    });

    it('não inicia chamada se a aba já estiver oculta no start()', async () => {
      const doc = new FakeDocument();
      doc.hidden = true;
      const timers = createFakeTimers();
      const task = vi.fn(async () => ({ ok: true }));

      const poller = createVisibilityAwarePoller({
        doc,
        setTimer: timers.setTimer,
        clearTimer: timers.clearTimer,
        immediate: true,
        task,
      });

      poller.start();
      expect(task).not.toHaveBeenCalled();
      expect(timers.pendingCount()).toBe(0);

      doc.setHidden(false);
      await Promise.resolve();
      await Promise.resolve();
      expect(task).toHaveBeenCalledTimes(1);

      poller.stop();
    });

    it('não deixa o painel travado em falhas de rede: usa backoff e reseta ao recuperar', async () => {
      const doc = new FakeDocument();
      const timers = createFakeTimers();
      const outcomes = [
        () => Promise.reject(new Error('network down')),
        () => Promise.resolve({ ok: false }),
        () => Promise.resolve({ ok: true }),
      ];
      let callIndex = 0;

      const poller = createVisibilityAwarePoller({
        doc,
        setTimer: timers.setTimer,
        clearTimer: timers.clearTimer,
        immediate: true,
        task: async () => outcomes[callIndex++](),
      });

      poller.start();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      // 1ª falha (exceção): 8s
      expect(callIndex).toBe(1);
      expect(timers.getNextDelay()).toBe(8000);

      // 2ª falha (ok: false): 16s
      await timers.runNext();
      expect(callIndex).toBe(2);
      expect(timers.getNextDelay()).toBe(16000);

      // 3ª tentativa (recuperou): volta para 4s
      await timers.runNext();
      expect(callIndex).toBe(3);
      expect(timers.getNextDelay()).toBe(ADMIN_POLL_INTERVAL_MS);

      poller.stop();
    });

    it('encerra definitivamente ao atingir estado terminal e remove listener', async () => {
      const doc = new FakeDocument();
      const timers = createFakeTimers();
      const task = vi.fn(async () => ({ ok: true, done: true }));

      const poller = createVisibilityAwarePoller({
        doc,
        setTimer: timers.setTimer,
        clearTimer: timers.clearTimer,
        immediate: true,
        task,
      });

      poller.start();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      expect(task).toHaveBeenCalledTimes(1);
      expect(poller.isRunning()).toBe(false);
      expect(timers.pendingCount()).toBe(0);
      expect(doc.listenerCount('visibilitychange')).toBe(0);

      // Mudanças de visibilidade após término não reativam polling
      doc.setHidden(true);
      doc.setHidden(false);
      await Promise.resolve();
      expect(task).toHaveBeenCalledTimes(1);
    });
  });

  describe('Integridade estática de /admin e /dashboard', () => {
    const adminSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/routes/admin.tsx'),
      'utf8'
    );
    const dashboardSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/routes/dashboard.tsx'),
      'utf8'
    );

    it('admin.tsx usa poller com pausa por visibilidade e evita loop em adminGetEpisodeGumletStatusFn', () => {
      expect(adminSource).toContain('createVisibilityAwarePoller');
      expect(adminSource).toContain('checkedGumletStatusRef');
      expect(adminSource).toContain('gumletMirrorJobsRef');
      expect(adminSource).toContain('activeGumletJobKey');
      // Não deve mais re-disparar restauração de status quando qualquer job muda
      expect(adminSource).not.toContain('}, [openMirrorEpisodeId, gumletMirrorJobs]);');
      // Não deve mais criar setTimeout recursivo solto sem controle de visibilidade
      expect(adminSource).not.toContain('window.setTimeout(poll, 4000);');
      expect(adminSource).not.toContain('window.setTimeout(pollAll, 4000);');
      // Invalidação agrupada ao final do loop de episódios Gumlet
      expect(adminSource).toContain('if (anyReady && isActive())');
      // Logout limpa estado de polling e cache de checagem Gumlet
      expect(adminSource).toContain('checkedGumletStatusRef.current.clear();');
      // Proteção de sessão/cache mantida
      expect(adminSource).toContain("'Cache-Control': 'private, no-store'");
      expect(adminSource).toContain('Vary: \'Cookie\'');
    });

    it('admin.tsx preserva operações administrativas e consistência pós-mutação', () => {
      expect(adminSource).toContain('adminCreateEpisodeFn');
      expect(adminSource).toContain('adminUpdateEpisodeFn');
      expect(adminSource).toContain('adminDeleteEpisodeFn');
      expect(adminSource).toContain('adminDuplicateEpisodeFn');
      expect(adminSource).toContain('adminProcessBatchItemFn');
      expect(adminSource).toContain('adminLoginFn');
      expect(adminSource).toContain('adminLogoutFn');
      expect(adminSource).toContain('await router.invalidate();');
    });

    it('dashboard.tsx não possui polling periódico e usa loader único por período', () => {
      expect(dashboardSource).not.toContain('setInterval(');
      expect(dashboardSource).not.toContain('useEffect(');
      expect(dashboardSource).toContain('loaderDeps: ({ search }) => ({');
      expect(dashboardSource).toContain('adminGetPremiumDashboardFn({ data: { period: deps.period } })');
      expect(dashboardSource).toContain('adminRefreshPremiumDashboardFn({ data: { period: activePeriod } })');
      expect(dashboardSource).toContain("'Cache-Control': 'private, no-store'");
      expect(dashboardSource).toContain('Vary: \'Cookie\'');
    });
  });
});
