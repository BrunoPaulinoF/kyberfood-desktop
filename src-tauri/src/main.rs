// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod receipt_raster;
// Impressão pela API do Windows, sem PowerShell (ver o cabeçalho do arquivo).
#[cfg(target_os = "windows")]
mod win_print;
// Credencial do relogin cifrada pela DPAPI do Windows (ver o cabeçalho do arquivo).
#[cfg(target_os = "windows")]
mod win_secret;

use printpdf::*;
use serde::{Deserialize, Serialize};
use std::fs::File;
use std::io::BufWriter;

#[derive(Debug, Serialize, Deserialize)]
pub struct PrinterInfo {
    name: String,
    is_default: bool,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct PrintOptions {
    printer_name: Option<String>,
    width: Option<i32>,
}

/// Lista as impressoras disponíveis.
///
/// Vem de `EnumPrintersW` (a API do próprio Windows), não mais de uma consulta WMI rodada
/// por um PowerShell oculto — ver o cabeçalho de `win_print.rs` para o porquê.
///
/// `async`: com impressora de REDE desligada, o `EnumPrintersW` pode demorar a responder, e
/// um comando síncrono roda na thread PRINCIPAL — a janela inteira congelaria junto.
#[tauri::command(async)]
fn get_printers() -> Vec<PrinterInfo> {
    #[cfg(target_os = "windows")]
    {
        win_print::list_printers()
            .into_iter()
            .map(|(name, is_default)| PrinterInfo { name, is_default })
            .collect()
    }

    // macOS/Linux são só ambiente de desenvolvimento: não há spooler do Windows para
    // consultar, e o caminho antigo (PowerShell) também devolvia lista vazia aqui.
    #[cfg(not(target_os = "windows"))]
    {
        Vec::new()
    }
}

/// Transliteração para ASCII: impressoras térmicas usam por padrão uma página de
/// código (CP437/CP850/…) que varia por modelo, então acentos "crus" saem como
/// lixo em alguns aparelhos. Convertendo para ASCII a comanda é SEMPRE legível em
/// qualquer impressora — prioridade nº 1 do app (imprimir de forma confiável).
/// Trocamos fidelidade de acento por robustez: comanda de cozinha não precisa de acento.
fn to_ascii_bytes(text: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(text.len());
    for ch in text.chars() {
        if ch.is_ascii() {
            // Só ASCII IMPRIMÍVEL (0x20–0x7E). Bytes de controle vindos de um campo do
            // pedido (nome, endereço, observação) seriam COMANDOS para a impressora:
            // "ESC = 0" a deseleciona (o spooler aceita os jobs e nada mais imprime),
            // "GS V" corta a comanda no meio e "ESC p" abre a gaveta de dinheiro.
            // A quebra de linha legítima é emitida por build_escpos, nunca pelo conteúdo.
            let byte = ch as u8;
            out.push(if (0x20..=0x7E).contains(&byte) { byte } else { b' ' });
            continue;
        }
        let mapped: &[u8] = match ch {
            'á' | 'à' | 'â' | 'ã' | 'ä' | 'å' => b"a",
            'é' | 'è' | 'ê' | 'ë' => b"e",
            'í' | 'ì' | 'î' | 'ï' => b"i",
            'ó' | 'ò' | 'ô' | 'õ' | 'ö' => b"o",
            'ú' | 'ù' | 'û' | 'ü' => b"u",
            'ç' => b"c",
            'ñ' => b"n",
            'ý' | 'ÿ' => b"y",
            'Á' | 'À' | 'Â' | 'Ã' | 'Ä' | 'Å' => b"A",
            'É' | 'È' | 'Ê' | 'Ë' => b"E",
            'Í' | 'Ì' | 'Î' | 'Ï' => b"I",
            'Ó' | 'Ò' | 'Ô' | 'Õ' | 'Ö' => b"O",
            'Ú' | 'Ù' | 'Û' | 'Ü' => b"U",
            'Ç' => b"C",
            'Ñ' => b"N",
            'ª' => b"a",
            'º' | '°' => b"o",
            '–' | '—' => b"-",
            '“' | '”' | '„' => b"\"",
            '‘' | '’' | '‚' => b"'",
            '…' => b"...",
            '•' => b"*",
            '\u{00A0}' => b" ", // espaço inquebrável
            _ => b"?",
        };
        out.extend_from_slice(mapped);
    }
    out
}

/// Prefixo (STX) que o front usa para marcar uma linha em DESTAQUE.
///
/// É um caractere de CONTROLE de propósito: o front limpa os caracteres de controle do
/// conteúdo do pedido ANTES de aplicar esta marca, então nenhum campo escrito pelo cliente
/// (nome, observação) consegue forjar uma linha em negrito.
/// ESPELHA RECEIPT_EMPHASIS_PREFIX de src/lib/desktop-print-config.ts no app web.
const EMPHASIS_PREFIX: char = '\u{0002}';

/// Prefixo (ETX) de linha ENORME: negrito + LARGURA e altura dupla. Só a HORA MARCADA usa
/// (pedido do lojista, 08/10/2026: na letra "grande" o destaque comum tem a mesma altura do
/// corpo e a equipe não lia o agendamento). O front já monta essa linha com METADE das
/// colunas, por isso a largura dupla não estoura o papel.
/// ESPELHA RECEIPT_HUGE_PREFIX de src/lib/desktop-print-config.ts no app web.
const HUGE_PREFIX: char = '\u{0003}';

/// Separa a marca de destaque do texto da linha: (texto, destaque, enorme).
fn split_emphasis(line: &str) -> (&str, bool, bool) {
    if let Some(rest) = line.strip_prefix(HUGE_PREFIX) {
        return (rest, true, true);
    }
    match line.strip_prefix(EMPHASIS_PREFIX) {
        Some(rest) => (rest, true, false),
        None => (line, false, false),
    }
}

/// Monta o buffer de bytes ESC/POS da comanda a partir do texto já formatado
/// (linhas montadas pelo front, com largura de coluna correta). Isto é o que
/// impressoras térmicas entendem nativamente — sem depender de PDF nem driver GDI.
fn build_escpos(content: &str, font_pt: f64) -> Vec<u8> {
    let mut bytes: Vec<u8> = Vec::new();

    // ESC @ — inicializa a impressora (limpa buffer, volta ao estado padrão).
    bytes.extend_from_slice(&[0x1B, 0x40]);

    // Tamanho da fonte configurado no painel (pequena/normal/grande). Escolhemos
    // variações que PRESERVAM a contagem de colunas (para o alinhamento montado
    // pelo front continuar válido): Fonte B (menor) / Fonte A / altura dupla.
    if font_pt <= 7.5 {
        bytes.extend_from_slice(&[0x1B, 0x4D, 0x01]); // ESC M 1 -> Fonte B (compacta)
    } else {
        bytes.extend_from_slice(&[0x1B, 0x4D, 0x00]); // ESC M 0 -> Fonte A (padrão)
    }
    // Altura base: "grande" sai em altura DUPLA e "extragrande" em altura TRIPLA. Guardamos
    // o valor para RESTAURAR depois de cada linha em destaque — sem isso a comanda inteira
    // herdaria o destaque.
    //
    // Só a ALTURA cresce (nibble baixo do GS !); a largura fica em 1x nos três tamanhos,
    // porque largura dupla mudaria a contagem de colunas e quebraria todo o alinhamento
    // montado pelo front.
    let base_size: u8 = if font_pt >= 15.0 {
        0x02 // altura tripla
    } else if font_pt >= 11.0 {
        0x01 // altura dupla
    } else {
        0x00
    };
    bytes.extend_from_slice(&[0x1D, 0x21, base_size]); // GS ! -> altura (largura normal)

    // O DESTAQUE NUNCA PODE SAIR MENOR QUE O CORPO. Ele era um `GS ! 0x01` fixo, e em
    // "extragrande" — onde o corpo já é altura tripla — isso ENCOLHERIA justamente a linha
    // que a cozinha precisa enxergar de longe (o tipo do pedido, as observações).
    let emphasis_size: u8 = if base_size > 0x01 { base_size } else { 0x01 };

    // Corpo: cada linha do texto vira bytes ASCII + avanço de linha (LF).
    // Linha prefixada por EMPHASIS_PREFIX sai em NEGRITO + ALTURA DUPLA: é o tipo do
    // pedido (entrega/retirada) e as observações, que a cozinha precisa enxergar de longe.
    // Só a ALTURA dobra — largura dupla mudaria a contagem de colunas e quebraria todo o
    // alinhamento montado pelo front.
    // Linha ENORME: largura dupla (nibble alto 0x10) + a altura do destaque.
    let huge_size: u8 = 0x10 | emphasis_size;

    for line in content.lines() {
        let (text, strong, huge) = split_emphasis(line);
        if strong {
            bytes.extend_from_slice(&[0x1B, 0x45, 0x01]); // ESC E 1 -> negrito
            let size = if huge { huge_size } else { emphasis_size };
            bytes.extend_from_slice(&[0x1D, 0x21, size]); // GS ! -> tamanho do destaque
        }
        bytes.extend_from_slice(&to_ascii_bytes(text));
        // O LF vai AINDA em altura dupla de propósito: é ele que reserva o espaço vertical
        // da linha alta. Só depois voltamos ao estado base.
        bytes.push(b'\n');
        if strong {
            bytes.extend_from_slice(&[0x1B, 0x45, 0x00]); // negrito off
            bytes.extend_from_slice(&[0x1D, 0x21, base_size]); // volta à altura base
        }
    }

    // Avança o papel para o conteúdo sair além da lâmina antes do corte.
    bytes.extend_from_slice(b"\n\n\n\n");
    // GUILHOTINA: dois comandos de corte, para cortar em qualquer impressora térmica.
    // GS V 66 0 — corte parcial do ESC/POS (Epson, Elgin, Bematech...).
    bytes.extend_from_slice(&[0x1D, 0x56, 0x42, 0x00]);
    // ESC m — o corte "antigo", que a Daruma (DR700/DR800) entende quando ignora o GS V (Cid
    // Lanches, 18/12/2026: imprimia certo e não cortava). Quem já cortou no GS V corta de novo
    // no MESMO ponto (o papel não andou); quem não tem guilhotina ignora os dois.
    bytes.extend_from_slice(&[0x1B, 0x6D]);

    bytes
}

/// A comanda em TEXTO PURO, para a impressora no driver "Generic / Text Only" (o front decide
/// pelo driver, `printer-driver.ts`, e pede com `plain_text: true`).
///
/// POR QUE: a Urmet Daruma em modo NATIVO (Cid Lanches, 28/11/2026) não fala ESC/POS — ela
/// imprimia o "!" de cada `GS !`, o QR raster como lixo e o corte. Aqui não sai NENHUM byte de
/// comando: nem `ESC @`, nem `ESC M`, nem `ESC E`/`GS !` (a marca de destaque é tirada e a
/// linha sai como texto), nem `GS V`. No fim, só o avanço e o corte `ESC m` (a guilhotina da
/// Daruma nativa; quem não tem guilhotina ignora e rasga na serrilha). O corpo
/// passa pelo MESMO `to_ascii_bytes` (bytes de controle do pedido continuam virando espaço).
fn escpos_plain_text(content: &str) -> Vec<u8> {
    let mut bytes: Vec<u8> = Vec::new();
    for line in content.lines() {
        let (text, _, _) = split_emphasis(line);
        bytes.extend_from_slice(&to_ascii_bytes(text));
        bytes.push(b'\n');
    }
    // O papel avança além da lâmina/serrilha da tampa.
    bytes.extend_from_slice(b"\n\n\n\n\n\n");
    // GUILHOTINA: só o ESC m, o corte que a Daruma em modo nativo entende (o GS V ela imprimia
    // como lixo). Nenhum outro comando entra aqui. Sem guilhotina, a impressora ignora.
    bytes.extend_from_slice(&[0x1B, 0x6D]);
    bytes
}

/// O DRIVER da impressora escolhida (ver `win_print::printer_driver`). `None` = não deu para
/// ler, e o front imprime como HOJE. `async` pelo mesmo motivo do `get_printers` (impressora de
/// rede desligada demora a responder).
#[tauri::command(async)]
fn get_printer_driver(printer_name: Option<String>) -> Option<String> {
    let printer = printer_name.filter(|p| !p.trim().is_empty())?;
    #[cfg(target_os = "windows")]
    {
        win_print::printer_driver(&printer)
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = printer;
        None
    }
}

/// Fallback: gera um PDF e o entrega ao leitor padrão pelo verbo `printto` do Windows.
/// Depende de haver um leitor de PDF associado (nem sempre presente) — por isso é o
/// PLANO B, usado só quando a impressão RAW falha (ex.: impressora não-térmica).
#[cfg(target_os = "windows")]
fn print_via_pdf(printer: &str, content: &str, width: i32, font_pt: f64) -> Result<(), String> {
    let temp_path = render_receipt_pdf(content, width, font_pt)?;
    win_print::print_document(printer, &temp_path)
}

/// Gera o PDF da comanda (usado pelo fallback do Windows e pela impressão via lp
/// no macOS/Linux durante o desenvolvimento). Retorna o caminho do arquivo.
fn render_receipt_pdf(content: &str, width: i32, font_pt: f64) -> Result<std::path::PathBuf, String> {
    let paper_width_mm: f64 = if width > 40 { 80.0 } else { 58.0 };
    let font_pt: f64 = font_pt.clamp(6.0, 16.0);
    let line_height: f64 = font_pt * 0.5;

    // Linha em destaque também sai maior e em negrito no PDF: este caminho é o fallback
    // das impressoras que não falam ESC/POS, e nelas a comanda tem que ficar igual.
    const EMPHASIS_SCALE: f64 = 1.4;
    // Linha ENORME (hora marcada): ela já vem com metade das colunas, então cabe no dobro.
    const HUGE_SCALE: f64 = 2.0;
    let scale_of = |strong: bool, huge: bool| -> f64 {
        if huge {
            HUGE_SCALE
        } else if strong {
            EMPHASIS_SCALE
        } else {
            1.0
        }
    };

    let lines: Vec<(&str, bool, bool)> = content.lines().map(split_emphasis).collect();
    let content_height_mm: f64 = lines
        .iter()
        .map(|(_, strong, huge)| line_height * scale_of(*strong, *huge))
        .sum();
    let page_height_mm: f64 = content_height_mm + 20.0;

    let (doc, page1, layer1) =
        PdfDocument::new("Receipt", Mm(paper_width_mm), Mm(page_height_mm), "Layer 1");
    let current_layer = doc.get_page(page1).get_layer(layer1);
    let font = doc
        .add_builtin_font(BuiltinFont::Courier)
        .map_err(|e| e.to_string())?;
    let font_bold = doc
        .add_builtin_font(BuiltinFont::CourierBold)
        .map_err(|e| e.to_string())?;

    let mut y_pos: f64 = page_height_mm - 8.0;
    for (text, strong, huge) in lines {
        let scale = scale_of(strong, huge);
        let face = if strong { &font_bold } else { &font };
        current_layer.use_text(text, font_pt * scale, Mm(2.0), Mm(y_pos), face);
        y_pos -= line_height * scale;
        if y_pos < 3.0 {
            break;
        }
    }

    let temp_path = std::env::temp_dir().join("kyberfood_receipt.pdf");
    doc.save(&mut BufWriter::new(
        File::create(&temp_path).map_err(|e| e.to_string())?,
    ))
    .map_err(|e| e.to_string())?;

    Ok(temp_path)
}

/// Print receipt to specified printer.
///
/// Estratégia (Windows): impressão RAW/ESC-POS direto no spooler primeiro — é o
/// caminho confiável, rápido e sem dependências (não precisa de leitor de PDF).
/// Só se ele falhar caímos para o PDF + PrintTo. No macOS/Linux (dev) usamos lp.
///
/// `async` + `PRINT_LOCK`: ver o comentário de `PRINT_LOCK`.
#[tauri::command(async)]
fn print_receipt(
    printer_name: Option<String>,
    content: String,
    width: Option<i32>,
    font_size: Option<f64>,
    plain_text: Option<bool>,
    doc_label: Option<String>,
) -> Result<(), String> {
    let _guard = lock_printing();
    let _label = DocLabel::set(doc_label);
    print_receipt_impl(printer_name, content, width, font_size, plain_text == Some(true))
}

/// Etiqueta do documento na fila do Windows durante UMA impressão (o id do pedido). É por ela
/// que o "Destravar impressora" (`reset_printer`) sabe de qual pedido era a comanda que ficou
/// presa. Criada DEPOIS do cadeado e limpa no `Drop`: comanda sem etiqueta (teste, setor,
/// fechamento) nunca herda a do pedido anterior.
struct DocLabel;

impl DocLabel {
    fn set(label: Option<String>) -> DocLabel {
        #[cfg(target_os = "windows")]
        win_print::set_document_label(label);
        #[cfg(not(target_os = "windows"))]
        let _ = label;
        DocLabel
    }
}

impl Drop for DocLabel {
    fn drop(&mut self) {
        #[cfg(target_os = "windows")]
        win_print::set_document_label(None);
    }
}

/// O resultado do "Destravar impressora" de UMA impressora (ver `win_print::reset_printer`).
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct PrinterResetReport {
    found: u32,
    removed: u32,
    unprinted_labels: Vec<String>,
    restarted: u32,
    remaining: u32,
}

/// DESTRAVAR A IMPRESSORA: limpa a fila do Windows da impressora e devolve as comandas do
/// KyberFood que estavam presas sem sair — o front reimprime. NÃO toma o cadeado da
/// impressão de propósito: se uma impressão estiver pendurada (é o caso em que o botão é
/// usado), esperar por ela travaria justamente o destravar.
#[tauri::command(async)]
fn reset_printer(printer_name: Option<String>, purge_all: Option<bool>) -> Result<PrinterResetReport, String> {
    let printer = match printer_name {
        Some(p) if !p.trim().is_empty() => p,
        _ => return Err("Nenhuma impressora configurada".to_string()),
    };
    #[cfg(target_os = "windows")]
    {
        // Só o `true` explícito apaga os documentos de outros programas.
        let report = win_print::reset_printer(&printer, purge_all == Some(true))?;
        Ok(PrinterResetReport {
            found: report.found,
            removed: report.removed,
            unprinted_labels: report.unprinted_labels,
            restarted: report.restarted,
            remaining: report.remaining,
        })
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (printer, purge_all);
        Ok(PrinterResetReport { found: 0, removed: 0, unprinted_labels: Vec::new(), restarted: 0, remaining: 0 })
    }
}

/// UMA impressão por vez, e FORA da thread principal.
///
/// Os dois comandos de impressão eram SÍNCRONOS, e comando síncrono do Tauri roda na thread
/// PRINCIPAL: enquanto o spooler respondia (ou, no plano B, enquanto o leitor de PDF não
/// fechava — até 2 minutos, `PDF_WAIT_TIMEOUT_MS`), a janela congelava inteira, o
/// `renderer_alive` parava de responder e o vigia (`RENDERER_SILENCE_RELOAD_SECS`) RECARREGAVA
/// a página no meio da impressão — e a comanda podia sair de novo depois do recarregamento.
///
/// Com `async` os comandos rodam fora da thread principal, e aí duas impressões podem correr
/// AO MESMO TEMPO. O plano B grava o PDF num caminho FIXO (`kyberfood_receipt.pdf`): em
/// paralelo, uma comanda sobrescreveria a outra antes de o leitor abri-la. Este cadeado
/// mantém a ordem de antes — uma de cada vez —, sem prender a janela.
///
/// Só os COMANDOS tomam o cadeado; as funções `_impl` não. `print_receipt_graphic` cai no
/// texto chamando `print_receipt_impl` direto: tomar o cadeado ali de novo travaria a si
/// mesmo (o `Mutex` da std não é reentrante).
static PRINT_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn lock_printing() -> std::sync::MutexGuard<'static, ()> {
    // Cadeado "envenenado" (uma impressão anterior entrou em pânico) não pode parar todas as
    // comandas seguintes: o `()` protegido não tem estado a corromper.
    PRINT_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn print_receipt_impl(
    printer_name: Option<String>,
    content: String,
    width: Option<i32>,
    font_size: Option<f64>,
    plain_text: bool,
) -> Result<(), String> {
    // Sem impressora configurada não há para onde imprimir — a antiga "Default"
    // era fictícia e falhava silenciosamente. Erro claro para o front exibir.
    let printer = match printer_name {
        Some(p) if !p.trim().is_empty() => p,
        _ => return Err("Nenhuma impressora configurada".to_string()),
    };

    // Width: 32 chars for 58mm, 48 chars for 80mm
    let receipt_width_chars = width.unwrap_or(32);
    let font_pt: f64 = font_size.unwrap_or(9.0);

    #[cfg(target_os = "windows")]
    {
        // 1) Caminho confiável: RAW/ESC-POS direto no spooler. `plain_text` (só o `true`
        // explícito do front) = impressora no driver Genérico/Somente Texto: texto puro.
        let raw_bytes = if plain_text { escpos_plain_text(&content) } else { build_escpos(&content, font_pt) };
        match win_print::send_raw(&printer, &raw_bytes) {
            Ok(()) => return Ok(()),
            Err(raw_err) => {
                // 2) Fallback: PDF + PrintTo (impressoras não-térmicas / sem ESC/POS).
                match print_via_pdf(&printer, &content, receipt_width_chars, font_pt) {
                    Ok(()) => return Ok(()),
                    Err(pdf_err) => {
                        return Err(format!(
                            "Falha ao imprimir. RAW: {} | PDF: {}",
                            raw_err, pdf_err
                        ));
                    }
                }
            }
        }
    }

    // On macOS/Linux, use lp command (usado no desenvolvimento).
    #[cfg(not(target_os = "windows"))]
    {
        let _ = plain_text;
        let temp_path = render_receipt_pdf(&content, receipt_width_chars, font_pt)?;
        // "-d" e o nome da impressora precisam ser argv SEPARADOS —
        // "-d nome" em um único argumento não é reconhecido pelo lp.
        let output = std::process::Command::new("lp")
            .args(["-d", printer.as_str(), temp_path.to_str().unwrap()])
            .output()
            .map_err(|e| e.to_string())?;

        if !output.status.success() {
            return Err(String::from_utf8_lossy(&output.stderr).to_string());
        }
        Ok(())
    }
}

/// Imprime a comanda em MODO GRÁFICO: o documento estruturado (JSON de blocos, ver
/// `receipt_raster.rs`) é desenhado como imagem com a fonte embutida e enviado como bitmap
/// raster ESC/POS. É o que troca a fonte estreita da impressora por uma letra legível.
///
/// `fallback_content` é a MESMA comanda em texto (o formato do modo de sempre): se o
/// spooler recusar o RAW gráfico, a comanda sai pelo caminho de texto — perder a fonte
/// bonita é degradação; perder a comanda é a cozinha sem o pedido.
#[tauri::command(async)]
fn print_receipt_graphic(
    printer_name: Option<String>,
    layout: String,
    fallback_content: String,
    width: Option<i32>,
    font_size: Option<f64>,
    doc_label: Option<String>,
) -> Result<(), String> {
    let _guard = lock_printing();
    let _label = DocLabel::set(doc_label);
    print_receipt_graphic_impl(printer_name, layout, fallback_content, width, font_size)
}

fn print_receipt_graphic_impl(
    printer_name: Option<String>,
    layout: String,
    fallback_content: String,
    width: Option<i32>,
    font_size: Option<f64>,
) -> Result<(), String> {
    let printer = match printer_name {
        Some(p) if !p.trim().is_empty() => p,
        _ => return Err("Nenhuma impressora configurada".to_string()),
    };
    let receipt_width_chars = width.unwrap_or(48);
    let font_pt: f64 = font_size.unwrap_or(9.0);

    // QR DO ENTREGADOR: um bloco `qr` com defeito não derruba mais a comanda inteira para o
    // modo texto — ela sai no gráfico, igual, sem o QR (`build_escpos_graphic_qr_optional`).
    #[cfg(target_os = "windows")]
    {
        let graphic_err = match receipt_raster::build_escpos_graphic_qr_optional(&layout, receipt_width_chars, font_pt) {
            Ok(bytes) => match win_print::send_raw(&printer, &bytes) {
                Ok(()) => return Ok(()),
                Err(e) => e,
            },
            Err(e) => e,
        };
        // Degrada para o modo texto (RAW de texto e, falhando também, PDF).
        return print_receipt_impl(Some(printer), fallback_content, Some(receipt_width_chars), Some(font_pt), false)
            .map_err(|text_err| format!("Grafico: {} | {}", graphic_err, text_err));
    }

    #[cfg(not(target_os = "windows"))]
    {
        // No desenvolvimento (macOS/Linux) não há spooler RAW: valida o layout e cai no PDF
        // de texto, como o modo de sempre.
        receipt_raster::build_escpos_graphic_qr_optional(&layout, receipt_width_chars, font_pt)?;
        print_receipt_impl(Some(printer), fallback_content, Some(receipt_width_chars), Some(font_pt), false)
    }
}

/// Os bytes da comanda do MODO TEXTO com o QR do ENTREGADOR entre o texto e o corte: UMA
/// comanda, UM corte; sem QR é exatamente `build_escpos`. A regra (o encaixe, a falha do QR
/// ENGOLIDA, as quebras de linha do fim) mora em `receipt_raster::escpos_text_with_qr`, onde o
/// `cargo test` de `raster-tests` a executa; aqui só se entrega o montador do texto.
fn build_escpos_with_qr(content: &str, font_pt: f64, qr: Option<&[String]>, width_cols: i32) -> Vec<u8> {
    receipt_raster::escpos_text_with_qr(content, qr, width_cols, |text| build_escpos(text, font_pt))
}

/// Imprime a comanda em MODO TEXTO com o QR do ENTREGADOR no fim (roteirização, fase 2).
///
/// É um comando NOVO de propósito: `print_receipt` só imprime texto e corta, e o app antigo
/// continua chamando só ele. O front só chama este quando a comanda leva o QR; sem QR a
/// chamada é a de sempre, byte a byte.
///
/// O PDF de reserva (impressora que não fala ESC/POS) sai SEM o QR: é só texto.
#[tauri::command(async)]
fn print_receipt_with_qr(
    printer_name: Option<String>,
    content: String,
    width: Option<i32>,
    font_size: Option<f64>,
    qr: Option<Vec<String>>,
    doc_label: Option<String>,
) -> Result<(), String> {
    let _guard = lock_printing();
    let _label = DocLabel::set(doc_label);
    print_receipt_with_qr_impl(printer_name, content, width, font_size, qr)
}

fn print_receipt_with_qr_impl(
    printer_name: Option<String>,
    content: String,
    width: Option<i32>,
    font_size: Option<f64>,
    qr: Option<Vec<String>>,
) -> Result<(), String> {
    let printer = match printer_name {
        Some(p) if !p.trim().is_empty() => p,
        _ => return Err("Nenhuma impressora configurada".to_string()),
    };
    let receipt_width_chars = width.unwrap_or(32);
    let font_pt: f64 = font_size.unwrap_or(9.0);

    #[cfg(target_os = "windows")]
    {
        let raw_bytes = build_escpos_with_qr(&content, font_pt, qr.as_deref(), receipt_width_chars);
        match win_print::send_raw(&printer, &raw_bytes) {
            Ok(()) => return Ok(()),
            Err(raw_err) => match print_via_pdf(&printer, &content, receipt_width_chars, font_pt) {
                Ok(()) => return Ok(()),
                Err(pdf_err) => {
                    return Err(format!("Falha ao imprimir. RAW: {} | PDF: {}", raw_err, pdf_err));
                }
            },
        }
    }

    // No desenvolvimento (macOS/Linux) não há spooler RAW: monta os bytes (o mesmo caminho) e
    // imprime o PDF de texto, como o modo de sempre.
    #[cfg(not(target_os = "windows"))]
    {
        let _ = build_escpos_with_qr(&content, font_pt, qr.as_deref(), receipt_width_chars);
        print_receipt_impl(Some(printer), content, Some(receipt_width_chars), Some(font_pt), false)
    }
}

/// Imprime UMA via do CUPOM FISCAL (DANFE NFC-e) em MODO GRÁFICO: linhas em grade de colunas
/// (bloco `mono`) e o QR Code desenhado como imagem (bloco `qr`, matriz pronta do front), com
/// corte no fim (`build_escpos_graphic`). Quem chama faz uma chamada por via.
///
/// SEM CAIR NO MODO TEXTO, ao contrário da comanda: a fonte da impressora não desenha o QR, e
/// cupom fiscal sem QR não vale como documento. Falhou o raster → erro → o job fica `failed` e
/// o painel oferece o plano B (cupom no navegador / link pelo WhatsApp).
///
/// Mesmo cadeado e mesma thread da comanda (`async` + `PRINT_LOCK`): cupom e comanda saem na
/// MESMA impressora, uma impressão por vez, sem prender a janela.
#[tauri::command(async)]
fn print_fiscal_receipt(printer_name: Option<String>, layout: String, width: Option<i32>) -> Result<(), String> {
    let _guard = lock_printing();
    print_fiscal_receipt_impl(printer_name, layout, width)
}

/// Fonte base passada ao raster: o cupom só usa `mono`/`qr`/`rule`, que têm medida própria;
/// o valor só mexe no `space` (que o cupom não emite).
const FISCAL_RECEIPT_FONT_PT: f64 = 9.0;

fn print_fiscal_receipt_impl(printer_name: Option<String>, layout: String, width: Option<i32>) -> Result<(), String> {
    let printer = match printer_name {
        Some(p) if !p.trim().is_empty() => p,
        _ => return Err("Nenhuma impressora configurada".to_string()),
    };
    let receipt_width_chars = if width == Some(32) { 32 } else { 48 };
    let bytes = receipt_raster::build_escpos_graphic(&layout, receipt_width_chars, FISCAL_RECEIPT_FONT_PT)?;

    #[cfg(target_os = "windows")]
    {
        win_print::send_raw(&printer, &bytes)
    }

    // No desenvolvimento (macOS/Linux) não há spooler RAW, e o PDF de texto não leva o QR:
    // valida o layout (acima) e recusa em voz alta, em vez de "imprimir" um cupom sem QR.
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (printer, bytes);
        Err("Cupom fiscal so imprime pelo spooler do Windows (modo grafico)".to_string())
    }
}

