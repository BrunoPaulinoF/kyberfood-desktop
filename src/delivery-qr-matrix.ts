/**
 * A MATRIZ do QR do entregador (uma string de '0'/'1' por linha), no formato que o bloco `qr`
 * da comanda leva ao desenhador (`Block::Qr` de `receipt_raster.rs` no app do computador e
 * `deliveryQrRasterBytes` no servidor, para o celular).
 *
 * ESTE ARQUIVO EXISTE DUAS VEZES, IGUAL BYTE A BYTE: `src/lib/delivery-qr-matrix.ts` e
 * `kyberfood-desktop/src/delivery-qr-matrix.ts` (trava em `delivery-qr.test.ts`). Separado de
 * `delivery-qr.ts` de propósito: só quem DESENHA o QR carrega o gerador (`qrcode-generator`),
 * e o montador da comanda do painel (`desktop-print-config.ts`) continua sem ele.
 *
 * Modo ALFANUMÉRICO e correção M: o texto do QR é só maiúsculas, dígitos e `:/.`, e cabe na
 * versão 2 (25 módulos), que a térmica desenha com módulo de 5 pontos nos dois papéis.
 */
import qrcode from 'qrcode-generator';

const ALPHANUMERIC_RE = /^[0-9A-Z $%*+\-./:]+$/;

/** `null` = não dá para desenhar (texto vazio ou fora do alfanumérico): a comanda sai sem QR. Nunca lança. */
export function deliveryQrModules(text: string | null | undefined): string[] | null {
  const data = typeof text === 'string' ? text : '';
  if (!data || !ALPHANUMERIC_RE.test(data)) return null;
  try {
    const qr = qrcode(0, 'M');
    qr.addData(data, 'Alphanumeric');
    qr.make();
    const size = qr.getModuleCount();
    const rows: string[] = [];
    for (let row = 0; row < size; row += 1) {
      let modules = '';
      for (let col = 0; col < size; col += 1) modules += qr.isDark(row, col) ? '1' : '0';
      rows.push(modules);
    }
    return rows.length > 0 ? rows : null;
  } catch {
    return null;
  }
}
