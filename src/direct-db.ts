/**
 * O APP FALA DIRETO COM O BANCO; O SITE É RESERVA (incidentes de 18/12 e 19/12/2026).
 *
 * A proteção automática da Hostinger bloqueia por IP e não aceita lista de liberados. Com o IP da
 * loja barrado, tudo o que o app fazia PELO SITE parava: a batida ("conectado"), a busca de pedidos
 * de segurança e a marca de comanda impressa (Point da Costela Monte Aprazível e Bem Caseira em
 * 18/12, Leleco Lanches em 19/12). O app já falava com o Supabase direto (realtime, fila de
 * reimpressão); estas três chamadas periódicas agora vão pelo mesmo caminho:
 *
 *  - batida: RPC `desktop_app_beat` (grava a presença, devolve `config_rev`);
 *  - busca de pedidos: RPC `desktop_orders_poll` (o MESMO contrato do GET /api/orders);
 *  - comanda impressa: RPC `desktop_mark_receipt_printed`.
 *
 * Cada uma cai para a rota do site quando o banco direto falha (função ainda não publicada, erro,
 * prazo), então nenhum dos dois caminhos sozinho derruba o app.
 *
 * O SITE CONTINUA DONO DA CONFIGURAÇÃO de impressão (QR do entregador cruzado com a roteirização,
 * nota fiscal, tempos médios): o app só vai buscá-la em `/api/desktop/heartbeat` quando a impressão
 * digital (`config_rev`) muda, e de `SITE_SYNC_INTERVAL_MS` em `SITE_SYNC_INTERVAL_MS`. Era uma
 * chamada por minuto; passa a ser uma a cada 5 min. Com o site fora do alcance, a configuração fica
 * a última conhecida (já gravada no computador) e a comanda segue saindo.
 *
 * Módulo puro (sem Tauri nem Supabase): a suíte do web o importa direto
 * (`src/lib/desktop-direct-db.test.ts`).
 */

/** Nomes das funções do banco. Espelho da migração `20270114090000_desktop_app_direct_db.sql`. */
export const DIRECT_BEAT_RPC = 'desktop_app_beat';
export const DIRECT_ORDERS_POLL_RPC = 'desktop_orders_poll';
export const DIRECT_RECEIPT_PRINTED_RPC = 'desktop_mark_receipt_printed';

/** Com a batida direta funcionando, o app vai ao site buscar a configuração no máximo a cada 5 min. */
export const SITE_SYNC_INTERVAL_MS = 5 * 60_000;

/** Ida ao site que FALHOU (com a batida direta de pé): a próxima tentativa espera 2 min. */
export const SITE_SYNC_RETRY_MS = 2 * 60_000;

/** Prazo de cada chamada direta ao banco (a espera pelo token pode prender; ver `burst-guard.ts`). */
export const DIRECT_CALL_DEADLINE_MS = 20_000;

export interface SiteSyncState {
  /** Quando o site respondeu pela última vez (0 = ainda não nesta sessão). */
  lastOkAt: number;
  /** Quando a última ida ao site FALHOU (0 = a última deu certo, ou nunca tentou). */
  lastFailedAt: number;
  /** A impressão digital que valia quando a configuração foi aplicada. */
  appliedRev: string | null;
}

export const INITIAL_SITE_SYNC: SiteSyncState = { lastOkAt: 0, lastFailedAt: 0, appliedRev: null };

/**
 * Esta batida precisa ir ao site?
 *
 * - Batida direta FALHOU: sim, sempre. O site é a reserva da presença, no ritmo de sempre.
 * - Ida ao site falhou há menos de `SITE_SYNC_RETRY_MS`: não (site barrado não é martelado).
 * - Ainda não respondeu nesta sessão, a impressão digital mudou, ou passou o intervalo: sim.
 * Relógio que voltou para trás (ajuste do Windows) conta como "passou".
 */
export function shouldSyncSiteNow(input: {
  now: number;
  directOk: boolean;
  configRev: string | null;
  state: SiteSyncState;
}): boolean {
  const { now, directOk, configRev, state } = input;
  if (!directOk) return true;
  if (state.lastFailedAt > 0) {
    const sinceFail = now - state.lastFailedAt;
    if (Number.isFinite(sinceFail) && sinceFail >= 0 && sinceFail < SITE_SYNC_RETRY_MS) return false;
  }
  if (state.lastOkAt <= 0) return true;
  if (configRev !== null && configRev !== state.appliedRev) return true;
  const elapsed = now - state.lastOkAt;
  if (!Number.isFinite(elapsed) || elapsed < 0) return true;
  return elapsed >= SITE_SYNC_INTERVAL_MS - 500;
}

/** O estado depois de uma ida ao site. Falha não apaga o que já estava aplicado. */
export function nextSiteSyncState(
  state: SiteSyncState,
  result: { ok: boolean; now: number; configRev: string | null },
): SiteSyncState {
  if (!result.ok) return { ...state, lastFailedAt: result.now };
  return { lastOkAt: result.now, lastFailedAt: 0, appliedRev: result.configRev ?? state.appliedRev };
}

/** A resposta da batida direta. Só `ok === true` conta; qualquer outra coisa é "falhou". */
export function readBeatReply(data: unknown): { ok: boolean; configRev: string | null } {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { ok: false, configRev: null };
  const raw = data as Record<string, unknown>;
  if (raw.ok !== true) return { ok: false, configRev: null };
  return { ok: true, configRev: typeof raw.config_rev === 'string' && raw.config_rev ? raw.config_rev : null };
}

/**
 * A resposta da busca direta de pedidos, no contrato do GET /api/orders. `null` = não serve (a
 * busca cai para o site): sem `success === true`, sem a lista, ou sem o relógio do banco.
 */
export function readDirectOrdersReply<T = unknown>(
  data: unknown,
): { orders: T[]; serverTime: string; delta?: boolean; deltaLimit?: number } | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const raw = data as Record<string, unknown>;
  if (raw.success !== true || !Array.isArray(raw.orders)) return null;
  if (typeof raw.serverTime !== 'string' || !Number.isFinite(Date.parse(raw.serverTime))) return null;
  return {
    orders: raw.orders as T[],
    serverTime: raw.serverTime,
    ...(raw.delta === true ? { delta: true } : {}),
    ...(typeof raw.deltaLimit === 'number' ? { deltaLimit: raw.deltaLimit } : {}),
  };
}

/** A marca de comanda impressa foi aceita pelo banco? (`already_marked` também é sucesso.) */
export function isReceiptMarkAccepted(data: unknown): boolean {
  return !!data && typeof data === 'object' && !Array.isArray(data) && (data as Record<string, unknown>).ok === true;
}

/**
 * O erro da chamada direta é de SESSÃO (token vencido ou inválido)? Aí quem resolve é o relogin
 * automático, como no 401 do site. Reconhece pelo status HTTP e pelos códigos do PostgREST.
 */
export function isDirectAuthError(error: unknown, status?: number | null): boolean {
  if (status === 401) return true;
  if (!error || typeof error !== 'object') return false;
  const raw = error as { code?: unknown; message?: unknown };
  if (raw.code === 'PGRST301' || raw.code === 'PGRST303') return true;
  return typeof raw.message === 'string' && /jwt expired|invalid jwt/i.test(raw.message);
}
