/**
 * "COM QUEM SAIU?" no app do computador: a leitura das respostas do servidor e o PRÉ-FILTRO de
 * quando perguntar. PURO: sem React, sem rede, sem import. O app é outro projeto (sem import
 * daqui para o web); o web testa este arquivo DIRETO, em `src/lib/desktop-courier-dispatch.test.ts`.
 *
 * Quem decide é o servidor: a lista é `GET /api/desktop/couriers` e o "saiu" com entregador é
 * `POST /api/orders/[id]/status` (`courierId` só com `status: 'delivering'`; ausente = o de hoje).
 * A regra dona de "pode ir com um entregador?" é `canAssignOrderToCourier` (web). Aqui o pré-filtro é
 * CONSERVADOR: na dúvida, manda como hoje e o servidor confere o resto. O teste de paridade garante
 * que tudo o que o app pergunta, o servidor aceita.
 */

export interface CourierOption {
  id: string;
  name: string;
  onStreet: boolean;
}

export interface PendingStop {
  stopId: string;
  orderId: string;
  orderNumber: string;
}

export type PreviousAnswer = { decision: 'join' } | { decision: 'delivered'; stopIds: string[] };

export type CourierListReply = { kind: 'ask'; couriers: CourierOption[] } | { kind: 'send' };

export type CourierStatusReply =
  | { kind: 'ok'; warnings: string[] }
  | { kind: 'decide'; pending: PendingStop[]; changed: boolean }
  /** 502: o status MUDOU e só o PDV falhou. `text` = a frase do PDV, o "Pedido saiu com ..." e os avisos (como o web). */
  | { kind: 'partial'; text: string }
  /** Recusa: `text` = a frase do servidor (ou a de fallback) seguida dos avisos que ele mandou. */
  | { kind: 'refused'; text: string };

/** Textos fixos da janela (o teste lê daqui, e a janela também). */
export const COURIER_TEXTS = {
  title: 'Com quem saiu?',
  noCourier: 'Sem entregador (decido depois)',
  cancel: 'Cancelar',
  empty: 'Nenhum entregador ativo. Cadastre em Entregadores no painel.',
  deliveredAll: 'Sim, já entregou todas',
  join: 'Ainda está com ele: juntar',
} as const;

/** Prazo da LISTA (uma leitura leve no clique). Estourou = o "saiu" de hoje, sem pergunta. */
export const COURIER_LIST_DEADLINE_MS = 6_000;

/**
 * Prazo do POST com entregador (`courierId`). Passou disso a janela FECHA, a lista é relida e NADA é
 * reenviado: o pedido pode já ter saído.
 */
export const COURIER_SEND_DEADLINE_MS = 20_000;
/** Frase do estouro do prazo (o pedido pode ter saído). */
export const COURIER_SEND_TIMEOUT_TEXT = 'O pedido pode ter saído. Confira na lista antes de tentar de novo.';
/** Frase de falha sem resposta (não chegou ao servidor ou a conexão caiu no meio). */
export const COURIER_SEND_NO_CONNECTION_TEXT = 'Sem conexão ao atualizar o status. Confira na lista antes de tentar de novo.';
/** Frase do toque repetido de um pedido que já espera a vez da janela (não é silencioso). */
export const COURIER_QUEUED_TEXT = 'Este pedido já está esperando a vez de "Com quem saiu?".';
/** Frase de quando a fila de "Com quem saiu?" já está no teto. */
export const COURIER_QUEUE_FULL_TEXT = 'Há muitos pedidos esperando "Com quem saiu?". Responda os que já estão na tela.';
/** Quantos pedidos podem esperar a vez da janela (o teto segura a memória; o lojista responde antes). */
export const COURIER_QUEUE_MAX = 20;

/**
 * O sinal do heartbeat (`routing: 'on'`): a roteirização da loja está ligada. Qualquer outra coisa
 * (campo ausente, `off`, `unknown`, servidor antigo, corpo ilegível) = `null` = o "saiu" de hoje.
 */
export function readRoutingSignal(body: unknown): 'on' | null {
  return obj(body)?.routing === 'on' ? 'on' : null;
}

/** Origens de pedido que não são entrega nossa (o teste confere com `IFOOD_ORDER_SOURCE` e `OD_CHANNEL_ORDER_SOURCE` do web). */
export const IFOOD_SOURCE = 'ifood';
export const OD_CHANNEL_SOURCE = 'opendelivery_channel';

