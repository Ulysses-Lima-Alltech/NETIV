/**
 * Módulos entregues além do escopo da Fase 1 do contrato.
 *
 * Lista usada quando a variável de ambiente NETIV_MODULOS_ATIVOS não existe.
 * Aqui todos estão ativos. Remova da lista o que não foi contratado. Os dados e o código permanecem intactos.
 *
 * NETIV_MODULOS_ATIVOS: "todos", "nenhum" ou nomes separados por vírgula
 * (ex.: "disparo_lote,dashboard"). Quando definida, vale mais que esta lista.
 */
export const EXTRA_MODULES = [
  'disparo_lote',
  'dashboard',
  'followup_visita',
  'followup_sem_empreendimento',
  'leads',
  'agenda',
  'corretores',
  'mobile',
  'transcricao_audio',
  'custos_ia',
  'acessos',
] as const;

export type ExtraModule = (typeof EXTRA_MODULES)[number];

export const DEFAULT_ACTIVE_MODULES: readonly ExtraModule[] = [...EXTRA_MODULES];

export function getActiveModules(raw = process.env.NETIV_MODULOS_ATIVOS): ExtraModule[] {
  const value = String(raw ?? '').trim().toLowerCase();
  if (!value) return [...DEFAULT_ACTIVE_MODULES];
  if (value === 'todos') return [...EXTRA_MODULES];
  if (value === 'nenhum') return [];
  const requested = new Set(value.split(',').map((item) => item.trim()));
  return EXTRA_MODULES.filter((module) => requested.has(module));
}

/** Com o módulo "acessos" fora do ar, só estas contas entram com usuário e senha. */
export const CENTRAL_ACCESS_USERNAMES = ['ulysses', 'qmape'] as const;

/** Não afeta o login vindo do CRM (SSO), que não usa senha. */
export function canUsePasswordLogin(username: string | null): boolean {
  if (isModuleActive('acessos')) return true;
  return CENTRAL_ACCESS_USERNAMES.some((item) => item === username?.toLowerCase());
}

export function isModuleActive(module: ExtraModule): boolean {
  return getActiveModules().includes(module);
}
