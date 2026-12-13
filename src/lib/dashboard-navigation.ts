export type DashboardSection = 'dashboard' | 'estatisticas' | 'ao-vivo' | 'integridade';

export type DashboardPeriod = '24h' | '7d' | '30d';

export interface DashboardRouteSearch {
  secao?: DashboardSection;
  periodo?: DashboardPeriod;
}

const VALID_SECTIONS = new Set<DashboardSection>([
  'dashboard',
  'estatisticas',
  'ao-vivo',
  'integridade',
]);

const VALID_PERIODS = new Set<DashboardPeriod>(['24h', '7d', '30d']);

export function parseDashboardSearch(
  raw: Record<string, unknown> | undefined | null
): DashboardRouteSearch {
  if (!raw || typeof raw !== 'object') {
    return {};
  }

  const result: DashboardRouteSearch = {};

  if (typeof raw.secao === 'string') {
    const cleanSection = raw.secao.trim() as DashboardSection;
    if (VALID_SECTIONS.has(cleanSection) && cleanSection !== 'dashboard') {
      result.secao = cleanSection;
    }
  }

  if (typeof raw.periodo === 'string') {
    const cleanPeriod = raw.periodo.trim() as DashboardPeriod;
    if (VALID_PERIODS.has(cleanPeriod) && cleanPeriod !== '24h') {
      result.periodo = cleanPeriod;
    }
  }

  return result;
}

export function getActiveDashboardSection(search: DashboardRouteSearch): DashboardSection {
  if (search.secao && VALID_SECTIONS.has(search.secao)) {
    return search.secao;
  }
  return 'dashboard';
}

export function getActiveDashboardPeriod(search: DashboardRouteSearch): DashboardPeriod {
  if (search.periodo && VALID_PERIODS.has(search.periodo)) {
    return search.periodo;
  }
  return '24h';
}
