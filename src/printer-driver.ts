/**
 * IMPRESSORA SIMPLES (texto puro): quem decide é a OPÇÃO da loja, `simplePrinter` do painel
 * (`desktop_print_config.simplePrinter`, entregue pelo heartbeat e guardada em disco), nunca mais o
 * driver do Windows sozinho.
 *
 * POR QUE MUDOU (30/11/2026): a versão de 28/11 ligava o modo simples por conta própria em todo
 * driver "Generic / Text Only". Mas o driver genérico só repassa os bytes: quem aceita ou não o
 * QR e o negrito é a IMPRESSORA. A Lucas Pizzaria imprime QR, negrito e linhas pelo driver
 * genérico e passou a receber a comanda pobre. Agora toda impressora nasce COMPLETA; o teste de
 * impressão sai com o QR, a implantação vê a foto e, se saiu sujeira (Urmet Daruma em modo nativo
 * da Cid Lanches: "!" no começo das linhas, QR virando "9 99 999"), liga a opção.
 *
 * O DRIVER SÓ VALE NA TRANSIÇÃO: enquanto o app não recebeu NENHUMA resposta com a opção (app
 * recém-atualizado antes do 1º heartbeat, sem nada no disco, ou servidor antigo que não manda o
 * campo), vale a decisão da versão anterior pelo driver — assim a Cid Lanches não imprime lixo no
 * primeiro pedido depois da atualização. Com `true`/`false` explícito, o driver não decide nada.
 *
 * Ponto único da decisão (`decideSimplePrinter`): o Rust só OBEDECE ao `plainText: true`.
 * Trava: src/lib/desktop-text-only-printer.test.ts.
 */

/** Como a impressora vai receber a comanda. É também o `printer_mode` que vai no heartbeat. */
export type PrinterMode = 'text_only' | 'escpos';

/**
 * Nomes do driver genérico, já normalizados (`normalizeDriverName`). O nome do DRIVER é
 * "Generic / Text Only" também no Windows em português (o que se traduz é o nome da FILA,
 * "Genérico / Somente Texto"); a forma traduzida fica aqui para o caso de o lojista ter
 * instalado um driver com esse nome.
 */
const TEXT_ONLY_DRIVER_NAMES = new Set(['generic / text only', 'generico / somente texto']);

function normalizeDriverName(driver: string): string {
  return driver
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s*\/\s*/g, ' / ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** O driver é o "Generic / Text Only"? `null`/vazio (não deu para ler) = não. */
export function isTextOnlyPrinterDriver(driver: string | null | undefined): boolean {
  if (typeof driver !== 'string') return false;
  const normalized = normalizeDriverName(driver);
  return normalized !== '' && TEXT_ONLY_DRIVER_NAMES.has(normalized);
}

export function printerModeForDriver(driver: string | null | undefined): PrinterMode {
  return isTextOnlyPrinterDriver(driver) ? 'text_only' : 'escpos';
}

/**
 * Colunas do TEXTO montado no modo simples: a Daruma imprime ~47 das 48 colunas do 80 mm, então
 * o texto sai com 46 (folga de uma). O 58 mm (32) fica como está.
 */
export const TEXT_ONLY_COLUMNS_80MM = 46;

export function textOnlyColumns(paperWidth: number): number {
  return paperWidth === 32 ? 32 : TEXT_ONLY_COLUMNS_80MM;
}

/**
 * A comanda vai em TEXTO PURO? A opção da loja manda; sem opção conhecida (`undefined`), o driver
 * decide como na versão anterior (só na transição). `null`/vazio no driver = completa.
 */
export function decideSimplePrinter(option: boolean | undefined, driver: string | null | undefined): boolean {
  if (option === true) return true;
  if (option === false) return false;
  return isTextOnlyPrinterDriver(driver);
}
