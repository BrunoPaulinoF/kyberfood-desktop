/**
 * DESTRAVAR A IMPRESSORA — a decisão PURA (sem tela, sem Tauri), testada do monorepo em
 * `src/lib/desktop-printer-reset.test.ts`.
 *
 * O botão limpa a fila do Windows da impressora (comando `reset_printer` do Rust) e manda de
 * novo as comandas do KyberFood que estavam PRESAS nela. O app só marca um pedido como
 * impresso quando a fila do Windows ACEITA a comanda — então comanda presa na fila é pedido
 * que o app acha que saiu e não saiu. Para saber de qual pedido era cada documento preso, toda
 * comanda de pedido entra na fila com uma ETIQUETA no nome (`orderDocLabel`), e o Rust devolve
 * as etiquetas do que apagou.
 *
 * Pedido cuja comanda nem chegou a entrar na fila (a impressora recusou) não passa por aqui:
 * ele nunca foi marcado como impresso e a busca de pedidos o imprime sozinha.
 */

/** Prefixo da etiqueta de um pedido no nome do documento. Só ASCII (o Rust filtra o resto). */
const ORDER_LABEL_PREFIX = 'pedido:';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A etiqueta da comanda de um pedido. `undefined` para o que não é pedido de verdade (o teste
 * tem id sentinela, não UUID): sem etiqueta, o documento nunca é reimpresso pelo destravar.
 */
export function orderDocLabel(orderId: string | null | undefined): string | undefined {
  if (typeof orderId !== 'string' || !UUID_PATTERN.test(orderId)) return undefined;
  return `${ORDER_LABEL_PREFIX}${orderId.toLowerCase()}`;
}

/** O id do pedido de uma etiqueta devolvida pelo Rust; `null` se não for etiqueta de pedido. */
export function orderIdFromDocLabel(label: unknown): string | null {
  if (typeof label !== 'string' || !label.startsWith(ORDER_LABEL_PREFIX)) return null;
  const id = label.slice(ORDER_LABEL_PREFIX.length);
  return UUID_PATTERN.test(id) ? id.toLowerCase() : null;
}

