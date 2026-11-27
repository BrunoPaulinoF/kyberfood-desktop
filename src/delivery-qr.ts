/**
 * O QR CODE DO ENTREGADOR NA COMANDA (roteirização, fase 2): o TEXTO do QR e o caminho de
 * volta, do texto lido para o pedido.
 *
 * ESTE ARQUIVO EXISTE DUAS VEZES, IGUAL BYTE A BYTE: `src/lib/delivery-qr.ts` (site) e
 * `kyberfood-desktop/src/delivery-qr.ts` (app do computador, que monta o QR SEM internet).
 * Projetos separados, sem import entre eles; a trava é `delivery-qr.test.ts`. Por isso ele é
 * PURO e não importa nada.
 *
 * O QUE VAI NO QR: `HTTPS://KYBERFOOD.COM.BR/E/<10 hexadecimais>`, tudo em MAIÚSCULAS. QR só de
 * maiúsculas, dígitos e `:/.` cabe no modo ALFANUMÉRICO, que é menor (versão 2, 25 módulos) e
 * lê melhor na impressora térmica. Os 10 hexadecimais são o COMEÇO do UUID do pedido: sem
 * coluna nova, iguais em toda reimpressão, e montáveis por quem só tem o pedido na mão.
 *
 * 10 HEXADECIMAIS NÃO SÃO ÚNICOS NO MUNDO, só PRATICAMENTE únicos por loja (40 bits). Quem
 * procura o pedido pelo código SEMPRE filtra a loja e trata "achou mais de um" como "não achei"
 * (`pickDeliveryQrOrder`): o entregador digita o número do pedido, que é a saída de sempre.
 */

/** O começo do texto do QR. Maiúsculo de propósito (modo alfanumérico do QR). */
export const DELIVERY_QR_URL_PREFIX = 'HTTPS://KYBERFOOD.COM.BR/E/';

/** Quantos hexadecimais do começo do UUID vão no código. */
export const DELIVERY_QR_CODE_LENGTH = 10;

/**
 * O pedido de TESTE (o botão "Testar impressão" e o teste do QR) não é UUID: o id é uma
 * sentinela que nunca vai ao servidor. ESPELHA `TEST_ORDER_ID` de
 * `kyberfood-desktop/src/test-order.ts` (trava em `delivery-qr.test.ts`).
 */
export const DELIVERY_QR_TEST_ORDER_ID = 'kyberfood-teste-de-impressao';

/** O código do pedido de teste: não é hexadecimal, então nunca casa com pedido de verdade. */
export const DELIVERY_QR_TEST_CODE = 'TESTE';

/** Na busca pelo código, pedir DOIS basta para saber se é ambíguo. */
export const DELIVERY_QR_LOOKUP_LIMIT = 2;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODE_RE = /^[0-9A-F]{10}$/;

/** Os 10 hexadecimais (maiúsculos) do começo do UUID do pedido. `null` = id não é UUID. */
export function deliveryQrCode(orderId: string | null | undefined): string | null {
  const id = typeof orderId === 'string' ? orderId.trim() : '';
  if (!UUID_RE.test(id)) return null;
  return id.replace(/-/g, '').slice(0, DELIVERY_QR_CODE_LENGTH).toUpperCase();
}

/**
 * O TEXTO do QR da comanda deste pedido. O pedido de TESTE tem o código próprio; id que não é
 * UUID (e não é o de teste) não tem QR: `null`, e a comanda sai sem ele.
 */
export function deliveryQrText(orderId: string | null | undefined): string | null {
  if (orderId === DELIVERY_QR_TEST_ORDER_ID) return DELIVERY_QR_URL_PREFIX + DELIVERY_QR_TEST_CODE;
  const code = deliveryQrCode(orderId);
  return code ? DELIVERY_QR_URL_PREFIX + code : null;
}

export type ParsedDeliveryQr =
  | { kind: 'test' }
  | {
      kind: 'order';
      /** O código, em maiúsculas. */
      code: string;
      /** A FAIXA de UUID a consultar, junto com a loja: `id >= idFrom` ... */
      idFrom: string;
      /** ... e `id < idTo`. `null` = sem teto (código `FFFFFFFFFF`). */
      idTo: string | null;
    };

/** Soma 1 a um número hexadecimal escrito como texto. `null` = estourou (era todo `F`). */
function incrementHex(hex: string): string | null {
  const digits = hex.split('');
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    const value = parseInt(digits[i], 16);
    if (value < 15) {
      digits[i] = (value + 1).toString(16);
      return digits.join('');
    }
    digits[i] = '0';
  }
  return null;
}

/** O menor UUID que começa com estes 10 hexadecimais (minúsculos, como o Postgres escreve). */
function uuidFloor(code: string): string {
  const hex = (code.toLowerCase() + '0'.repeat(32)).slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Do texto LIDO (o link inteiro do QR, ou só o código, como chega na página `/e/<código>`)
 * para o que procurar. Aceita maiúsculas e minúsculas (a câmera do celular e o navegador mexem
 * na caixa do endereço). `null` = não é QR de comanda nossa ("Esse QR não é de comanda").
 *
 * A consulta que usa a faixa é SEMPRE: `.eq('store_id', loja).gte('id', idFrom)` e, com teto,
 * `.lt('id', idTo)`, com `.limit(DELIVERY_QR_LOOKUP_LIMIT)`; o resultado passa por
 * `pickDeliveryQrOrder`.
 */
export function parseDeliveryQr(raw: string | null | undefined): ParsedDeliveryQr | null {
  let text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return null;
  const upper = text.toUpperCase();
  if (upper.startsWith(DELIVERY_QR_URL_PREFIX)) text = text.slice(DELIVERY_QR_URL_PREFIX.length);
  else if (/^[A-Z][A-Z0-9+.-]*:/.test(upper)) return null;
  const code = text.replace(/\/+$/, '').toUpperCase();
  if (code === DELIVERY_QR_TEST_CODE) return { kind: 'test' };
  if (!CODE_RE.test(code)) return null;
  const next = incrementHex(code.toLowerCase());
  return { kind: 'order', code, idFrom: uuidFloor(code), idTo: next === null ? null : uuidFloor(next) };
}

/**
 * O pedido achado pela faixa: SÓ quando é exatamente um. Nenhum = não achei; mais de um =
 * AMBÍGUO, e ambíguo também é "não achei, use o número do pedido" (escolher um deles seria
 * dar ao entregador a entrega de outra pessoa).
 */
export function pickDeliveryQrOrder<T>(rows: readonly T[] | null | undefined): T | null {
  return Array.isArray(rows) && rows.length === 1 ? rows[0] : null;
}
