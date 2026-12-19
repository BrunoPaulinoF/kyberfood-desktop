/**
 * QUANTAS VEZES O APP CHAMA O SITE (incidente de 18/12/2026, almoço).
 *
 * A proteção automática da Hostinger bloqueia por IP quem manda requisições demais em pouco tempo,
 * e não aceita lista de liberados. Cada computador chamava o site ~8 vezes por minuto (busca de
 * pedidos a cada 10 s + heartbeat a cada 30 s); no pico, somado ao painel aberto na mesma internet,
 * o Point da Costela Monte Aprazível e a Bem Caseira foram barrados (ERR_CONNECTION_TIMED_OUT só no
 * nosso site) e o painel parou de abrir.
 *
 * A busca de pedidos (`/api/orders`) é a GARANTIA de entrega; quem traz o pedido na hora é o realtime,
 * que vai direto ao Supabase. Com o realtime conectado, a busca passa a ser de minuto em minuto; sem
 * ele (caiu, deu erro, ainda não conectou), volta a ser a cada 10 s. Módulo puro: a suíte do web o
 * importa direto (`src/lib/desktop-site-load.test.ts`).
 */

/** Tique do laço da busca de pedidos: o mais rápido que ela roda (realtime fora). */
export const ORDERS_POLL_TICK_MS = 10_000;

/** Com o realtime de pedidos conectado, a busca de segurança roda no máximo uma vez a cada 60 s. */
export const ORDERS_POLL_REALTIME_LIVE_MS = 60_000;

/**
 * A busca de pedidos deve rodar neste tique?
 *
 * Sem realtime vivo, roda em todo tique (o de sempre). Com ele, só quando já passou
 * `ORDERS_POLL_REALTIME_LIVE_MS` desde a última. Relógio que voltou para trás (ajuste do Windows)
 * não pode travar a busca: diferença negativa conta como "passou".
 */
export function shouldPollOrdersNow(now: number, lastPollAt: number, realtimeLive: boolean): boolean {
  if (!realtimeLive) return true;
  const elapsed = now - lastPollAt;
  if (!Number.isFinite(elapsed) || elapsed < 0) return true;
  return elapsed >= ORDERS_POLL_REALTIME_LIVE_MS - 500;
}

/**
 * O status do canal do realtime diz que ele está entregando? Só `SUBSCRIBED` é "vivo"; qualquer
 * outro (`CHANNEL_ERROR`, `TIMED_OUT`, `CLOSED`, desconhecido) volta a busca para 10 s.
 */
export function isRealtimeLiveStatus(status: unknown): boolean {
  return status === 'SUBSCRIBED';
}