// O COMANDO `test_printer` SAIU DAQUI, e ele era um SEGUNDO montador de comanda.
//
// Ele mandava quatro linhas fixas ("TESTE DE IMPRESSAO / Impressora funcionando!") — texto
// que nenhuma comanda de verdade usa, na largura 32 e na fonte 9 cravadas no código, ou seja
// ignorando o papel e a fonte que o lojista configurou no painel. Provava que a impressora
// respondia e não provava nada sobre a comanda que ela ia imprimir.
//
// Hoje o teste é um PEDIDO SIMULADO montado no front (`src/test-order.ts`) e impresso pelo
// MESMO `printOrder` da comanda automática: mesma largura, mesma fonte, mesmo modo gráfico.
// Não reintroduza um caminho de teste próprio aqui — dois códigos para o mesmo documento
// divergem sempre, e o modo de falhar é o teste passar enquanto a comanda de verdade sai
// errada.

use tauri::{CustomMenuItem, Manager, SystemTray, SystemTrayEvent, SystemTrayMenu, SystemTrayMenuItem};
use tauri_plugin_autostart::{ManagerExt, MacosLauncher};

/// Última vez que a interface deu sinal de vida (comando `renderer_alive`, chamado a cada
/// 15s pelo React).
///
/// POR QUE ISTO EXISTE: este app passa a vida ESCONDIDO na bandeja (fecha em `window.hide()`
/// e inicia com `--minimized`). Toda a operação — heartbeat que mantém a IA atendendo,
/// realtime dos pedidos, impressão da comanda — roda dentro do WebView2, e o Chromium
/// congela/estrangula os timers de uma janela oculta. Quando isso acontece o app CONTINUA
/// aberto e logado, mas para de bater o heartbeat: em 5 min o servidor dá a loja como
/// offline e a IA deixa de atender. Foi exatamente o que aconteceu em 26/07/2026.
///
/// A defesa principal é desligar o throttling do WebView2 (ver `main`). Este watchdog é a
/// segunda linha: roda numa THREAD NATIVA, imune a qualquer congelamento do webview, e
/// ressuscita a interface se ela parar de dar sinal.
struct RendererWatchdog {
    last_ping: std::sync::Mutex<std::time::Instant>,
}

