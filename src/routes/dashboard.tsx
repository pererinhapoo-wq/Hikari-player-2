import { createFileRoute, useRouter } from '@tanstack/react-router';
import {
  Activity,
  AlertTriangle,
  BarChart3,
  Clock,
  Eye,
  EyeOff,
  Film,
  Flame,
  Gauge,
  Languages,
  Layers,
  LayoutDashboard,
  Loader2,
  Lock,
  LogOut,
  MonitorPlay,
  Play,
  Radio,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Tv,
  Users,
} from 'lucide-react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { type FormEvent, type ReactNode, useMemo, useState } from 'react';
import {
  type BarDatum,
  HorizontalMetricBars,
  LanguageDonutChart,
  PlaybackTimelineChart,
} from '@/components/DashboardCharts';
import {
  getPeriodLabelPtBr,
  type PremiumDashboardPayload,
  type TelemetryUnavailableMetric,
} from '@/lib/admin-analytics';
import {
  type DashboardPeriod,
  type DashboardSection,
  getActiveDashboardPeriod,
  getActiveDashboardSection,
  parseDashboardSearch,
} from '@/lib/dashboard-navigation';
import { PLAYBACK_SOURCE_CATEGORY_LABELS } from '@/lib/playback-diagnostics';
import {
  adminClearPlaybackDiagnosticsFn,
  adminGetPremiumDashboardFn,
  adminLoginFn,
  adminLogoutFn,
  adminRefreshPremiumDashboardFn,
} from '@/lib/server-fns';

export const Route = createFileRoute('/dashboard')({
  validateSearch: parseDashboardSearch,
  loaderDeps: ({ search }) => ({
    period: getActiveDashboardPeriod(search),
  }),
  staleTime: 0,
  gcTime: 0,
  loader: async ({ deps }) => {
    return await adminGetPremiumDashboardFn({ data: { period: deps.period } });
  },
  headers: () => ({
    'Cache-Control': 'private, no-store',
    'CDN-Cache-Control': 'private, no-store',
    Vary: 'Cookie',
  }),
  head: () => ({
    meta: [{ title: 'Hikari Analytics · Painel Administrativo' }],
  }),
  component: PremiumDashboardPage,
});

const NAV_ITEMS: Array<{
  id: DashboardSection;
  label: string;
  shortLabel: string;
  icon: typeof LayoutDashboard;
}> = [
  { id: 'dashboard', label: 'Dashboard', shortLabel: 'Dashboard', icon: LayoutDashboard },
  { id: 'estatisticas', label: 'Estatísticas', shortLabel: 'Estatísticas', icon: BarChart3 },
  { id: 'ao-vivo', label: 'Espectadores ao vivo', shortLabel: 'Ao vivo', icon: Radio },
  { id: 'integridade', label: 'Integridade do Player', shortLabel: 'Integridade', icon: Activity },
];

const PERIOD_OPTIONS: Array<{ id: DashboardPeriod; label: string; shortLabel: string }> = [
  { id: '24h', label: 'Últimas 24 horas', shortLabel: '24h' },
  { id: '7d', label: 'Últimos 7 dias', shortLabel: '7 dias' },
  { id: '30d', label: 'Últimos 30 dias', shortLabel: '30 dias' },
];