/** Só estes status podem sair com um entregador (o mesmo conjunto de `canAssignOrderToCourier`). */
const ASSIGNABLE_STATUSES = ['confirmed', 'preparing', 'delivering'];

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : null);
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const present = (v: unknown): boolean => v !== undefined && v !== null && v !== '';
const at = (value: unknown, ...path: string[]): unknown => {
  let cur: unknown = value;
  for (const key of path) {
    const o = obj(cur);
    if (!o) return undefined;
    cur = o[key];
  }
  return cur;
};
const numero = (n: string) => (n ? `#${n}` : 'Pedido');

/**
 * `GET /api/desktop/couriers`. SÓ `routing: 'on'` com a lista pergunta. Desligada, "não consegui
 * ler", erro, 404 (servidor antigo) ou qualquer resposta fora do formato = `send` (o "saiu" de hoje).
 */
export function readCourierListReply(status: number, body: unknown): CourierListReply {
  const b = obj(body);
  if (status !== 200 || !b || b.routing !== 'on' || !Array.isArray(b.couriers)) return { kind: 'send' };
  const couriers: CourierOption[] = [];
  for (const row of b.couriers) {
    const r = obj(row);
    const id = str(r?.id);
    const name = str(r?.name);
    if (r && id && name) couriers.push({ id, name, onStreet: r.onStreet === true });
  }
  return { kind: 'ask', couriers };
}

/** As frases de "o que houve" que o servidor manda junto de um sucesso (sem token, sem telefone). */
function warningsOf(b: Obj): string[] {
  const out: string[] = [];
  const courierWarning = str(b.courierWarning);
  if (courierWarning) out.push(courierWarning);
  if (Array.isArray(b.previousStops)) {
    for (const row of b.previousStops) {
      const r = obj(row);
      const warning = str(r?.warning);
      if (warning) out.push(`${numero(str(r?.orderNumber) ?? '')}: ${warning}`);
    }
  }
  return out;
}

function pendingOf(value: unknown): PendingStop[] {
  if (!Array.isArray(value)) return [];
  const out: PendingStop[] = [];
  for (const row of value) {
    const r = obj(row);
    const stopId = str(r?.stopId);
    const orderId = str(r?.orderId);
    if (r && stopId && orderId) out.push({ stopId, orderId, orderNumber: str(r.orderNumber) ?? '' });
  }
  return out;
}

/**
 * `POST /api/orders/[id]/status` com `status: 'delivering'`. 409 + `needsDecision` = "as anteriores
 * foram entregues?"; 2xx com `success` = saiu; 502 = o status mudou e só o PDV falhou; o resto é
 * recusa com a frase do servidor.
 */
// Textos do painel web (`readStatusCourierReply` em `routing-client.ts`). A paridade é TESTADA: o teste
// compara o texto final daqui com o que o web monta para o mesmo corpo.
const PDV_FAILURE_TEXT = 'O pedido saiu, mas o sistema da cozinha (PDV) não recebeu a mudança. Confira no PDV.';
const STATUS_FALLBACK_TEXT = 'Não foi possível atualizar o status do pedido. Tente novamente.';

function saiuLine(courierName: string | null): string {
  return courierName ? `Pedido saiu com ${courierName}.` : 'Pedido avançado para "Saiu para entrega".';
}

/**
 * `POST /api/orders/[id]/status` com `status: 'delivering'`. 409 + `needsDecision` = "as anteriores
 * foram entregues?"; 2xx com `success` = saiu (com os avisos, se houver); 502 = o status mudou e só o
 * PDV falhou (frase do PDV + avisos); o resto é recusa (frase do servidor + avisos). Os avisos vêm na
 * recusa e no 502 também: é onde o lojista mais precisa deles ("não saiu, mas ficou na saída de João").
 */
export function readCourierStatusReply(status: number, body: unknown): CourierStatusReply {
  const b = obj(body) ?? {};
  if (status === 409 && b.needsDecision === true) {
    return { kind: 'decide', pending: pendingOf(b.pending), changed: b.pendingChanged === true };
  }
  const warnings = warningsOf(b);
  if (status >= 200 && status < 300 && b.success === true) return { kind: 'ok', warnings };
  // 502 da NOSSA API (com JSON): o status mudou e só o PDV não recebeu. Sem JSON, nem chegou.
  if (status === 502 && str(b.error)) {
    const courierName = str(obj(b.courier)?.name);
    return { kind: 'partial', text: [saiuLine(courierName), PDV_FAILURE_TEXT, ...warnings].join(' ') };
  }
  return { kind: 'refused', text: [str(b.error) ?? STATUS_FALLBACK_TEXT, ...warnings].join(' ') };
}