/// Pasta da reserva. Ela é DELIBERADAMENTE o nome do produto, e NÃO o identificador do
/// pacote (`com.kyberfood.desktop`) — ver `device_state_path`.
const DEVICE_STATE_DIR: &str = "KyberFood";

/// Estado do DISPOSITIVO guardado FORA do WebView (impressora, som, sessão).
///
/// POR QUE EXISTE: as configurações do app e a credencial do relogin automático vivem no
/// `localStorage`, que no Windows fica em `%LOCALAPPDATA%\<identificador do pacote>` — o
/// Tauri FORÇA esse caminho para o WebView2 (`manager.rs`, "in Windows, we need to force a
/// data_directory"). Reinstalar o app pode levar essa pasta junto, e aí a loja acorda
/// deslogada, sem ninguém ter clicado em Sair.
///
/// ONDE ELA MORA, E POR QUE ISSO É O PONTO INTEIRO DESTE ARQUIVO:
/// o desinstalador do NSIS apaga, quando a caixa "excluir os dados do aplicativo" está
/// marcada, EXATAMENTE duas pastas — `$APPDATA\<identificador>` e
/// `$LOCALAPPDATA\<identificador>` (ver a Section Uninstall em `installer.nsi`). A versão
/// anterior desta reserva usava `app_config_dir()`, que é `%APPDATA%\<identificador>`: ou
/// seja, ela morava na pasta IRMÃ que o mesmo `if` apagava, e era destruída pelo mesmo
/// clique que destruía o `localStorage`. A reserva existia e não protegia nada.
///
/// Por isso o caminho agora é `%APPDATA%\KyberFood` — fora das duas pastas que o
/// desinstalador conhece. Trava de regressão: `desktop-login-persistence.test.ts` no
/// monorepo, que confere os DOIS lados (este arquivo e o `installer.nsi`).
///
/// A CONTRAPARTIDA, explícita: marcar "excluir os dados do aplicativo" ao desinstalar não
/// apaga mais a credencial. É a regra do produto — a conta só sai pelo botão Sair, que
/// apaga esta reserva (`clearCredentials`). Quem quiser mesmo tirar a conta da máquina
/// clica em Sair antes de desinstalar.
///
/// O conteúdo é o mesmo que já estava no `localStorage` — inclusive as credenciais, no
/// mesmo nível de proteção de antes (a pasta de perfil do usuário do Windows). Não é
/// segredo novo exposto: é o mesmo segredo, num lugar que sobrevive.
fn device_state_path() -> Result<std::path::PathBuf, String> {
    let dir = tauri::api::path::config_dir()
        .ok_or_else(|| "diretorio de configuracao indisponivel".to_string())?
        .join(DEVICE_STATE_DIR);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("device-state.json"))
}