export interface PrinterResetReport {
  found: number;
  removed: number;
  unprintedLabels: string[];
  /** Documentos de outros programas que o Windows aceitou imprimir de novo (não apagados). */
  restarted: number;
  remaining: number;
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/** Lê a resposta do Rust sem confiar no formato: campo torto vira zero / lista vazia. */
export function readPrinterResetReport(raw: unknown): PrinterResetReport {
  const data = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const labels = Array.isArray(data.unprintedLabels)
    ? data.unprintedLabels.filter((label): label is string => typeof label === 'string')
    : [];
  return {
    found: count(data.found),
    removed: count(data.removed),
    unprintedLabels: labels,
    restarted: count(data.restarted),
    remaining: count(data.remaining),
  };
}

export interface ResetReprint {
  orderId: string;
  /** Quantas vias estavam presas (nunca mais que as vias configuradas na loja). */
  copies: number;
}

export interface ResetReprintPlan {
  /** Pedidos que o app vai mandar de novo. */
  reprints: ResetReprint[];
  /** Comandas presas de pedidos que não são reimpressos (já concluídos, cancelados ou antigos). */
  skipped: number;
}

/** Pedido preso há mais que isto não sai de novo: papel do almoço saindo à noite é pedido fantasma. */
export const RESET_REPRINT_MAX_AGE_MS = 6 * 60 * 60 * 1000;

/**
 * Quais pedidos reimprimir depois de limpar a fila.
 *
 * Só sai de novo o pedido que AINDA está em aberto na memória do app (o concluído e o
 * cancelado não voltam para a cozinha) e que é recente. Cada via presa vira uma via, com o
 * teto das vias configuradas.
 */
export function planResetReprints(input: {
  labels: readonly string[];
  /** Pedidos em aberto na memória do app: id -> momento de referência (ms) ou null. */
  openOrders: ReadonlyMap<string, number | null>;
  maxCopies: number;
  now: number;
}): ResetReprintPlan {
  const maxCopies = Math.max(1, Math.floor(input.maxCopies) || 1);
  const stuck = new Map<string, number>();
  let skipped = 0;
  for (const label of input.labels) {
    const orderId = orderIdFromDocLabel(label);
    if (!orderId) continue;
    stuck.set(orderId, (stuck.get(orderId) || 0) + 1);
  }
  const reprints: ResetReprint[] = [];
  for (const [orderId, vias] of stuck) {
    if (!input.openOrders.has(orderId)) {
      skipped += 1;
      continue;
    }
    const reference = input.openOrders.get(orderId);
    if (typeof reference === 'number' && input.now - reference > RESET_REPRINT_MAX_AGE_MS) {
      skipped += 1;
      continue;
    }
    reprints.push({ orderId, copies: Math.min(vias, maxCopies) });
  }
  return { reprints, skipped };
}

export interface ResetOutcome {
  /** Documentos apagados da fila, somando as impressoras. */
  removed: number;
  /** Documentos de OUTROS programas que o Windows vai imprimir de novo (não foram apagados). */
  restarted: number;
  /** Documentos que continuaram presos mesmo depois da limpeza. */
  remaining: number;
  /** Pedidos reimpressos com sucesso (número de exibição). */
  reprinted: string[];
  /** Pedidos cuja reimpressão falhou (número de exibição). */
  failed: string[];
  skipped: number;
  /** Impressoras que não deu para abrir (nome e motivo). */
  errors: string[];
}

/**
 * O texto que a pessoa lê no fim. `ok: false` = ainda precisa de alguém olhando a impressora.
 * `canPurgeAll` = vale oferecer o "Apagar tudo da fila" (sobrou documento de outro programa
 * na fila, ou documento que não saiu).
 */
export function describeResetOutcome(outcome: ResetOutcome): { ok: boolean; message: string; canPurgeAll: boolean } {
  const parts: string[] = [];
  if (outcome.errors.length > 0) {
    parts.push(`Não consegui abrir: ${outcome.errors.join('; ')}.`);
  }
  if (outcome.removed === 0 && outcome.restarted === 0 && outcome.remaining === 0 && outcome.errors.length === 0) {
    parts.push('A fila da impressora já estava vazia.');
  } else if (outcome.removed > 0) {
    parts.push(
      outcome.removed === 1
        ? 'Apaguei 1 documento que estava parado na fila.'
        : `Apaguei ${outcome.removed} documentos que estavam parados na fila.`,
    );
  }
  if (outcome.reprinted.length > 0) {
    parts.push(
      outcome.reprinted.length === 1
        ? `Mandei de novo a comanda do pedido ${outcome.reprinted[0]}.`
        : `Mandei de novo as comandas dos pedidos ${outcome.reprinted.join(', ')}.`,
    );
  }
  if (outcome.restarted > 0) {
    parts.push(
      (outcome.restarted === 1
        ? 'Tinha 1 documento de outro programa na fila: não apaguei, pedi ao Windows para imprimir de novo.'
        : `Tinha ${outcome.restarted} documentos de outros programas na fila: não apaguei, pedi ao Windows para imprimir de novo.`)
        + ' Se a impressora continuar parada, use "Apagar tudo da fila".',
    );
  }
  if (outcome.failed.length > 0) {
    parts.push(
      `Não saiu de novo: ${outcome.failed.join(', ')}. Confira se a impressora está ligada, com papel e com o cabo conectado.`,
    );
  }
  if (outcome.skipped > 0) {
    parts.push(
      outcome.skipped === 1
        ? '1 comanda presa era de pedido antigo ou já finalizado e não foi reimpressa.'
        : `${outcome.skipped} comandas presas eram de pedidos antigos ou já finalizados e não foram reimpressas.`,
    );
  }
  if (outcome.remaining > 0) {
    parts.push(
      'Ainda ficou documento preso que o Windows não deixou apagar. Desligue e ligue a impressora; se continuar, reinicie o computador.',
    );
  }
  if (outcome.reprinted.length === 0 && outcome.failed.length === 0 && outcome.remaining === 0 && outcome.errors.length === 0 && outcome.restarted === 0) {
    parts.push('Pedido que ainda não tinha saído é impresso sozinho em instantes.');
  }
  const ok = outcome.failed.length === 0 && outcome.remaining === 0 && outcome.errors.length === 0;
  return { ok, message: parts.join(' '), canPurgeAll: outcome.restarted > 0 || outcome.remaining > 0 || outcome.failed.length > 0 };
}