/** Um pedido que já buscou a lista de entregadores e espera a vez da janela "Com quem saiu?". */
export interface CourierQueueItem {
  orderId: string;
  orderNumber: string;
  couriers: CourierOption[];
}

/**
 * Entra na fila SEM repetir o pedido e até o teto. A ordem é a de chegada (quem tocou antes, abre antes).
 * `already`: o pedido já está na fila (nada muda). `full`: a fila está no teto (nada entra).
 */
export function enqueueCourierAsk(
  queue: CourierQueueItem[],
  item: CourierQueueItem,
): { queue: CourierQueueItem[]; result: 'queued' | 'already' | 'full' } {
  if (queue.some((q) => q.orderId === item.orderId)) return { queue, result: 'already' };
  if (queue.length >= COURIER_QUEUE_MAX) return { queue, result: 'full' };
  return { queue: [...queue, item], result: 'queued' };
}

/**
 * O PRÓXIMO da fila que ainda pode sair: `canStillAsk` diz se o pedido aceita "Saiu" agora (status e
 * as regras de `shouldAskCourier`). Quem já não aceita é DESCARTADO sem aviso (o lojista mudou o pedido
 * por outro caminho); `discarded` traz os ids para soltar a trava de cada um.
 */
export function nextCourierAsk(
  queue: CourierQueueItem[],
  canStillAsk: (orderId: string) => boolean,
): { next: CourierQueueItem | null; queue: CourierQueueItem[]; discarded: string[] } {
  const discarded: string[] = [];
  let rest = queue;
  while (rest.length > 0) {
    const [head, ...tail] = rest;
    rest = tail;
    if (canStillAsk(head.orderId)) return { next: head, queue: rest, discarded };
    discarded.push(head.orderId);
  }
  return { next: null, queue: [], discarded };
}

/** "João ainda está na rua com: #1232, #1233. Já entregou esses?" (o mesmo texto do painel web). */
export function previousStopsQuestion(courierName: string, pending: PendingStop[], changed: boolean): string {
  const who = courierName.trim() || 'O entregador';
  const prefix = changed ? 'A lista mudou. ' : '';
  if (pending.length === 0) return `${prefix}${who} ainda está na rua com outras entregas.`;
  const numbers = pending.map((p) => numero(p.orderNumber)).join(', ');
  return `${prefix}${who} ainda está na rua com: ${numbers}. ${pending.length === 1 ? 'Já entregou esse?' : 'Já entregou esses?'}`;
}

/** O que o app enxerga do pedido para decidir (o `Order` do App cabe aqui). */
export interface CourierOrderFacts {
  status?: string | null;
  notes?: string | null;
  delivery_address?: string | null;
  payment_method?: string | null;
  payment_status?: string | null;
  source?: string | null;
  metadata?: unknown;
}

/**
 * Pergunta "com quem?" ANTES de mandar o "saiu"? Só para pedido de ENTREGA que o app reconhece como
 * nosso. `pickup` e `dineIn` vêm do App (`isPickupOrder` e `orderTableName`, as mesmas da tela).
 * Na dúvida = FALSE: o pedido sai como hoje, sem o campo do entregador.
 */
export function shouldAskCourier(order: CourierOrderFacts, facts: { pickup: boolean; dineIn: boolean }): boolean {
  if (!ASSIGNABLE_STATUSES.includes(String(order.status ?? ''))) return false;
  if (facts.pickup || facts.dineIn) return false;
  const md = order.metadata;
  // Mesa e salão: a marca do pedido de salão e a própria mesa (mesmo que o App não a tenha lido).
  if (at(md, 'dine_in') === true || present(at(md, 'table'))) return false;
  if ((order.notes ?? '').trim().toUpperCase().startsWith('COMER NO LOCAL')) return false;
  if (!str(order.delivery_address)) return false;
  // PIX online ainda não pago, e PIX (chave) que espera o comprovante.
  if (order.payment_method === 'pix' && order.payment_status !== 'paid') return false;
  if (present(at(md, 'pix_key_proof'))) return false;
  // iFood e canal de venda: a entrega é deles.
  if (order.source === IFOOD_SOURCE || order.source === OD_CHANNEL_SOURCE) return false;
  if (present(at(md, 'ifood', 'order_id')) || present(at(md, 'od_channel', 'order_id'))) return false;
  // Corrida de central (motoboy de fora): qualquer sinal de corrida pode estar viva. Não se decide aqui.
  if (['delivery_id', 'claim_at', 'no_response_at', 'uncertain_at', 'external_id'].some((k) => present(at(md, 'logistics', k)))) return false;
  return true;
}