/// Onde a reserva morava antes (dentro de `%APPDATA%\<identificador>`). Só é LIDA, para
/// migrar quem já tem o arquivo lá; nada é gravado neste caminho.
fn legacy_device_state_path(app: &tauri::AppHandle) -> Option<std::path::PathBuf> {
    app.path_resolver()
        .app_config_dir()
        .map(|dir| dir.join("device-state.json"))
}

/// Lê o estado guardado. Ausência de arquivo NÃO é erro: é o primeiro uso.
///
/// Sem achar no lugar novo, tenta o ANTIGO e o COPIA para o novo — senão quem já tinha
/// reserva continuaria com ela na pasta que o desinstalador apaga, e a correção só valeria
/// para quem fizesse login de novo.
#[tauri::command]
fn read_device_state(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let path = device_state_path()?;
    match std::fs::read_to_string(&path) {
        Ok(text) => return Ok(Some(text)),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(err) => return Err(err.to_string()),
    }

    let Some(legacy) = legacy_device_state_path(&app) else {
        return Ok(None);
    };
    match std::fs::read_to_string(&legacy) {
        Ok(text) => {
            // Migração best-effort: falhar aqui não pode esconder a reserva que ACABOU de
            // ser lida — ela ainda serve para este arranque.
            let _ = write_device_state_file(&text);
            Ok(Some(text))
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err.to_string()),
    }
}

