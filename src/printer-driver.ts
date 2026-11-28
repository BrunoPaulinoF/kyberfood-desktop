/**
 * MODO SIMPLES AUTOMÁTICO pela impressora: o que ela aceita é decidido pelo DRIVER do Windows
 * (lido pelo Rust, `get_printer_driver` → `GetPrinterW` nível 2), nunca por uma opção manual.
 *
 * POR QUE: a Urmet Daruma da Cid Lanches (28/11/2026) estava no driver "Generic / Text Only"
 * em modo NATIVO Daruma (não ESC/POS). Ela imprimia o "!" de cada `GS !` no começo das linhas,
 * o QR raster como lixo ("9 99 999"), recusava o modo gráfico e quebrava a linha de 48 colunas
 * ("R$ 30,0" / "0"). Nesse driver a comanda vai em TEXTO PURO (`plain_text` no `print_receipt`
 * do Rust: sem ESC/GS, sem raster, sem QR, sem corte) e com 46 colunas no papel de 80 mm.
 *
 * REGRA 4/5 DO CLAUDE.md: driver diferente, driver vazio ou leitura que falhou (`null`) = a
 * comanda de HOJE, byte a byte. Só o nome do driver genérico, sem diferenciar maiúsculas nem
 * acento, liga o modo simples.
 *
 * Ponto único da decisão: o Rust só OBEDECE ao `plainText: true` que o App manda.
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