function formatDateTimePtBr(iso: string): string {
  try {
    return new Intl.DateTimeFormat('pt-BR', {
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

function formatEpochPtBr(ms: number): string {
  try {
    return new Intl.DateTimeFormat('pt-BR', {
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).format(new Date(ms));
  } catch {
    return String(ms);
  }
}

function KpiCard({
  title,
  value,
  subtitle,
  icon,
  sourceNote,
  unavailable,
}: {
  title: string;
  value: string;
  subtitle: string;
  icon: ReactNode;
  sourceNote: string;
  unavailable?: TelemetryUnavailableMetric;
}) {
  const isUnavailable = Boolean(unavailable);

  return (
    <article
      className={`rounded-2xl border p-4 sm:p-5 transition-colors ${
        isUnavailable
          ? 'bg-[#0E111A]/85 border-white/[0.07]'
          : 'bg-[#111420] border-[#a855f7]/25 hover:border-[#a855f7]/45'
      }`}
    >
      <div className="flex items-start justify-between gap-3">
        <span className="text-xs font-medium text-slate-400">{title}</span>
        <span
          className={`w-8 h-8 rounded-xl flex items-center justify-center shrink-0 border ${
            isUnavailable
              ? 'bg-white/[0.03] border-white/10 text-slate-400'
              : 'bg-[#a855f7]/15 border-[#a855f7]/30 text-[#c084fc]'
          }`}
        >
          {icon}
        </span>
      </div>

      <div className="mt-3">
        <div
          className={`text-2xl font-semibold tracking-tight font-mono tabular-nums ${
            isUnavailable ? 'text-slate-400' : 'text-white'
          }`}
        >
          {value}
        </div>
        <p className="mt-1 text-xs text-slate-400 leading-relaxed">{subtitle}</p>
      </div>

      <div className="mt-3.5 pt-3 border-t border-white/[0.06] text-[11px] text-slate-500 leading-relaxed">
        {unavailable ? unavailable.requiredTelemetry : sourceNote}
      </div>
    </article>
  );
}

function UnavailableDataPanel({
  title,
  icon,
  metric,
  children,
}: {
  title: string;
  icon: ReactNode;
  metric: TelemetryUnavailableMetric;
  children?: ReactNode;
}) {
  return (
    <section className="rounded-2xl border border-white/[0.08] bg-[#10131E] p-5 space-y-4">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <span className="w-8 h-8 rounded-xl bg-white/[0.04] border border-white/10 flex items-center justify-center text-[#c084fc] shrink-0">
            {icon}
          </span>
          <h2 className="text-sm font-semibold text-white truncate">{title}</h2>
        </div>
        <span className="text-[11px] font-mono text-amber-300/90 shrink-0">Sem telemetria</span>
      </div>

      <div className="rounded-xl border border-dashed border-white/10 bg-[#090B10]/80 p-4 space-y-1.5">
        <div className="text-xs font-medium text-slate-200">{metric.reason}</div>
        <p className="text-xs text-slate-400 leading-relaxed">{metric.requiredTelemetry}</p>
      </div>

      {children}
    </section>
  );
}

function PremiumDashboardPage() {
  const router = useRouter();
  const initialData = Route.useLoaderData();
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const prefersReducedMotion = useReducedMotion();

  const activeSection = getActiveDashboardSection(search);
  const activePeriod = getActiveDashboardPeriod(search);

  const [overridePayload, setOverridePayload] = useState<PremiumDashboardPayload | null>(null);
  const data =
    overridePayload && overridePayload.period === activePeriod ? overridePayload : initialData;

  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);
  const [loginBusy, setLoginBusy] = useState(false);

  const [refreshBusy, setRefreshBusy] = useState(false);
  const [clearBusy, setClearBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const handleSelectSection = (section: DashboardSection) => {
    setActionError(null);
    void navigate({
      to: '/dashboard',
      search: {
        ...(section !== 'dashboard' ? { secao: section } : {}),
        ...(activePeriod !== '24h' ? { periodo: activePeriod } : {}),
      },
    });
  };

  const handleSelectPeriod = (period: DashboardPeriod) => {
    setActionError(null);
    setOverridePayload(null);
    void navigate({
      to: '/dashboard',
      search: {
        ...(activeSection !== 'dashboard' ? { secao: activeSection } : {}),
        ...(period !== '24h' ? { periodo: period } : {}),
      },
    });
  };

  const handleLogin = async (e: FormEvent) => {
    e.preventDefault();
    setLoginError(null);
    setLoginBusy(true);
    try {
      const res = await adminLoginFn({ data: { password } });
      if (!res.ok) {
        setLoginError(res.error ?? 'Falha ao autenticar.');
        return;
      }
      setPassword('');
      setOverridePayload(null);
      await router.invalidate();
    } catch (err) {
      setLoginError(err instanceof Error ? err.message : 'Erro ao validar senha.');
    } finally {
      setLoginBusy(false);
    }
  };

  const handleLogout = async () => {
    await adminLogoutFn();
    setOverridePayload(null);
    await router.invalidate();
  };

  const handleManualRefresh = async () => {
    if (refreshBusy) return;
    setRefreshBusy(true);
    setActionError(null);
    try {
      const res = await adminRefreshPremiumDashboardFn({ data: { period: activePeriod } });
      if (!res.ok) {
        setActionError(res.error);
        return;
      }
      setOverridePayload(res.payload);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Falha ao atualizar painel.');
    } finally {
      setRefreshBusy(false);
    }
  };

  const handleClearInMemoryDiagnostics = async () => {
    if (clearBusy) return;
    setClearBusy(true);
    setActionError(null);
    try {
      const res = await adminClearPlaybackDiagnosticsFn();
      if (!res.ok) {
        setActionError(res.error);
        return;
      }
      setOverridePayload(null);
      await router.invalidate();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Falha ao limpar diagnóstico em memória.');
    } finally {
      setClearBusy(false);
    }
  };

  const playerCategoryBars: BarDatum[] = useMemo(() => {
    if (!data.telemetry) return [];
    return data.telemetry.summary.categoryBreakdown
      .filter((c) => c.playsStarted > 0 || c.errorCount > 0 || c.bufferingCount > 0)
      .map((c) => ({
        id: c.category,
        label: c.label,
        value: c.playsStarted > 0 ? c.playsStarted : c.errorCount,
        secondaryLabel: c.playsStarted > 0 ? `${c.errorCount} erro(s)` : 'apenas erros',
        tone: c.playsStarted > 0 ? 'purple' : 'rose',
      }));
  }, [data.telemetry]);

  const deliveryBars: BarDatum[] = useMemo(() => {
    if (!data.telemetry) return [];
    return data.telemetry.deliveryBreakdown
      .filter((d) => d.eventsCount > 0)
      .map((d) => ({
        id: d.mode,
        label: d.label,
        value: d.playsStarted > 0 ? d.playsStarted : d.eventsCount,
        secondaryLabel: `${d.eventsCount} ev.`,
        tone: d.mode === 'direct' ? 'emerald' : d.mode === 'proxy' ? 'purple' : 'amber',
      }));
  }, [data.telemetry]);

  const slotBars: BarDatum[] = useMemo(() => {
    if (!data.telemetry) return [];
    return data.telemetry.slotBreakdown
      .filter((s) => s.playsStarted > 0 || s.errorsCount > 0 || s.failoverCount > 0)
      .map((s) => ({
        id: `slot-${s.slot}`,
        label: s.label,
        value: s.playsStarted,
        secondaryLabel: `${s.failoverCount} failover · ${s.errorsCount} erro(s)`,
        tone: 'purple',
      }));
  }, [data.telemetry]);

  const catalogFormatBars: BarDatum[] = useMemo(() => {
    if (!data.catalog || !data.catalog.databaseConfigured) return [];
    const sb = data.catalog.sourceBreakdown;
    return [
      { id: 'hls', label: 'HLS (.m3u8)', value: sb.hls, tone: 'purple' },
      { id: 'mp4', label: 'MP4 / WebM direto', value: sb.mp4, tone: 'emerald' },
      { id: 'iframe', label: 'Embed Iframe', value: sb.iframe, tone: 'amber' },
    ];
  }, [data.catalog]);

  if (!data.authenticated) {
    const missingEnv: string[] = [];
    if (!data.databaseConfigured) missingEnv.push('DATABASE_URL');
    if (!data.passwordConfigured) missingEnv.push('PLAYER_ADMIN_PASSWORD');
    if (!data.secretConfigured) missingEnv.push('PLAYER_SESSION_SECRET');

    return (
      <div className="min-h-screen bg-[#090B10] text-slate-100 flex flex-col justify-center px-4 py-12">
        <div className="max-w-md w-full mx-auto space-y-5">
          <div className="flex items-center justify-center gap-3">
            <div className="w-11 h-11 rounded-2xl bg-[#a855f7]/15 border border-[#a855f7]/40 flex items-center justify-center shadow-[0_0_28px_-6px_rgba(168,85,247,0.65)]">
              <Film className="w-5 h-5 text-[#c084fc]" />
            </div>
            <div>
              <h1 className="text-xl font-semibold tracking-tight text-white">Hikari Player</h1>
              <p className="text-xs text-slate-400">Centro de Comando e Audiência</p>
            </div>
          </div>

          {missingEnv.length > 0 && (
            <div className="rounded-2xl border border-amber-500/30 bg-[#111420] p-4 flex items-start gap-3 text-xs text-amber-200">
              <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
              <div>
                Variáveis pendentes no servidor:{' '}
                <span className="font-mono text-amber-300">{missingEnv.join(' · ')}</span>
              </div>
            </div>
          )}

          <form
            onSubmit={handleLogin}
            className="rounded-2xl border border-[#a855f7]/25 bg-[#10131E]/95 p-6 sm:p-7 space-y-5 shadow-[0_24px_60px_-24px_rgba(168,85,247,0.28)]"
          >
            <div className="space-y-1.5">
              <div className="flex items-center gap-2 text-xs font-medium text-[#c084fc]">
                <Lock className="w-3.5 h-3.5" />
                <span>Acesso restrito a administradores</span>
              </div>
              <h2 className="text-lg font-semibold text-white">Entrar no Painel Analítico</h2>
              <p className="text-xs text-slate-400 leading-relaxed">
                Autentique-se com a senha administrativa para visualizar métricas de audiência,
                espectadores ao vivo e integridade do streaming.
              </p>
            </div>

            <div>
              <label
                htmlFor="dashboard-admin-password"
                className="block text-xs font-medium text-slate-300 mb-1.5"
              >
                Senha administrativa
              </label>
              <div className="relative">
                <input
                  id="dashboard-admin-password"
                  type={showPassword ? 'text' : 'password'}
                  required
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="Digite a senha do servidor"
                  className="w-full h-11 px-3.5 pr-12 rounded-xl bg-[#090B10] border border-white/15 hover:border-[#a855f7]/45 text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-[#a855f7] focus:ring-2 focus:ring-[#a855f7]/25 transition-colors"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((prev) => !prev)}
                  aria-label={showPassword ? 'Ocultar senha' : 'Mostrar senha'}
                  className="absolute right-1 top-1/2 -translate-y-1/2 w-10 h-10 flex items-center justify-center rounded-lg text-slate-400 hover:text-white hover:bg-white/5 cursor-pointer transition-colors"
                >
                  {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
            </div>

            {loginError && (
              <p className="text-xs text-rose-400" role="alert">
                {loginError}
              </p>
            )}

            <button
              type="submit"
              disabled={loginBusy}
              className="w-full h-11 rounded-xl bg-[#a855f7] hover:bg-[#9333ea] disabled:opacity-60 text-sm font-semibold text-white transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#c084fc]"
            >
              {loginBusy ? 'Validando acesso...' : 'Acessar Painel'}
            </button>
          </form>
        </div>
      </div>
    );
  }

  const telemetry = data.telemetry!;
  const catalog = data.catalog!;
  const summary = telemetry.summary;
  const periodLabel = getPeriodLabelPtBr(activePeriod);

  const totalErrorEvents =
    summary.networkErrors +
    summary.timeoutErrors +
    summary.manifestLoadErrors +
    summary.segmentLoadErrors +
    summary.fatalFailures +
    summary.httpErrorsByCode[403] +
    summary.httpErrorsByCode[404] +
    summary.httpErrorsByCode[429] +
    summary.httpErrorsByCode['5xx'];

  return (
    <div className="min-h-screen bg-[#090B10] text-slate-100 flex flex-col lg:flex-row">
      {/* Desktop Independent Sidebar */}
      <aside className="hidden lg:flex lg:w-64 lg:flex-col lg:sticky lg:top-0 lg:h-screen border-r border-white/[0.08] bg-[#0B0E16]/95 backdrop-blur-md shrink-0">
        <div className="p-5 border-b border-white/[0.08] flex items-center gap-3">
          <div className="w-9 h-9 rounded-xl bg-[#a855f7]/15 border border-[#a855f7]/40 flex items-center justify-center shadow-[0_0_24px_-6px_rgba(168,85,247,0.7)] shrink-0">
            <Film className="w-4 h-4 text-[#c084fc]" />
          </div>
          <div className="min-w-0">
            <div className="text-sm font-semibold tracking-tight text-white truncate">
              Hikari Player
            </div>
            <div className="text-[11px] text-[#c084fc] truncate">Monitoramento & Analytics</div>
          </div>
        </div>

        <nav className="flex-1 p-3 space-y-1" aria-label="Navegação do Painel Analítico">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = activeSection === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => handleSelectSection(item.id)}
                aria-current={active ? 'page' : undefined}
                className={`w-full min-h-[42px] px-3.5 py-2.5 rounded-xl text-left text-sm font-medium flex items-center gap-3 transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#a855f7] ${
                  active
                    ? 'bg-[#a855f7]/15 text-white border border-[#a855f7]/40 shadow-[0_8px_24px_-12px_rgba(168,85,247,0.75)]'
                    : 'text-slate-400 hover:text-slate-100 hover:bg-white/[0.04] border border-transparent'
                }`}
              >
                <Icon
                  className={`w-4 h-4 shrink-0 ${active ? 'text-[#c084fc]' : 'text-slate-500'}`}
                />
                <span className="truncate">{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="p-4 border-t border-white/[0.08] space-y-3">
          <div className="rounded-xl bg-[#090B10] border border-white/[0.07] p-3 space-y-1 text-[11px] text-slate-400">
            <div className="font-medium text-slate-300">Fonte de dados atual</div>
            <div className="font-mono tabular-nums">
              Memória: {telemetry.retainedEventsTotal}/{telemetry.maxRetainedEvents} eventos
            </div>
            <div className="font-mono tabular-nums">
              Catálogo: {catalog.databaseConfigured ? `${catalog.totalEpisodes} ep.` : 'Neon offline'}
            </div>
          </div>

          <button
            type="button"
            onClick={handleLogout}
            className="w-full min-h-[40px] px-3 py-2 rounded-xl border border-white/10 bg-white/[0.03] hover:bg-white/[0.08] text-xs font-medium text-slate-200 flex items-center justify-center gap-2 transition-colors cursor-pointer"
          >
            <LogOut className="w-3.5 h-3.5" />
            <span>Encerrar sessão</span>
          </button>
        </div>
      </aside>

      {/* Main Content Shell */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* Sticky Top Header */}
        <header className="sticky top-0 z-30 border-b border-white/[0.08] bg-[#0B0E16]/90 backdrop-blur-md">
          <div className="max-w-7xl mx-auto px-4 sm:px-6 py-3 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="lg:hidden w-8 h-8 rounded-xl bg-[#a855f7]/15 border border-[#a855f7]/40 flex items-center justify-center shrink-0">
                <Film className="w-4 h-4 text-[#c084fc]" />
              </div>
              <div className="min-w-0">
                <h1 className="text-base sm:text-lg font-semibold tracking-tight text-white truncate">
                  {NAV_ITEMS.find((n) => n.id === activeSection)?.label ?? 'Dashboard'}
                </h1>
                <p className="text-[11px] text-slate-400 font-mono tabular-nums">
                  Atualizado em {formatDateTimePtBr(data.generatedAt)}
                  {catalog.cached ? ' · Cache catálogo 60s' : ''}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 shrink-0">
              {(activeSection === 'dashboard' ||
                activeSection === 'estatisticas' ||
                activeSection === 'integridade') && (
                <div
                  className="inline-flex items-center p-1 rounded-xl bg-[#090B10] border border-white/[0.08]"
                  role="group"
                  aria-label="Filtro de período"
                >
                  {PERIOD_OPTIONS.map((opt) => {
                    const selected = activePeriod === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => handleSelectPeriod(opt.id)}
                        aria-pressed={selected}
                        className={`min-h-[34px] px-2.5 sm:px-3 rounded-lg text-xs font-medium transition-colors cursor-pointer whitespace-nowrap ${
                          selected
                            ? 'bg-[#a855f7] text-white shadow-sm'
                            : 'text-slate-400 hover:text-white'
                        }`}
                      >
                        <span className="hidden sm:inline">{opt.label}</span>
                        <span className="sm:hidden">{opt.shortLabel}</span>
                      </button>
                    );
                  })}
                </div>
              )}

              <button
                type="button"
                onClick={handleManualRefresh}
                disabled={refreshBusy}
                className="min-h-[40px] sm:min-h-[38px] px-3 rounded-xl border border-[#a855f7]/35 bg-[#a855f7]/10 hover:bg-[#a855f7]/20 text-xs font-medium text-[#e9d5ff] inline-flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50"
              >
                {refreshBusy ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <RotateCcw className="w-3.5 h-3.5" />
                )}
                <span className="hidden sm:inline">Atualizar</span>
              </button>

              <button
                type="button"
                onClick={handleLogout}
                aria-label="Sair"
                className="lg:hidden min-h-[40px] px-2.5 rounded-xl border border-white/10 bg-white/[0.03] hover:bg-white/[0.08] text-xs font-medium text-slate-200 inline-flex items-center gap-1.5 cursor-pointer"
              >
                <LogOut className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          {/* Mobile & Tablet Navigation Bar */}
          <nav
            className="lg:hidden border-t border-white/[0.06] px-4 sm:px-6 py-2 flex items-center gap-1.5 overflow-x-auto"
            aria-label="Navegação do Painel Analítico"
          >
            {NAV_ITEMS.map((item) => {
              const Icon = item.icon;
              const active = activeSection === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => handleSelectSection(item.id)}
                  aria-current={active ? 'page' : undefined}
                  className={`min-h-[40px] px-3 rounded-xl text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                    active
                      ? 'bg-[#a855f7]/20 text-white border border-[#a855f7]/45'
                      : 'text-slate-400 hover:text-slate-200 border border-transparent'
                  }`}
                >
                  <Icon className={`w-3.5 h-3.5 ${active ? 'text-[#c084fc]' : ''}`} />
                  <span>{item.shortLabel}</span>
                </button>
              );
            })}
          </nav>
        </header>

        {/* Section Content */}
        <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 py-6 sm:py-8 space-y-6">
          {actionError && (
            <div
              role="alert"
              className="rounded-xl border border-rose-500/35 bg-rose-950/30 px-4 py-3 text-xs text-rose-200"
            >
              {actionError}
            </div>
          )}

          {catalog.errorMessage && (
            <div className="rounded-xl border border-amber-500/35 bg-amber-950/25 px-4 py-3 text-xs text-amber-200">
              {catalog.errorMessage}
            </div>
          )}

          <AnimatePresence mode="wait">
            <motion.div
              key={`${activeSection}-${activePeriod}`}
              initial={prefersReducedMotion ? false : { opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={prefersReducedMotion ? undefined : { opacity: 0, y: -4 }}
              transition={{ duration: prefersReducedMotion ? 0 : 0.18, ease: 'easeOut' }}
              className="space-y-6"
            >
              {activeSection === 'dashboard' && (
                <>
                  {/* Transparent Telemetry Scope Banner */}
                  <section className="rounded-2xl border border-[#a855f7]/25 bg-gradient-to-r from-[#141125] via-[#10131E] to-[#10131E] p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                    <div className="space-y-1">
                      <h2 className="text-sm font-semibold text-white">
                        Leitura honesta de telemetria · {periodLabel}
                      </h2>
                      <p className="text-xs text-slate-300 leading-relaxed max-w-3xl">
                        Indicadores de reprodução, players e erros usam eventos reais capturados em{' '}
                        <code className="font-mono text-[#d8b4fe]">/api/playback-diagnostics</code>{' '}
                        (memória desta instância, até {telemetry.maxRetainedEvents} eventos). Métricas
                        de audiência contínua, sessões ao vivo e ranking por episódio exibem estado
                        de indisponibilidade até que a infraestrutura de telemetria seja aprovada.
                      </p>
                    </div>
                    <div className="flex items-center gap-3 font-mono text-xs text-slate-300 tabular-nums shrink-0">
                      <span>{telemetry.periodEventsCount} eventos no período</span>
                    </div>
                  </section>

                  {/* Primary KPI Grid */}
                  <section className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-5 gap-4">
                    <KpiCard
                      title="Pessoas assistindo agora"
                      value="Indisponível"
                      subtitle="Sem fonte de sessões ativas."
                      icon={<Radio className="w-4 h-4" />}
                      sourceNote=""
                      unavailable={data.unavailableMetrics.liveViewers}
                    />

                    <KpiCard
                      title="Espectadores únicos hoje"
                      value="Indisponível"
                      subtitle="Sem identificador persistente."
                      icon={<Users className="w-4 h-4" />}
                      sourceNote=""
                      unavailable={data.unavailableMetrics.uniqueViewersToday}
                    />

                    <KpiCard
                      title="Total de reproduções"
                      value={String(summary.playsStarted)}
                      subtitle={`${summary.playsCompleted} concluída(s) · ${telemetry.ephemeralDiagnosticSessions} sessões efêmeras`}
                      icon={<Play className="w-4 h-4" />}
                      sourceNote={`Fonte real: eventos playback_started em memória (${periodLabel}).`}
                    />

                    <KpiCard
                      title="Horas assistidas"
                      value="Indisponível"
                      subtitle="Sem heartbeats de duração."
                      icon={<Clock className="w-4 h-4" />}
                      sourceNote=""
                      unavailable={data.unavailableMetrics.watchHours}
                    />

                    <KpiCard
                      title="Erros de reprodução"
                      value={String(totalErrorEvents)}
                      subtitle={
                        summary.failureRate !== null
                          ? `Taxa fatal: ${(summary.failureRate * 100).toFixed(1)}% · ${summary.bufferingCount} buffering`
                          : `${summary.bufferingCount} evento(s) de buffering`
                      }
                      icon={<ShieldAlert className="w-4 h-4" />}
                      sourceNote={`Fonte real: erros de rede, HTTP, manifesto, segmento e falhas fatais (${periodLabel}).`}
                    />
                  </section>

                  {/* Period Time-Series Chart */}
                  <section className="rounded-2xl border border-white/[0.08] bg-[#10131E] p-5 sm:p-6 space-y-4">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div>
                        <h2 className="text-base font-semibold text-white">
                          Reproduções e estabilidade no período
                        </h2>
                        <p className="text-xs text-slate-400">
                          Distribuição temporal real dos eventos coletados em {periodLabel}
                        </p>
                      </div>
                    </div>

                    <PlaybackTimelineChart
                      buckets={telemetry.timeSeries}
                      periodLabel={periodLabel}
                    />
                  </section>

                  {/* Players + Dublado/Legendado */}
                  <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
                    <section className="rounded-2xl border border-white/[0.08] bg-[#10131E] p-5 sm:p-6 space-y-4">
                      <div className="flex items-center justify-between gap-3">
                        <div className="flex items-center gap-2.5">
                          <span className="w-8 h-8 rounded-xl bg-[#a855f7]/15 border border-[#a855f7]/30 flex items-center justify-center text-[#c084fc]">
                            <MonitorPlay className="w-4 h-4" />
                          </span>
                          <div>
                            <h2 className="text-sm font-semibold text-white">
                              Players mais utilizados
                            </h2>
                            <p className="text-xs text-slate-400">
                              Por categoria de fonte nos eventos reais ({periodLabel})
                            </p>
                          </div>
                        </div>
                      </div>

                      <HorizontalMetricBars
                        items={playerCategoryBars}
                        emptyMessage="Nenhuma reprodução registrada nesta janela para classificar players."
                      />
                    </section>

                    <section className="rounded-2xl border border-white/[0.08] bg-[#10131E] p-5 sm:p-6 space-y-4">
                      <div className="flex items-center justify-between gap-3">
                        <div className="flex items-center gap-2.5">
                          <span className="w-8 h-8 rounded-xl bg-[#a855f7]/15 border border-[#a855f7]/30 flex items-center justify-center text-[#c084fc]">
                            <Languages className="w-4 h-4" />
                          </span>
                          <div>
                            <h2 className="text-sm font-semibold text-white">
                              Dublado vs Legendado
                            </h2>
                            <p className="text-xs text-slate-400">
                              Audiência indisponível · Catálogo Neon em tempo real (cache 60s)
                            </p>
                          </div>
                        </div>
                      </div>

                      <div className="rounded-xl border border-dashed border-white/10 bg-[#090B10]/70 px-3.5 py-2.5 text-xs text-slate-400">
                        <span className="text-amber-300 font-medium">Audiência por idioma:</span>{' '}
                        {data.unavailableMetrics.audienceLanguageSplit.reason}
                      </div>

                      {catalog.databaseConfigured ? (
                        <div className="space-y-2">
                          <div className="text-xs font-medium text-slate-300">
                            Distribuição real no catálogo cadastrado
                          </div>
                          <LanguageDonutChart
                            dublado={catalog.languageBreakdown.dublado}
                            legendado={catalog.languageBreakdown.legendado}
                            unspecified={catalog.languageBreakdown.unspecified}
                          />
                        </div>
                      ) : (
                        <div className="rounded-xl border border-white/[0.07] bg-[#090B10]/70 p-4 text-xs text-slate-400">
                          Banco Neon não configurado neste ambiente para ler o catálogo.
                        </div>
                      )}
                    </section>
                  </div>

                  {/* Most Watched Episodes & Animes (Honest Unavailable States) */}
                  <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
                    <UnavailableDataPanel
                      title="Episódios mais assistidos"
                      icon={<Film className="w-4 h-4" />}
                      metric={data.unavailableMetrics.topEpisodes}
                    />

                    <UnavailableDataPanel
                      title="Animes mais assistidos"
                      icon={<Flame className="w-4 h-4" />}
                      metric={data.unavailableMetrics.topAnimes}
                    />
                  </div>
                </>
              )}

              {activeSection === 'estatisticas' && (
                <>
                  {/* Playback Funnel + Delivery Modes */}
                  <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
                    <section className="rounded-2xl border border-white/[0.08] bg-[#10131E] p-5 sm:p-6 space-y-4">
                      <div>
                        <h2 className="text-sm font-semibold text-white">
                          Funil de reprodução (memória)
                        </h2>
                        <p className="text-xs text-slate-400">
                          Eventos reais do ciclo do player em {periodLabel}
                        </p>
                      </div>

                      <dl className="grid grid-cols-2 gap-3 font-mono tabular-nums">
                        <div className="rounded-xl bg-[#090B10] border border-white/[0.07] p-3.5">
                          <dt className="text-[11px] text-slate-400">Cliques em Play</dt>
                          <dd className="mt-1 text-xl font-semibold text-white">
                            {telemetry.playClicks}
                          </dd>
                        </div>
                        <div className="rounded-xl bg-[#090B10] border border-white/[0.07] p-3.5">
                          <dt className="text-[11px] text-slate-400">Manifesto / Carga</dt>
                          <dd className="mt-1 text-xl font-semibold text-white">
                            {telemetry.initialLoads}
                          </dd>
                        </div>
                        <div className="rounded-xl bg-[#090B10] border border-white/[0.07] p-3.5">
                          <dt className="text-[11px] text-slate-400">Iniciadas</dt>
                          <dd className="mt-1 text-xl font-semibold text-[#c084fc]">
                            {summary.playsStarted}
                          </dd>
                        </div>
                        <div className="rounded-xl bg-[#090B10] border border-white/[0.07] p-3.5">
                          <dt className="text-[11px] text-slate-400">Concluídas</dt>
                          <dd className="mt-1 text-xl font-semibold text-emerald-400">
                            {summary.playsCompleted}
                          </dd>
                        </div>
                      </dl>
                    </section>

                    <section className="rounded-2xl border border-white/[0.08] bg-[#10131E] p-5 sm:p-6 space-y-4">
                      <div>
                        <h2 className="text-sm font-semibold text-white">
                          Modos de entrega e Slots
                        </h2>
                        <p className="text-xs text-slate-400">
                          Distribuição entre conexão direta, Proxy e Iframe ({periodLabel})
                        </p>
                      </div>

                      <HorizontalMetricBars
                        items={deliveryBars}
                        emptyMessage="Sem eventos de entrega nesta janela."
                      />

                      {slotBars.length > 0 && (
                        <div className="pt-3 border-t border-white/[0.07] space-y-3">
                          <div className="text-xs font-medium text-slate-300">Uso por Slot</div>
                          <HorizontalMetricBars
                            items={slotBars}
                            emptyMessage="Sem uso de slots registrado."
                          />
                        </div>
                      )}
                    </section>
                  </div>

                  {/* Real Catalog & Infrastructure Aggregations */}
                  <section className="rounded-2xl border border-white/[0.08] bg-[#10131E] p-5 sm:p-6 space-y-5">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="flex items-center gap-2.5">
                        <span className="w-8 h-8 rounded-xl bg-[#a855f7]/15 border border-[#a855f7]/30 flex items-center justify-center text-[#c084fc]">
                          <Layers className="w-4 h-4" />
                        </span>
                        <div>
                          <h2 className="text-sm font-semibold text-white">
                            Estatísticas reais do catálogo (Neon)
                          </h2>
                          <p className="text-xs text-slate-400">
                            Agregação em cache de 60s para evitar consultas repetidas ao banco
                          </p>
                        </div>
                      </div>
                      {catalog.databaseConfigured && (
                        <span className="text-[11px] font-mono text-slate-400">
                          Coletado em {formatDateTimePtBr(catalog.loadedAt)}
                        </span>
                      )}
                    </div>

                    {!catalog.databaseConfigured ? (
                      <div className="rounded-xl border border-dashed border-white/10 bg-[#090B10]/70 p-6 text-center text-xs text-slate-400">
                        DATABASE_URL não configurada neste servidor. Conecte o banco Neon para
                        exibir estatísticas reais do catálogo cadastrado.
                      </div>
                    ) : (
                      <>
                        <dl className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3 font-mono tabular-nums">
                          <div className="rounded-xl bg-[#090B10] border border-white/[0.07] p-3.5">
                            <dt className="text-[11px] text-slate-400">Episódios</dt>
                            <dd className="mt-1 text-lg font-semibold text-white">
                              {catalog.totalEpisodes}
                            </dd>
                          </div>
                          <div className="rounded-xl bg-[#090B10] border border-white/[0.07] p-3.5">
                            <dt className="text-[11px] text-slate-400">Animes distintos</dt>
                            <dd className="mt-1 text-lg font-semibold text-white">
                              {catalog.totalAnimes}
                            </dd>
                          </div>
                          <div className="rounded-xl bg-[#090B10] border border-white/[0.07] p-3.5">
                            <dt className="text-[11px] text-slate-400">Novos ({activePeriod})</dt>
                            <dd className="mt-1 text-lg font-semibold text-[#c084fc]">
                              {catalog.episodesAddedInPeriod}
                            </dd>
                          </div>
                          <div className="rounded-xl bg-[#090B10] border border-white/[0.07] p-3.5">
                            <dt className="text-[11px] text-slate-400">Com fallback</dt>
                            <dd className="mt-1 text-lg font-semibold text-emerald-400">
                              {catalog.sourceBreakdown.episodesWithFallback}
                            </dd>
                          </div>
                          <div className="rounded-xl bg-[#090B10] border border-white/[0.07] p-3.5">
                            <dt className="text-[11px] text-slate-400">Pular Opening</dt>
                            <dd className="mt-1 text-lg font-semibold text-slate-200">
                              {catalog.sourceBreakdown.episodesWithOpening}
                            </dd>
                          </div>
                          <div className="rounded-xl bg-[#090B10] border border-white/[0.07] p-3.5">
                            <dt className="text-[11px] text-slate-400">Assets Mux</dt>
                            <dd className="mt-1 text-lg font-semibold text-slate-200">
                              {catalog.mux.available
                                ? `${catalog.mux.readyAssets}/${catalog.mux.totalAssets}`
                                : '—'}
                            </dd>
                          </div>
                        </dl>

                        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5 pt-2">
                          <div className="space-y-3">
                            <h3 className="text-xs font-semibold text-slate-300">
                              Fontes configuradas no catálogo
                            </h3>
                            <HorizontalMetricBars
                              items={catalogFormatBars}
                              emptyMessage="Nenhuma fonte configurada."
                            />
                          </div>

                          <div className="space-y-3">
                            <h3 className="text-xs font-semibold text-slate-300">
                              Animes com mais episódios cadastrados
                            </h3>
                            {catalog.topCatalogAnimes.length === 0 ? (
                              <div className="rounded-xl border border-dashed border-white/10 bg-[#090B10]/70 p-5 text-xs text-slate-400 text-center">
                                Nenhum anime agrupado no catálogo até o momento.
                              </div>
                            ) : (
                              <div className="rounded-xl border border-white/[0.07] bg-[#090B10]/80 divide-y divide-white/[0.06]">
                                {catalog.topCatalogAnimes.map((anime) => (
                                  <div
                                    key={anime.name}
                                    className="px-3.5 py-2.5 flex items-center justify-between gap-3 text-xs"
                                  >
                                    <span className="font-medium text-slate-200 truncate">
                                      {anime.name}
                                    </span>
                                    <span className="font-mono text-slate-400 tabular-nums shrink-0">
                                      {anime.episodeCount} ep.
                                      {anime.dubladoCount > 0 ? ` · ${anime.dubladoCount} dub` : ''}
                                      {anime.legendadoCount > 0
                                        ? ` · ${anime.legendadoCount} leg`
                                        : ''}
                                    </span>
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        </div>
                      </>
                    )}
                  </section>
                </>
              )}

              {activeSection === 'ao-vivo' && (
                <section className="space-y-5">
                  <div className="rounded-2xl border border-[#a855f7]/25 bg-gradient-to-r from-[#141125] via-[#10131E] to-[#10131E] p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                    <div className="space-y-1.5">
                      <div className="flex items-center gap-2 text-xs font-medium text-[#c084fc]">
                        <Tv className="w-4 h-4" />
                        <span>Monitoramento de sessões ativas</span>
                      </div>
                      <h2 className="text-base font-semibold text-white">Espectadores ao vivo</h2>
                      <p className="text-xs text-slate-300 leading-relaxed max-w-3xl">
                        Cada sessão ativa é identificada por um único <code className="font-mono text-[#d8b4fe]">sessionId</code>{' '}
                        consistente para evitar contagem duplicada em atualizações periódicas, sem
                        expor dados pessoais desnecessários (sem IPs, cookies ou identificadores
                        civis).
                      </p>
                    </div>
                    <div className="rounded-xl border border-white/10 bg-[#090B10] px-4 py-3 text-right shrink-0">
                      <div className="text-[11px] text-slate-400">Sessões ativas</div>
                      <div className="text-lg font-semibold font-mono text-slate-400 tabular-nums">
                        Indisponível
                      </div>
                    </div>
                  </div>

                  {/* Structured Table Ready for Real Live Sessions */}
                  <div className="rounded-2xl border border-white/[0.08] bg-[#10131E] overflow-hidden">
                    <div className="overflow-x-auto">
                      <table className="w-full text-left text-xs">
                        <thead className="border-b border-white/[0.08] bg-[#0B0E16] text-slate-400">
                          <tr>
                            <th className="py-3.5 px-4 font-medium">Anime</th>
                            <th className="py-3.5 px-4 font-medium">Episódio</th>
                            <th className="py-3.5 px-4 font-medium">Player utilizado</th>
                            <th className="py-3.5 px-4 font-medium">Idioma</th>
                            <th className="py-3.5 px-4 font-medium">Dispositivo</th>
                            <th className="py-3.5 px-4 font-medium text-right">
                              Tempo de reprodução
                            </th>
                          </tr>
                        </thead>
                        <tbody>
                          <tr>
                            <td colSpan={6} className="p-8 sm:p-10 text-center">
                              <div className="max-w-lg mx-auto space-y-2.5">
                                <Radio className="w-7 h-7 text-[#a855f7]/70 mx-auto" />
                                <h3 className="text-sm font-semibold text-white">
                                  Telemetria ao vivo ainda não conectada
                                </h3>
                                <p className="text-xs text-slate-400 leading-relaxed">
                                  {data.unavailableMetrics.liveSessions.requiredTelemetry}
                                </p>
                              </div>
                            </td>
                          </tr>
                        </tbody>
                      </table>
                    </div>
                  </div>
                </section>
              )}

              {activeSection === 'integridade' && (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <h2 className="text-base font-semibold text-white">
                        Saúde técnica e diagnóstico de streaming
                      </h2>
                      <p className="text-xs text-slate-400">
                        Dados reais sanitizados de <code className="font-mono">/api/playback-diagnostics</code>{' '}
                        ({periodLabel} · {telemetry.periodEventsCount} eventos)
                      </p>
                    </div>

                    <button
                      type="button"
                      onClick={handleClearInMemoryDiagnostics}
                      disabled={clearBusy || telemetry.retainedEventsTotal === 0}
                      className="min-h-[38px] px-3.5 rounded-xl border border-white/10 bg-white/[0.03] hover:bg-white/[0.08] disabled:opacity-45 text-xs font-medium text-slate-200 inline-flex items-center gap-2 cursor-pointer transition-colors"
                    >
                      <Trash2 className="w-3.5 h-3.5 text-slate-400" />
                      <span>Limpar buffer em memória</span>
                    </button>
                  </div>

                  {/* Health KPIs */}
                  <section className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3.5">
                    <div className="rounded-2xl border border-white/[0.08] bg-[#10131E] p-4">
                      <div className="flex items-center justify-between text-xs text-slate-400">
                        <span>Início médio</span>
                        <Gauge className="w-3.5 h-3.5 text-[#c084fc]" />
                      </div>
                      <div className="mt-2 text-lg font-semibold font-mono text-white tabular-nums">
                        {summary.averageStartupMs !== null ? `${summary.averageStartupMs} ms` : '—'}
                      </div>
                    </div>

                    <div className="rounded-2xl border border-white/[0.08] bg-[#10131E] p-4">
                      <div className="flex items-center justify-between text-xs text-slate-400">
                        <span>Carga inicial</span>
                        <Clock className="w-3.5 h-3.5 text-[#c084fc]" />
                      </div>
                      <div className="mt-2 text-lg font-semibold font-mono text-white tabular-nums">
                        {summary.averageInitialLoadMs !== null
                          ? `${summary.averageInitialLoadMs} ms`
                          : '—'}
                      </div>
                    </div>

                    <div className="rounded-2xl border border-white/[0.08] bg-[#10131E] p-4">
                      <div className="text-xs text-slate-400">Buffering</div>
                      <div className="mt-2 text-lg font-semibold font-mono text-amber-300 tabular-nums">
                        {summary.bufferingCount}
                      </div>
                    </div>

                    <div className="rounded-2xl border border-white/[0.08] bg-[#10131E] p-4">
                      <div className="text-xs text-slate-400">Failovers</div>
                      <div className="mt-2 text-lg font-semibold font-mono text-amber-300 tabular-nums">
                        {summary.failoverCount}
                      </div>
                    </div>

                    <div className="rounded-2xl border border-white/[0.08] bg-[#10131E] p-4">
                      <div className="text-xs text-slate-400">Retries HLS</div>
                      <div className="mt-2 text-lg font-semibold font-mono text-slate-200 tabular-nums">
                        {summary.hlsRetryCount}
                      </div>
                    </div>

                    <div className="rounded-2xl border border-white/[0.08] bg-[#10131E] p-4">
                      <div className="flex items-center justify-between text-xs text-slate-400">
                        <span>Recup. HLS OK</span>
                        <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />
                      </div>
                      <div className="mt-2 text-lg font-semibold font-mono text-emerald-400 tabular-nums">
                        {summary.hlsSuccessfulRecoveries}
                      </div>
                    </div>
                  </section>

                  {/* Error Breakdown + HTTP Codes */}
                  <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
                    <section className="rounded-2xl border border-white/[0.08] bg-[#10131E] p-5 space-y-4">
                      <h3 className="text-sm font-semibold text-white">
                        Detalhamento de falhas e códigos HTTP
                      </h3>
                      <dl className="grid grid-cols-2 sm:grid-cols-3 gap-2.5 font-mono text-xs tabular-nums">
                        <div className="rounded-xl bg-[#090B10] border border-white/[0.07] p-3">
                          <dt className="text-slate-400">Erro de rede</dt>
                          <dd className="mt-1 text-base font-semibold text-rose-300">
                            {summary.networkErrors}
                          </dd>
                        </div>
                        <div className="rounded-xl bg-[#090B10] border border-white/[0.07] p-3">
                          <dt className="text-slate-400">Timeout</dt>
                          <dd className="mt-1 text-base font-semibold text-rose-300">
                            {summary.timeoutErrors}
                          </dd>
                        </div>
                        <div className="rounded-xl bg-[#090B10] border border-white/[0.07] p-3">
                          <dt className="text-slate-400">Falha fatal</dt>
                          <dd className="mt-1 text-base font-semibold text-rose-400">
                            {summary.fatalFailures}
                          </dd>
                        </div>
                        <div className="rounded-xl bg-[#090B10] border border-white/[0.07] p-3">
                          <dt className="text-slate-400">Manifesto M3U8</dt>
                          <dd className="mt-1 text-base font-semibold text-amber-300">
                            {summary.manifestLoadErrors}
                          </dd>
                        </div>
                        <div className="rounded-xl bg-[#090B10] border border-white/[0.07] p-3">
                          <dt className="text-slate-400">Segmentos HLS</dt>
                          <dd className="mt-1 text-base font-semibold text-amber-300">
                            {summary.segmentLoadErrors}
                          </dd>
                        </div>
                        <div className="rounded-xl bg-[#090B10] border border-white/[0.07] p-3">
                          <dt className="text-slate-400">403 / 404 / 429 / 5xx</dt>
                          <dd className="mt-1 text-sm font-semibold text-slate-200">
                            {summary.httpErrorsByCode[403]}/{summary.httpErrorsByCode[404]}/
                            {summary.httpErrorsByCode[429]}/{summary.httpErrorsByCode['5xx']}
                          </dd>
                        </div>
                      </dl>
                    </section>

                    <section className="rounded-2xl border border-white/[0.08] bg-[#10131E] p-5 space-y-4">
                      <h3 className="text-sm font-semibold text-white">
                        Fontes com maior incidência de erros
                      </h3>
                      <HorizontalMetricBars
                        items={summary.topErrorCategories.map((cat) => ({
                          id: cat.category,
                          label: cat.label,
                          value: cat.errorCount,
                          secondaryLabel: `${cat.failoverCount} failover · ${cat.fatalFailures} fatal`,
                          tone: 'rose',
                        }))}
                        emptyMessage="Nenhum erro registrado nesta janela de tempo."
                      />
                    </section>
                  </div>

                  {/* Recent Sanitized Events */}
                  <section className="rounded-2xl border border-white/[0.08] bg-[#10131E] p-5 space-y-4">
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="text-sm font-semibold text-white">
                        Eventos recentes sanitizados
                      </h3>
                      <span className="text-xs font-mono text-slate-400 tabular-nums">
                        {telemetry.recentEvents.length} exibidos
                      </span>
                    </div>

                    {telemetry.recentEvents.length === 0 ? (
                      <div className="rounded-xl border border-dashed border-white/10 bg-[#090B10]/70 p-6 text-center text-xs text-slate-400">
                        Nenhum evento registrado nesta janela. Os eventos aparecem automaticamente
                        conforme episódios são reproduzidos no player público.
                      </div>
                    ) : (
                      <div className="max-h-80 overflow-y-auto divide-y divide-white/[0.05] rounded-xl border border-white/[0.07] bg-[#090B10]/80 font-mono text-xs">
                        {telemetry.recentEvents.map((ev, idx) => (
                          <div
                            key={`${ev.sessionId}-${ev.timestamp}-${ev.type}-${idx}`}
                            className="px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2"
                          >
                            <div className="flex flex-wrap items-center gap-2 text-slate-200">
                              <span className="text-[#c084fc] font-medium">{ev.type}</span>
                              <span className="text-slate-600">·</span>
                              <span>
                                {PLAYBACK_SOURCE_CATEGORY_LABELS[ev.sourceCategory]} (Player{' '}
                                {ev.slot})
                              </span>
                              <span className="text-slate-600">·</span>
                              <span className="text-slate-400">{ev.deliveryMode}</span>
                              {ev.httpStatus ? (
                                <span className="text-rose-300">HTTP {ev.httpStatus}</span>
                              ) : null}
                              {ev.errorCode ? (
                                <span className="text-amber-300">{ev.errorCode}</span>
                              ) : null}
                            </div>

                            <div className="text-slate-500 tabular-nums flex items-center gap-3">
                              {ev.durationMs !== undefined && ev.durationMs !== null && (
                                <span>{ev.durationMs} ms</span>
                              )}
                              <span>{formatEpochPtBr(ev.timestamp)}</span>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </section>
                </>
              )}
            </motion.div>
          </AnimatePresence>
        </main>
      </div>
    </div>
  );
}