/// Escrita ATÔMICA (arquivo temporário + rename): uma queda de energia no meio da gravação
/// deixaria um JSON pela metade, e aí a reserva estaria corrompida justamente no dia em que
/// ela precisa funcionar.
fn write_device_state_file(contents: &str) -> Result<(), String> {
    let path = device_state_path()?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, contents.as_bytes()).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &path).map_err(|e| e.to_string())?;
    Ok(())
}

/// Grava o estado.
#[tauri::command]
fn write_device_state(contents: String) -> Result<(), String> {
    write_device_state_file(&contents)
}

/// Apaga a reserva do lugar ANTIGO (`%APPDATA%\<identificador>`), que guardava a senha em
/// base64 e só era lida para migrar. Só apaga quando a reserva do lugar NOVO existe — sem
/// ela, a antiga é a única cópia e fica onde está. A interface só chama isto depois de
/// conferir que a reserva nova já está cifrada (`scrubPlaintextCopies`).
#[tauri::command]
fn remove_legacy_device_state(app: tauri::AppHandle) -> Result<(), String> {
    let path = device_state_path()?;
    if !path.is_file() {
        return Ok(());
    }
    let Some(legacy) = legacy_device_state_path(&app) else {
        return Ok(());
    };
    if legacy == path {
        return Ok(());
    }
    match std::fs::remove_file(&legacy) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err.to_string()),
    }
}

/// Cifra um segredo para o usuário do Windows (DPAPI). Fora do Windows (só ambiente de
/// desenvolvimento) devolve erro, e a interface mantém o formato de antes.
///
/// `async`: a DPAPI pode ir ao disco (perfil do usuário); comando síncrono roda na thread
/// PRINCIPAL e congelaria a janela junto.
#[tauri::command(async)]
fn protect_secret(plain: String) -> Result<String, String> {
    #[cfg(target_os = "windows")]
    {
        win_secret::protect(&plain)
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = plain;
        Err("cifra indisponivel fora do Windows".to_string())
    }
}

/// Abre o que `protect_secret` cifrou. Falha (outra conta do Windows, outro PC, conteúdo
/// estragado) é `Err` — a interface trata como "sem credencial", nunca como texto válido.
#[tauri::command(async)]
fn unprotect_secret(blob: String) -> Result<String, String> {
    #[cfg(target_os = "windows")]
    {
        win_secret::unprotect(&blob)
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = blob;
        Err("cifra indisponivel fora do Windows".to_string())
    }
}

/// Sinal de vida da interface. Só carimba a hora — barato o bastante para rodar a cada 15s.
#[tauri::command]
fn renderer_alive(state: tauri::State<'_, RendererWatchdog>) {
    if let Ok(mut last) = state.last_ping.lock() {
        *last = std::time::Instant::now();
    }
}

/// Silêncio da interface que dispara o primeiro socorro (recarregar a página).
/// 120s = 8 pings perdidos, bem dentro dos 5 min de tolerância do servidor: dá tempo de
/// recarregar e voltar a bater o heartbeat ANTES de a loja aparecer offline.
const RENDERER_SILENCE_RELOAD_SECS: u64 = 120;
/// Silêncio que dispara o último recurso: mostrar a janela. Trazer o webview para a tela
/// força o Chromium a descongelá-lo, e de quebra a equipe VÊ que algo travou — melhor uma
/// janela aparecendo do que a loja muda perdendo venda.
const RENDERER_SILENCE_SHOW_SECS: u64 = 240;

/// Nome do evento que a interface escuta para avisar "o KyberFood já estava aberto".
/// ESPELHADO em `src/App.tsx` (SINGLE_INSTANCE_EVENT) — são projetos separados, sem import
/// entre eles: renomear de um lado só faz o aviso sumir sem erro nenhum.
const SINGLE_INSTANCE_EVENT: &str = "kyberfood-already-running";

fn main() {
    // Mata o congelamento de timers em janela oculta ANTES de o WebView2 subir (a variável
    // é lida na criação do ambiente do webview, então precisa estar posta aqui).
    //  - disable-background-timer-throttling ..: setInterval não cai para 1x/min em background
    //  - disable-backgrounding-occluded-windows: janela coberta/minimizada não é "backgrounded"
    //  - disable-renderer-backgrounding .......: o processo do renderer não perde prioridade
    //  - IntensiveWakeUpThrottling ............: desliga o estrangulamento agressivo pós-5min
    //  - CalculateNativeWinOcclusion ..........: o Chromium para de marcar a janela como oculta
    #[cfg(target_os = "windows")]
    std::env::set_var(
        "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
        "--disable-background-timer-throttling --disable-backgrounding-occluded-windows \
         --disable-renderer-backgrounding \
         --disable-features=IntensiveWakeUpThrottling,CalculateNativeWinOcclusion",
    );

    let quit = CustomMenuItem::new("quit".to_string(), "Sair");
    let hide = CustomMenuItem::new("hide".to_string(), "Abrir/Esconder");
    let tray_menu = SystemTrayMenu::new()
        .add_item(hide)
        .add_native_item(SystemTrayMenuItem::Separator)
        .add_item(quit);

    let system_tray = SystemTray::new().with_menu(tray_menu);

    tauri::Builder::default()
        // UMA instância por computador, e este plugin vem ANTES de todos os outros: ele é
        // quem decide se ESTE processo continua vivo, e nada deve rodar antes dessa decisão.
        //
        // O app fecha para a BANDEJA (o X esconde a janela, `CloseRequested` abaixo), então
        // quem pensa que fechou clica no atalho de novo — e antes disto subia um SEGUNDO
        // processo, invisível, imprimindo a MESMA comanda e disputando a mesma linha de
        // presença. Agora o processo novo morre aqui e o que já estava rodando é trazido
        // para a frente, que é o que a pessoa queria ao clicar no atalho.
        //
        // O aviso NA TELA é o par obrigatório do foco: sem ele a janela aparece do nada e
        // quem clicou continua sem entender por que "não abriu outro".
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            // Segunda partida vinda do AUTOSTART do Windows (`--minimized`) não é alguém
            // clicando no atalho: ali ninguém está olhando, e abrir a janela no boot só
            // assustaria a loja. O processo extra morre do mesmo jeito, em silêncio.
            if argv.iter().any(|arg| arg == "--minimized") {
                return;
            }
            let window = match app.get_window("main") {
                Some(w) => w,
                None => return,
            };
            // Nesta ordem: a janela pode estar ESCONDIDA (bandeja) e MINIMIZADA ao mesmo
            // tempo — focar sem mostrar não traz nada para a tela.
            let _ = window.show();
            let _ = window.unminimize();
            // Sempre em TELA CHEIA (maximizada) ao abrir — ver `"maximized": true` no tauri.conf.json.
            let _ = window.maximize();
            let _ = window.set_focus();
            let _ = app.emit_all(SINGLE_INSTANCE_EVENT, ());
        }))
        .manage(RendererWatchdog {
            last_ping: std::sync::Mutex::new(std::time::Instant::now()),
        })
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            Some(vec!["--minimized"]),
        ))
        .system_tray(system_tray)
        .on_system_tray_event(|app, event| match event {
            SystemTrayEvent::LeftClick {
                position: _,
                size: _,
                ..
            } => {
                let window = app.get_window("main").unwrap();
                if window.is_visible().unwrap() {
                    window.hide().unwrap();
                } else {
                    window.show().unwrap();
                    let _ = window.maximize();
                    window.set_focus().unwrap();
                }
            }
            SystemTrayEvent::MenuItemClick { id, .. } => match id.as_str() {
                "quit" => {
                    std::process::exit(0);
                }
                "hide" => {
                    let window = app.get_window("main").unwrap();
                    if window.is_visible().unwrap() {
                        window.hide().unwrap();
                    } else {
                        window.show().unwrap();
                        let _ = window.maximize();
                        window.set_focus().unwrap();
                    }
                }
                _ => {}
            },
            _ => {}
        })
        .on_window_event(|event| match event.event() {
            tauri::WindowEvent::CloseRequested { api, .. } => {
                event.window().hide().unwrap();
                api.prevent_close();
            }
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            get_printers,
            get_printer_driver,
            print_receipt,
            print_receipt_graphic,
            print_receipt_with_qr,
            print_fiscal_receipt,
            reset_printer,
            renderer_alive,
            read_device_state,
            write_device_state,
            remove_legacy_device_state,
            protect_secret,
            unprotect_secret
        ])
        .setup(|app| {
            // Garante que o app sempre inicie junto com o Windows (na bandeja).
            // O usuário pode desativar manualmente pelo Gerenciador de Tarefas,
            // mas por padrão deixamos habilitado para nunca perder um pedido.
            // Só GRAVA quando não está ligado: regravar a chave Run do registro a cada
            // início é o padrão que o Windows Defender acusa por heurística. Desligado
            // pelo Gerenciador de Tarefas (ou leitura que falhou) cai no `enable()` de
            // sempre, então o comportamento visível não muda.
            let autostart = app.autolaunch();
            if !matches!(autostart.is_enabled(), Ok(true)) {
                let _ = autostart.enable();
            }

            // Check if we should start minimized
            let args: Vec<String> = std::env::args().collect();
            if args.contains(&"--minimized".to_string()) {
                let window = app.get_window("main").unwrap();
                window.hide().unwrap();
            }

            // Watchdog da interface. Thread NATIVA de propósito: se o webview congelar,
            // nada que dependa dele (inclusive um timer JS) serve para detectar a falha.
            let handle = app.handle();
            std::thread::spawn(move || {
                let mut reload_tried = false;
                let mut show_tried = false;

                loop {
                    std::thread::sleep(std::time::Duration::from_secs(20));

                    let silent_secs = {
                        let state = handle.state::<RendererWatchdog>();
                        let elapsed = state.last_ping.lock().ok().map(|last| last.elapsed());
                        match elapsed {
                            Some(d) => d.as_secs(),
                            // Mutex envenenado: não há leitura confiável, então não age.
                            None => continue,
                        }
                    };

                    if silent_secs < RENDERER_SILENCE_RELOAD_SECS {
                        reload_tried = false;
                        show_tried = false;
                        continue;
                    }

                    let window = match handle.get_window("main") {
                        Some(w) => w,
                        None => continue,
                    };

                    if !reload_tried {
                        eprintln!(
                            "[watchdog] interface calada há {}s — recarregando",
                            silent_secs
                        );
                        let _ = window.eval("window.location.reload()");
                        reload_tried = true;
                        continue;
                    }

                    if silent_secs >= RENDERER_SILENCE_SHOW_SECS && !show_tried {
                        eprintln!(
                            "[watchdog] interface calada há {}s mesmo após recarregar — exibindo a janela",
                            silent_secs
                        );
                        // Mostrar descongela o webview no Chromium e deixa a falha visível
                        // para a equipe. A janela FICA aberta: escondê-la de novo poderia
                        // recongelar exatamente o que estamos tentando salvar.
                        let _ = window.show();
                        let _ = window.set_focus();
                        show_tried = true;
                    }
                }
            });

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
