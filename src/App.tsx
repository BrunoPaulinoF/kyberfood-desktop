import { useState, useEffect, useCallback, useRef } from 'react';
import { createClient, RealtimeChannel, processLock } from '@supabase/supabase-js';
import { buildTestOrder, type TestOrderProduct } from './test-order';
import { deliveryQrText } from './delivery-qr';
import { deliveryQrModules } from './delivery-qr-matrix';
import {
  CLOCK_CHECK_INTERVAL_MS,
  describeClockSkew,
  measureClockSkew,
  type ClockSkewNotice,
} from './clock-skew';
import { orderDisplayNumber } from './order-display';
import { NoticeBar } from './components/NoticeBar';
import { ResetPrinterModal } from './components/ResetPrinterModal';
import {
  describeResetOutcome,
  orderDocLabel,
  planResetReprints,
  readPrinterResetReport,
  type ResetOutcome,
} from './printer-reset';
import { decideSimplePrinter, textOnlyColumns } from './printer-driver';
import {
  COURIER_LIST_DEADLINE_MS,
  COURIER_QUEUE_FULL_TEXT,
  COURIER_QUEUED_TEXT,
  COURIER_SEND_DEADLINE_MS,
  COURIER_SEND_NO_CONNECTION_TEXT,
  COURIER_SEND_TIMEOUT_TEXT,
  COURIER_TEXTS,
  enqueueCourierAsk,
  nextCourierAsk,
  previousStopsQuestion,
  readCourierListReply,
  readCourierStatusReply,
  readRoutingSignal,
  shouldAskCourier,
  type CourierListReply,
  type CourierOption,
  type CourierQueueItem,
  type CourierStatusReply,
  type PendingStop,
  type PreviousAnswer,
} from './courier-dispatch';
import {
  buildStationTicketLayout,
  normalizePrintStations,
  ORDER_ADDON_RECEIPT_TITLE,
  orderAddonBlocks,
  orderAddonDispatchLine,
  orderAddonOriginalNumber,
  categoryIdsByName,
  productCategoryId,
  splitItemsByStation,
  stationOutageBlocks,
  stationPrintTarget,
  stationPrinterChoice,
  stationProductIds,
  type PrintStation,
  type StationTicketDeps,
  type StationTicketItem,
} from './print-stations';
import {
  FISCAL_BLOCK_NOTICES,
  FISCAL_PRINT_EXPIRED_ERROR,
  FISCAL_PRINT_POLL_LIMIT,
  FISCAL_PRINT_POLL_MS,
  FISCAL_PRINT_VIA2_FAILED,
  createFiscalRoundGate,
  fiscalClockAnchor,
  fiscalPrintPollDelayMs,
  fiscalServerNowMs,
  parseStoredFiscalOutcomes,
  runFiscalQueueRound,
  type FiscalPortResult,
  type FiscalQueuePorts,
  type FiscalServerClock,
  type PendingFiscalOutcome,
} from './fiscal-print';
import { StatusPanel } from './components/StatusPanel';
import { OrderCard } from './components/OrderCard';
import { StatusBadge } from './components/StatusBadge';
import { 
  Bell, 
  Printer, 
  Settings, 
  Volume2, 
  VolumeX, 
  Check, 
  X, 
  Clock,
  MapPin,
  User,
  ShoppingCart,
  RefreshCw,
  Download,
  LogOut,
  CheckCircle2,
  AlertTriangle,
  Loader2,
  Wrench
} from 'lucide-react';
import { invoke } from '@tauri-apps/api/tauri';
import {
  SETTINGS_STORAGE_KEY,
  CREDENTIALS_STORAGE_KEY,
  LOGIN_PREFILL_STORAGE_KEY,
  writeDeviceStateFile,
} from './device-state';
import {
  forgetSavedCredentials,
  loadSavedCredentials,
  saveSavedCredentials,
  type SavedCredentials,
} from './credential-vault';
import { onSessionUnlockedLate, sessionVaultStorage } from './session-vault';
import { createLoopGate, DeadlineError, shareInFlight, withDeadline } from './burst-guard';
import { isRealtimeLiveStatus, ORDERS_POLL_TICK_MS, shouldPollOrdersNow } from './poll-cadence';
import {
  DIRECT_BEAT_RPC,
  DIRECT_CALL_DEADLINE_MS,
  DIRECT_ORDERS_POLL_RPC,
  DIRECT_RECEIPT_PRINTED_RPC,
  INITIAL_SITE_SYNC,
  isDirectAuthError,
  isReceiptMarkAccepted,
  nextSiteSyncState,
  readBeatReply,
  readDirectOrdersReply,
  shouldSyncSiteNow,
  type SiteSyncState,
} from './direct-db';
import { getVersion } from '@tauri-apps/api/app';
import { open as openExternal } from '@tauri-apps/api/shell';
import { checkUpdate, installUpdate } from '@tauri-apps/api/updater';
import { relaunch } from '@tauri-apps/api/process';
import { fetch as tauriFetch, Body, ResponseType } from '@tauri-apps/api/http';
import { listen } from '@tauri-apps/api/event';

const isTauri = typeof window !== 'undefined' && '__TAURI_IPC__' in window;

/**
 * Avisado pelo Rust quando alguém tenta abrir o app UMA SEGUNDA VEZ.
 *
 * O app fecha para a bandeja, então quem acha que fechou clica no atalho de novo. O
 * processo novo morre no plugin de instância única (`src-tauri/src/main.rs`) e esta janela
 * é trazida para a frente — o aviso é o que explica por que a janela "apareceu sozinha".
 *
 * ESPELHA `SINGLE_INSTANCE_EVENT` do main.rs: são projetos separados, sem import entre
 * eles, então renomear de um lado só faz o aviso sumir SEM erro nenhum.
 */
const SINGLE_INSTANCE_EVENT = 'kyberfood-already-running';

/** Quanto tempo o aviso de "já estava aberto" fica na tela antes de sumir sozinho. */
const ALREADY_OPEN_NOTICE_MS = 12_000;

/**
 * Requisição HTTP que sai pelo RUST quando rodando dentro do app.
 *
 * O `window.fetch` do webview parte de uma origem própria (tauri://localhost) e sofre
 * CORS: o manifesto de atualização mora numa release do GitHub, que redireciona para
 * objects.githubusercontent.com — domínio que não libera outra origem. Resultado: a
 * verificação de atualização falhava SEMPRE, em silêncio, e o botão de atualizar nunca
 * aparecia. Pelo cliente do Tauri a requisição é feita pelo processo nativo, onde CORS
 * simplesmente não existe.
 *
 * Fora do app (ex.: `npm run dev` aberto no navegador) cai no fetch normal. Se o caminho
 * nativo falhar por qualquer motivo, ainda tentamos o fetch do webview: para a nossa
 * própria API ele comprovadamente funciona, e o heartbeat é idempotente (upsert), então
 * repetir a chamada é inofensivo — bem melhor que ficar sem batida.
 */
async function httpJson<T = any>(
  url: string,
  options: { method?: 'GET' | 'POST'; headers?: Record<string, string>; body?: unknown; timeoutSeconds?: number; nativeOnly?: boolean } = {},
): Promise<{ ok: boolean; status: number; data: T | null }> {
  const method = options.method || 'GET';

  if (isTauri) {
    try {
      const res = await tauriFetch<T>(url, {
        method,
        headers: options.headers,
        responseType: ResponseType.JSON,
        timeout: options.timeoutSeconds ?? 20,
        ...(options.body !== undefined ? { body: Body.json(options.body as any) } : {}),
      });
      return { ok: res.ok, status: res.status, data: (res.data ?? null) as T | null };
    } catch (err) {
      // `nativeOnly` (o "saiu" com entregador): sem a reserva pelo webview. Um POST que já pode ter
      // gravado não se repete por outro caminho; quem chamou decide o que dizer.
      if (options.nativeOnly) throw err;
      console.warn('Requisição nativa falhou, tentando pelo webview:', err);
    }
  }

  const res = await fetch(url, {
    method,
    headers: options.headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const data = await res.json().catch(() => null);
  return { ok: res.ok, status: res.status, data: data as T | null };
}

// Versão para PC ANTIGO (Windows 7/8/8.1, 32 bits), gerada pelo workflow
// `.github/workflows/desktop-build-win7.yml` com VITE_KYBERFOOD_WIN7=1. Ela tem canal de
// atualização PRÓPRIO (Release `desktop-win7`, manifesto `latest-win7.json`): o manifesto do app
// principal aponta para o instalador de 64 bits, que não abre nesse PC — oferecer ele seria
// trocar um app que funciona por um que não abre. Os nomes espelham src/lib/desktop-win7.ts do
// monorepo. Trava: src/lib/desktop-win7-build.test.ts.
const IS_WIN7_BUILD = import.meta.env.VITE_KYBERFOOD_WIN7 === '1';
const WIN7_RELEASE_URL = 'https://github.com/BrunoPaulinoF/kyberfood-desktop/releases/download/desktop-win7';
const APP_FLAVOR_LABEL = IS_WIN7_BUILD ? ' (Windows 7)' : '';

// Manifesto publicado pelo GitHub Actions a cada build do app desktop.
// O app o consulta para saber se há uma versão mais nova (atualização opcional).
const UPDATE_MANIFEST_URL = IS_WIN7_BUILD
  ? `${WIN7_RELEASE_URL}/latest-win7.json`
  : 'https://github.com/BrunoPaulinoF/kyberfood-desktop/releases/latest/download/latest.json';
const FALLBACK_DOWNLOAD_URL = IS_WIN7_BUILD
  ? `${WIN7_RELEASE_URL}/KyberFood-Setup-Win7.exe`
  : 'https://github.com/BrunoPaulinoF/kyberfood-desktop/releases/latest/download/KyberFood-Setup.exe';

type UpdateManifest = { version?: string; url_win?: string | null; notes?: string | null };

/**
 * Descobre a versão publicada, em duas fontes.
 *
 * Primeiro pelo nosso servidor (que já é consultado pelo app e devolve o manifesto em
 * cache) e, se ele não responder, direto no GitHub. Duas fontes porque a resposta precisa
 * ser confiável: uma falha aqui reaparece para o lojista como "não consigo saber se estou
 * atualizado", que foi exatamente o problema relatado.
 */
async function fetchLatestManifest(): Promise<UpdateManifest | null> {
  // A versão Windows 7 pula o servidor: ele responde o manifesto do app PRINCIPAL (64 bits).
  if (!IS_WIN7_BUILD) {
    try {
      const res = await httpJson<UpdateManifest>(`${apiUrl}/api/desktop/latest-version`);
      if (res.ok && res.data?.version) return res.data;
    } catch (err) {
      console.warn('Versão publicada indisponível pelo servidor do KyberFood:', err);
    }
  }

  const res = await httpJson<UpdateManifest>(`${UPDATE_MANIFEST_URL}?t=${Date.now()}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.data;
}

/**
 * Instala a atualização SOZINHO, pelo updater nativo do Tauri.
 *
 * POR QUE SÓ NO ARRANQUE: instalar reinicia o app (é o que a própria documentação do Tauri
 * diz do Windows). No meio do expediente isso derruba o recebimento de pedidos e a
 * impressão por alguns segundos — e uma comanda perdida custa muito mais que uma
 * atualização adiada. No arranque, ninguém está esperando comanda ainda.
 *
 * Depois disso, a atualização segue existindo como o BOTÃO que já existia: o lojista decide
 * a hora.
 *
 * DEVOLVE `true` só quando de fato vai reiniciar — aí o chamador não deve seguir com a
 * checagem normal, porque o app está de saída.
 *
 * NUNCA lança. Com o updater desligado no build (é o estado enquanto não houver chave de
 * assinatura), `checkUpdate` rejeita — e o app tem que continuar subindo exatamente como
 * sobe hoje. Esta função é uma melhoria opcional, nunca um caminho crítico.
 */
async function installUpdateOnLaunch(): Promise<boolean> {
  // Versão Windows 7: o pacote do updater nativo é o de 64 bits. Atualiza só pelo botão,
  // baixando o instalador Windows 7.
  if (IS_WIN7_BUILD) return false;
  try {
    const { shouldUpdate } = await checkUpdate();
    if (!shouldUpdate) return false;

    // A reserva é gravada ANTES de instalar: se o instalador limpar os dados do WebView,
    // é ela que devolve impressora, som e sessão no primeiro arranque da versão nova.
    await writeDeviceStateFile();

    await installUpdate();
    await relaunch();
    return true;
  } catch (err) {
    console.warn('Atualizacao automatica indisponivel:', err);
    return false;
  }
}

interface UpdateInfo {
  version: string;
  url: string;
  notes?: string;
}

// Resultado da última verificação de atualização. 'idle' é o repouso: nada a dizer.
type UpdateCheck =
  | { state: 'idle' }
  | { state: 'checking' }
  // Instalando e prestes a reiniciar: o lojista precisa saber por que o app vai sumir.
  | { state: 'installing' }
  | { state: 'up-to-date'; latest: string }
  | { state: 'outdated'; latest: string }
  | { state: 'error' };

// Compara duas versões no formato "1.2.3". Retorna >0 se a > b, <0 se a < b, 0 se iguais.
function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map((n) => parseInt(n, 10) || 0);
  const pb = b.split('.').map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

// ===== Configuração de impressão =====
// Espelha src/lib/desktop-print-config.ts do app web. O lojista edita na página
// de Integrações (com pré-visualização) e o desktop aplica na comanda.
type PrintFontSize = 'small' | 'normal' | 'large' | 'xlarge';
/**
 * COMO a comanda é desenhada: `printer` = modo TEXTO (a fonte da própria impressora, o de
 * sempre); `graphic` = modo GRÁFICO (o app desenha a comanda como imagem com uma fonte de
 * verdade e manda como bitmap raster ESC/POS — ver src-tauri/src/receipt_raster.rs).
 * ESPELHA PrintFontStyle de src/lib/desktop-print-config.ts.
 */
type PrintFontStyle = 'printer' | 'graphic';

interface PrintConfig {
  fontSize: PrintFontSize;
  fontStyle: PrintFontStyle;
  paperWidth: 32 | 48; // 32 = 58mm, 48 = 80mm
  /**
   * Vias da MESMA comanda em CADA pedido novo, escolhidas pelo lojista em Integrações.
   *
   * É por COMPUTADOR, e é isso que o lojista quer: com o app em dois PCs, cada um imprime as
   * suas vias na própria impressora. Quem sabe em qual máquina está é o app — o servidor não
   * tem como mandar "imprima neste PC".
   */
  copies: number;
  showStoreAddress: boolean;
  showDateTime: boolean;
  showCustomerPhone: boolean;
  showDeliveryAddress: boolean;
  showItemNotes: boolean;
  showPayment: boolean;
  showOrderNotes: boolean;
  footerText: string;
  /**
   * A impressão AUTOMÁTICA está ligada para esta loja? Desligada PELO PAINEL quando a comanda
   * sai por outro sistema (PDV, Cardápio Web) — senão a cozinha recebe o pedido duas vezes.
   * Só o `false` explícito desliga. ESPELHA `autoPrint` de src/lib/desktop-print-config.ts.
   */
  autoPrint: boolean;
  /**
   * NÚMERO DO PEDIDO EM LETRA GRANDE (do tamanho do tipo do pedido), escolhido no painel.
   * Só o `true` explícito liga; ausente = a comanda de sempre.
   * ESPELHA `bigOrderNumber` de src/lib/desktop-print-config.ts.
   */
  bigOrderNumber: boolean;
  /**
   * IMPRESSORAS POR SETOR cadastradas no painel (ver ./print-stations.ts). VAZIO = a comanda
   * de sempre, só na impressora do caixa: nenhuma linha nova de impressão roda.
   * ESPELHA `stations` de src/lib/desktop-print-config.ts.
   */
  stations: PrintStation[];
  /**
   * QR CODE DO ENTREGADOR no fim da comanda do caixa (roteirização). Chega pelo heartbeat JÁ
   * cruzado com a roteirização (`deliveryQr && roteirização ligada`). Só o `true` explícito
   * liga; ausente = a comanda de sempre. ESPELHA `deliveryQr` de src/lib/desktop-print-config.ts.
   */
  deliveryQr: boolean;
  /**
   * TEMPOS MÉDIOS da loja para a PREVISÃO DE ENTREGA da comanda. Chega pelo heartbeat dentro do
   * `print_config` (não é configuração salva). Ausente = comanda sem a linha.
   * ESPELHA `averageTimes` de src/lib/desktop-print-config.ts.
   */
  averageTimes?: ReceiptAverageTimes | null;
  /**
   * IMPRESSORA SIMPLES (não aceita QR, negrito, letra grande nem modo gráfico): a comanda sai em
   * TEXTO PURO. `true`/`false` = a opção da loja (painel ou este app); `undefined` = o servidor
   * ainda não disse (transição: decide o driver, ver `./printer-driver.ts`).
   * ESPELHA `simplePrinter` de src/lib/desktop-print-config.ts.
   */
  simplePrinter?: boolean;
}

/** Tempo médio em minutos; `null` = loja sem tempo cadastrado. ESPELHA o web. */
interface ReceiptAverageTimes {
  deliveryMinutes: number | null;
  pickupMinutes: number | null;
}

/** Minutos válidos (> 0) ou `null`, guardando por TIPO (`Number(null)` seria 0). */
function positiveMinutes(value: unknown): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

/** Os tempos que o heartbeat mandou em `print_config.averageTimes`; formato estranho = `null`. */
function readAverageTimes(value: unknown): ReceiptAverageTimes | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  return { deliveryMinutes: positiveMinutes(raw.deliveryMinutes), pickupMinutes: positiveMinutes(raw.pickupMinutes) };
}

const DEFAULT_PRINT_CONFIG: PrintConfig = {
  fontSize: 'normal',
  fontStyle: 'printer',
  // 80mm (48 colunas) é o padrão do mercado das impressoras térmicas.
  paperWidth: 48,
  copies: 1,
  showStoreAddress: true,
  showDateTime: true,
  showCustomerPhone: true,
  showDeliveryAddress: true,
  showItemNotes: true,
  showPayment: true,
  showOrderNotes: true,
  footerText: 'OBRIGADO E BOM APETITE!',
  autoPrint: true,
  bigOrderNumber: false,
  stations: [],
  deliveryQr: false,
};

// Tamanho da fonte (em pt) enviado ao comando de impressão do Rust.
const FONT_SIZE_PT: Record<PrintFontSize, number> = { small: 7, normal: 9, large: 12, xlarge: 16 };

/**
 * Idade máxima de um job de impressão vindo do painel que ainda vale imprimir.
 *
 * ESPELHA PRINT_JOB_MAX_AGE_MS de src/lib/desktop-print-jobs.ts no app web. Protege o caso
 * em que o painel morreu no meio da espera (aba fechada, queda de rede) e não cancelou o
 * job: sem o teto, o app imprimiria o fechamento de horas atrás ao reconectar o realtime.
 */
const PRINT_JOB_MAX_AGE_MS = 2 * 60_000;

/** Varredura de segurança da fila, para quando o realtime não entregar o INSERT. */
const PRINT_JOB_SWEEP_MS = 15_000;

/**
 * Job do painel que pede a COMANDA DE TESTE COM O QR DO ENTREGADOR ("Configurar impressão",
 * antes de ligar a chave). ESPELHA DELIVERY_QR_TEST_JOB_KIND de src/lib/delivery-qr-test-print.ts.
 */
const DELIVERY_QR_TEST_JOB_KIND = 'delivery_qr_test';

/**
 * Teto de vias por pedido. ESPELHA MAX_PRINT_COPIES de src/lib/desktop-print-config.ts: o
 * painel não deixa escolher mais que isso, e aqui é a rede contra um valor estranho virar
 * meia bobina em cada pedido.
 */
const MAX_PRINT_COPIES = 3;

/** Vias válidas: inteiro de 1 a MAX_PRINT_COPIES. Valor ilegível cai em 1, nunca em papel a mais. */
function normalizePrintCopies(value: any): number {
  const parsed = Math.floor(Number(value));
  if (!Number.isFinite(parsed) || parsed < 1) return 1;
  return Math.min(parsed, MAX_PRINT_COPIES);
}

function normalizePrintConfig(value: any): PrintConfig {
  const raw = value && typeof value === 'object' ? value : {};
  const fontSize: PrintFontSize =
    raw.fontSize === 'small' || raw.fontSize === 'large' || raw.fontSize === 'xlarge' ? raw.fontSize : 'normal';
  // Só o valor EXPLÍCITO liga o modo gráfico: config antiga (sem o campo) fica no texto.
  const fontStyle: PrintFontStyle = raw.fontStyle === 'graphic' ? 'graphic' : 'printer';
  // Padrão 80mm (48); só cai para 58mm quando a loja escolheu 32 explicitamente.
  const paperWidth: 32 | 48 = Number(raw.paperWidth) === 32 ? 32 : 48;
  const bool = (v: any, fallback: boolean) => (v === undefined ? fallback : Boolean(v));
  return {
    fontSize,
    fontStyle,
    paperWidth,
    copies: normalizePrintCopies(raw.copies),
    showStoreAddress: bool(raw.showStoreAddress, true),
    showDateTime: bool(raw.showDateTime, true),
    showCustomerPhone: bool(raw.showCustomerPhone, true),
    showDeliveryAddress: bool(raw.showDeliveryAddress, true),
    showItemNotes: bool(raw.showItemNotes, true),
    showPayment: bool(raw.showPayment, true),
    showOrderNotes: bool(raw.showOrderNotes, true),
    footerText: raw.footerText !== undefined ? String(raw.footerText) : DEFAULT_PRINT_CONFIG.footerText,
    // `!== false`: um `null` no jsonb não pode parar a comanda de ninguém.
    autoPrint: raw.autoPrint !== false,
    // `=== true`: só a escolha explícita muda a comanda.
    bigOrderNumber: raw.bigOrderNumber === true,
    stations: normalizePrintStations(raw.stations),
    // `=== true`: só a escolha explícita (com o teste do QR confirmado no painel).
    deliveryQr: raw.deliveryQr === true,
    // Tempos médios da loja (o heartbeat manda junto; não é configuração salva).
    averageTimes: readAverageTimes(raw.averageTimes),
    // `true`/`false` só quando o servidor mandou; ausente = ainda não sei (decide o driver).
    simplePrinter: raw.simplePrinter === true ? true : raw.simplePrinter === false ? false : undefined,
  };
}

/**
 * IMPRESSÃO DESLIGADA PELO PAINEL — e por que ela é guardada em DISCO.
 *
 * A chave vem no heartbeat, e o heartbeat leva até uma batida para responder. Sem guardar a
 * última resposta, toda vez que o app abre ele imprimiria os pedidos pendentes ANTES de
 * saber que a loja desligou a impressão — exatamente a comanda em dobro que a chave existe
 * para evitar. Guardada, o app abre já sabendo.
 *
 * Por LOJA, como a fila da comanda. Disco ilegível ou chave nunca vista = LIGADA: o modo de
 * falhar tem que ser "saiu papel a mais", nunca "a comanda parou de sair".
 */
const PANEL_AUTO_PRINT_STORAGE_KEY = 'kyberfood.desktop.panelAutoPrint';

function loadPanelAutoPrint(storeId: string): boolean {
  try {
    return localStorage.getItem(`${PANEL_AUTO_PRINT_STORAGE_KEY}.${storeId}`) !== 'off';
  } catch {
    return true;
  }
}

function savePanelAutoPrint(storeId: string, enabled: boolean) {
  try {
    localStorage.setItem(`${PANEL_AUTO_PRINT_STORAGE_KEY}.${storeId}`, enabled ? 'on' : 'off');
  } catch {
    /* sem disco vale a resposta do heartbeat, que chega a cada 60s */
  }
}

/**
 * IMPRESSORAS POR SETOR guardadas em DISCO, pelo mesmo motivo da chave acima: o cadastro vem
 * no heartbeat, e ao abrir o app (depois de uma queda de energia, com pedidos na fila) as
 * comandas pendentes sairiam ANTES de ele responder — só no caixa, sem a via da pizza.
 * Guardado, o app abre já sabendo. Disco ilegível = sem setores, que é a comanda de sempre.
 */
const PANEL_STATIONS_STORAGE_KEY = 'kyberfood.desktop.printStations';

function loadPanelStations(storeId: string): PrintStation[] {
  try {
    return normalizePrintStations(JSON.parse(localStorage.getItem(`${PANEL_STATIONS_STORAGE_KEY}.${storeId}`) || '[]'));
  } catch {
    return [];
  }
}

function savePanelStations(storeId: string, stations: PrintStation[]) {
  try {
    const key = `${PANEL_STATIONS_STORAGE_KEY}.${storeId}`;
    if (stations.length === 0) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(stations));
  } catch {
    /* sem disco vale a resposta do heartbeat, que chega a cada 60s */
  }
}

/**
 * QR DO ENTREGADOR guardado em DISCO, pelo mesmo motivo das duas chaves acima: ao abrir o app
 * com pedidos na fila, as comandas pendentes sairiam ANTES de o heartbeat responder, sem o QR.
 * Só o 'on' gravado liga; disco ilegível ou chave nunca vista = SEM QR, a comanda de sempre. O
 * heartbeat seguinte (60 s) corrige nos dois sentidos (inclusive a roteirização desligada).
 */
const PANEL_DELIVERY_QR_STORAGE_KEY = 'kyberfood.desktop.deliveryQr';

function loadPanelDeliveryQr(storeId: string): boolean {
  try {
    return localStorage.getItem(`${PANEL_DELIVERY_QR_STORAGE_KEY}.${storeId}`) === 'on';
  } catch {
    return false;
  }
}

function savePanelDeliveryQr(storeId: string, enabled: boolean) {
  try {
    const key = `${PANEL_DELIVERY_QR_STORAGE_KEY}.${storeId}`;
    if (enabled) localStorage.setItem(key, 'on');
    else localStorage.removeItem(key);
  } catch {
    /* sem disco vale a resposta do heartbeat, que chega a cada 60s */
  }
}

/**
 * IMPRESSORA SIMPLES guardada em DISCO, pelo mesmo motivo do QR: ao abrir o app com pedidos na
 * fila, a comanda da Cid Lanches sairia completa (lixo na Daruma) antes de o heartbeat responder.
 * 'on' = simples, 'off' = completa, sem nada = ainda não sei (decide o driver, só na transição).
 */
const PANEL_SIMPLE_PRINTER_STORAGE_KEY = 'kyberfood.desktop.simplePrinter';

function loadPanelSimplePrinter(storeId: string): boolean | undefined {
  try {
    const value = localStorage.getItem(`${PANEL_SIMPLE_PRINTER_STORAGE_KEY}.${storeId}`);
    return value === 'on' ? true : value === 'off' ? false : undefined;
  } catch {
    return undefined;
  }
}

function savePanelSimplePrinter(storeId: string, simple: boolean | undefined) {
  if (simple === undefined) return;
  try {
    localStorage.setItem(`${PANEL_SIMPLE_PRINTER_STORAGE_KEY}.${storeId}`, simple ? 'on' : 'off');
  } catch {
    /* sem disco vale a resposta do heartbeat, que chega a cada 60s */
  }
}

// Types
export interface Order {
  id: string;
  order_number?: string | null;
  created_at: string;
  /** Última escrita no pedido — para o PIX é o instante em que o pagamento confirmou. */
  updated_at?: string | null;
  status: string;
  total: number;
  subtotal: number;
  delivery_fee: number;
  discount_amount?: number | null;
  increase_amount?: number | null;
  coupon_code?: string | null;
  scheduled_at?: string | null;
  /** Quando o pedido foi CONFIRMADO (gatilho do banco): base da PREVISÃO DE ENTREGA. */
  confirmed_at?: string | null;
  payment_method: string;
  payment_status: string;
  // Troco (pedidos antigos, sem metadata.saipos.payment_types).
  change_for?: number | null;
  customer_name: string;
  customer_phone: string;
  delivery_address: string;
  delivery_neighborhood: string;
  notes: string;
  items: OrderItem[];
  // Formas de pagamento detalhadas (formato Saipos) gravadas pelo web app em
  // metadata.saipos.payment_types — cobre pagamento dividido, troco e formas
  // personalizadas. payment_method sozinho não conta essa história.
  metadata?: {
    saipos?: {
      payment_types?: Array<{
        code?: string;
        amount?: number;
        change_for?: number;
        complement?: string;
        type?: string;
      }>;
    } | null;
    /** 'pickup' | 'delivery' — tipo do pedido gravado na criação pelo app web. */
    order_type?: string | null;
    /** `true` = retirada com pagamento "a combinar na retirada" (IA não perguntou). */
    pickup_payment_undecided?: boolean | null;
    /** Mesa do pedido feito no salão (QR Code ou garçom). */
    table?: { id?: unknown; label?: unknown } | null;
    /** `false` = pedido do salão que vai SÓ para a tela da cozinha (sem comanda automática). */
    auto_print?: boolean | null;
    /** ACRÉSCIMO de um pedido já impresso: o pedido ORIGINAL (ver print-stations.ts). */
    addon_of?: { order_id?: string | null; order_number?: string | null } | null;
    /** PIX (chave) que esperou o comprovante: aceito = comanda PAGA (isReceiptPaymentPaid). */
    pix_key_proof?: { required?: boolean; status?: string | null; expected_amount?: number | null } | null;
    /** COMANDA QUE ESPERA: até quando a comanda automática (e o som) segura (ver isOrderPrintHeld). */
    print_hold_until?: string | null;
  } | null;
}

// Nomes amigáveis dos códigos Saipos para exibição/impressão.
const PAYMENT_CODE_LABELS: Record<string, string> = {
  PARTNER_PAYMENT: 'PIX Online',
  DIN: 'Dinheiro',
  CRE: 'Cartao de Credito',
  DEB: 'Cartao de Debito',
  CARD: 'Cartao',
  VALE: 'Vale',
  OTHER: 'Outro',
};

// Dinheiro na comanda com VÍRGULA nos centavos ("R$ 83,00"), como todo documento
// brasileiro. ESPELHA formatReceiptMoney de src/lib/desktop-print-config.ts.
function formatReceiptMoney(value: number): string {
  const n = Number(value) || 0;
  const abs = Math.abs(n).toFixed(2).replace('.', ',');
  return `${n < 0 ? '-' : ''}R$ ${abs}`;
}

// Telefone no formato brasileiro ("(19) 97125-3411") no lugar do JID cru do WhatsApp.
// ESPELHA formatReceiptPhone de src/lib/desktop-print-config.ts.
function formatReceiptPhone(raw?: string | null): string {
  const text = String(raw || '').trim();
  if (!text) return '';
  if (!/^[\d\s()+-]+$/.test(text)) return text;
  let digits = text.replace(/\D/g, '');
  if ((digits.length === 12 || digits.length === 13) && digits.startsWith('55')) digits = digits.slice(2);
  if (digits.length === 11) return `(${digits.slice(0, 2)}) ${digits.slice(2, 7)}-${digits.slice(7)}`;
  if (digits.length === 10) return `(${digits.slice(0, 2)}) ${digits.slice(2, 6)}-${digits.slice(6)}`;
  return text;
}

// Nome do cliente sem o "~" que o WhatsApp põe na frente do contato não salvo.
// ESPELHA receiptCustomerName de src/lib/desktop-print-config.ts.
function receiptCustomerName(raw?: string | null): string {
  const name = String(raw || '').replace(/^[\s~]+/, '').trim();
  return name || 'Cliente';
}

// Tamanho do item como vai para a comanda: SÓ o que a cozinha usa. O parêntese descritivo
// do cadastro ("Grande (35cm, 8 fatias)") cai — "não tem a necessidade de ter a quantidade
// de fatias, o centímetro também não" (Disk Pizzaiolo, 04/09/2026) — e o "Único" que o PDV
// anexa a todo produto sem variação some. O peso do produto por quilo passa intacto.
// ESPELHA receiptSizeLabel de src/lib/desktop-print-config.ts.
function receiptSizeLabel(raw?: string | null): string | null {
  let size = String(raw || '').trim();
  if (!size) return null;
  if (/^[uú]nico$/i.test(size)) return null;
  let previous = '';
  while (previous !== size) {
    previous = size;
    size = size.replace(/\s*\([^()]*\)\s*$/, '').trim();
  }
  return size || null;
}

// Texto do pagamento do pedido: usa payment_types quando existir (dividido,
// personalizado, troco); senão cai no payment_method cru (pedidos antigos).
// Retirada em que a IA não perguntou o pagamento: o pedido está gravado como dinheiro (para o
// PDV e o caixa), mas o cliente não escolheu — a comanda diz "a combinar". ESPELHO de
// isPickupPaymentUndecided em src/lib/order-pickup.ts no app web — mudou lá, muda aqui.
const PICKUP_PAYMENT_UNDECIDED_RECEIPT_LABEL = 'A COMBINAR NA RETIRADA';
function isPickupPaymentUndecided(order: Order): boolean {
  return order.metadata?.pickup_payment_undecided === true
    && String(order.metadata?.order_type || '').trim().toLowerCase() === 'pickup';
}
// PIX (chave) que pagou só uma PARTE (PIX + dinheiro/cartão na entrega). ESPELHO de
// receiptPartialPayment (src/lib/desktop-print-config.ts) e pixKeyProofPartialPayment
// (src/lib/pix-key-proof.ts) no app web — mudou lá, muda aqui. A comanda diz o que já entrou
// no PIX e quanto o entregador COBRA; `null` = a linha "STATUS:" de sempre. Na dúvida, null.
const PARTIAL_PIX_PAID_RECEIPT_LABEL = 'STATUS: PIX PAGO';
const PARTIAL_DUE_RECEIPT_LABEL = '*** COBRAR';
function receiptPartialPayment(order: Pick<Order, 'payment_status' | 'payment_method' | 'total' | 'metadata'>): { paid: number; due: number } | null {
  if (order.payment_status === 'paid') return null;
  if ((order.payment_method || '').toLowerCase() !== 'pix_key') return null;
  const proof = order.metadata?.pix_key_proof;
  if (!proof || proof.required !== true || proof.status !== 'accepted') return null;
  const covered = proof.expected_amount;
  if (typeof covered !== 'number' || !Number.isFinite(covered) || covered <= 0) return null;
  const rawTotal: unknown = order.total;
  if (typeof rawTotal !== 'number' && typeof rawTotal !== 'string') return null;
  const total = Number(rawTotal);
  if (!Number.isFinite(total) || total <= 0) return null;
  const due = Math.round((total - covered) * 100) / 100;
  if (due < 0.01) return null;
  return { paid: Math.round(covered * 100) / 100, due };
}
// A comanda diz PAGO? ESPELHO de isReceiptPaymentPaid (src/lib/desktop-print-config.ts) e de
// isOrderPaidByPixKeyProof (src/lib/pix-key-proof.ts) no app web — mudou lá, muda aqui.
// Pago é o `paid` explícito OU o PIX (chave) cujo comprovante foi ACEITO cobrindo o pedido
// inteiro: a loja que só confirma depois do comprovante recebia "STATUS: PENDENTE" num pedido
// já pago, e o entregador lia que tinha que cobrar. Comprovante que cobre só uma parte (PIX na
// chave + dinheiro na entrega) continua pendente. Na dúvida, não diz pago.
function isReceiptPaymentPaid(order: Pick<Order, 'payment_status' | 'payment_method' | 'total' | 'metadata'>): boolean {
  if (order.payment_status === 'paid') return true;
  if ((order.payment_method || '').toLowerCase() !== 'pix_key') return false;
  const proof = order.metadata?.pix_key_proof;
  if (!proof || proof.required !== true || proof.status !== 'accepted') return false;
  const covered = proof.expected_amount;
  if (typeof covered !== 'number' || !Number.isFinite(covered) || covered <= 0) return false;
  const rawTotal: unknown = order.total;
  if (typeof rawTotal !== 'number' && typeof rawTotal !== 'string') return false;
  const total = Number(rawTotal);
  if (!Number.isFinite(total) || total <= 0) return false;
  return Math.round(covered * 100) / 100 + 0.009 >= Math.round(total * 100) / 100;
}
function formatOrderPayments(order: Order): string {
  if (isPickupPaymentUndecided(order)) return PICKUP_PAYMENT_UNDECIDED_RECEIPT_LABEL;
  const payments = order.metadata?.saipos?.payment_types;
  if (Array.isArray(payments) && payments.length > 0) {
    const showAmount = payments.length > 1;
    return payments
      .map((p) => {
        const code = String(p.code || '').toUpperCase();
        const complement = String(p.complement || '').trim();
        const isCustom = (code === 'OTHER' || code === 'VALE') && complement;
        const name = isCustom ? complement : (PAYMENT_CODE_LABELS[code] || 'Outro');
        const complementText = !isCustom && complement && complement.toUpperCase() !== 'PIX' ? ` ${complement}` : '';
        const amountText = showAmount ? ` ${formatReceiptMoney(Number(p.amount) || 0)}` : '';
        const changeFor = Number(p.change_for) || 0;
        const changeText = changeFor > 0 ? ` (troco p/ ${formatReceiptMoney(changeFor)})` : '';
        return `${name}${complementText}${amountText}${changeText}`;
      })
      .join(' + ');
  }
  const orderChangeFor = Number(order.change_for) || 0;
  const orderChangeText = orderChangeFor > 0 ? ` (troco p/ ${formatReceiptMoney(orderChangeFor)})` : '';
  return `${(order.payment_method || '').toUpperCase()}${orderChangeText}`;
}

// TROCO A DEVOLVER: quanto o entregador separa na carteira. ESPELHO de
// src/lib/order-change.ts no app web (projetos separados, sem import entre eles) —
// mudou lá, muda aqui.
//
// A BASE É A PARCELA EM DINHEIRO, nunca o total: no pagamento dividido o troco é sobre o
// que vai ser pago em dinheiro. Devolve null sem troco, com troco ZERO (ruído numa ficha
// lida de relance) e com troco NEGATIVO (cadastro incoerente, que a cozinha leria como
// erro de sistema).
function resolveOrderChange(order: Order): { changeFor: number; cashAmount: number; changeDue: number } | null {
  const payments = order.metadata?.saipos?.payment_types;
  let changeFor = 0;
  let cashAmount = 0;

  if (Array.isArray(payments) && payments.length > 0) {
    for (const payment of payments) {
      const paymentChangeFor = Number(payment?.change_for) || 0;
      if (paymentChangeFor <= 0) continue;
      changeFor += paymentChangeFor;
      cashAmount += Number(payment?.amount) || 0;
    }
  } else {
    changeFor = Number(order.change_for) || 0;
    cashAmount = Number(order.total) || 0;
  }

  if (changeFor <= 0) return null;
  const changeDue = Math.round((changeFor - cashAmount) * 100) / 100;
  if (changeDue <= 0) return null;
  return { changeFor, cashAmount, changeDue };
}

// Rótulo da linha do troco na comanda. Diz o ATO ("levar"), nunca só "TROCO": a linha de
// cima já traz "(troco p/ R$ 100,00)" e um "TROCO:" solto seria lido como outro "troco
// para". Espelho de CHANGE_RECEIPT_LABEL no web.
const CHANGE_RECEIPT_LABEL = '*** LEVAR DE TROCO:';

// PIX pago ONLINE ainda aguardando o pagamento cair. O pedido nasce em
// 'ai_attention' com payment_status 'pending' — o QR é gerado, mas o cliente
// ainda não pagou. Só quando o webhook do Asaas confirma o PIX é que o pedido é
// liberado para produção ('confirmed'/'preparing'/'delivering') e/ou vira
// payment_status 'paid'. Enquanto isso NÃO acontece, o desktop não pode
// imprimir a comanda nem tocar o som (senão a cozinha recebe pedido não pago).
// Formas offline (dinheiro, cartão na entrega) não passam por aqui: imprimem na
// hora, como sempre.
function isAwaitingOnlinePixPayment(order: Order): boolean {
  // PIX (CHAVE) ESPERANDO O COMPROVANTE — ESPELHA `orderAwaitsPixKeyProof`
  // (src/lib/pix-key-proof.ts do web): a loja só confirma depois do comprovante,
  // então o pedido segurado não toca nem imprime, como o PIX online não pago.
  const proof = (order.metadata as any)?.pix_key_proof;
  if (
    (order.payment_method || '').toLowerCase() === 'pix_key' &&
    proof?.required === true &&
    proof?.status !== 'accepted' &&
    order.status !== 'cancelled'
  ) {
    return true;
  }
  const payments = order.metadata?.saipos?.payment_types;
  const requiresOnlinePix =
    (order.payment_method || '').toLowerCase() === 'pix' ||
    (Array.isArray(payments) &&
      payments.some((p) => p?.type === 'ONLINE' || String(p?.code || '').toUpperCase() === 'PARTNER_PAYMENT'));
  if (!requiresOnlinePix) return false;
  // Pagamento já caiu → liberado para imprimir/tocar. Cobre o PIX puro
  // (payment_status 'paid') e o pagamento misto (parte online cai, pedido vira
  // 'confirmed' mas segue 'pending' porque falta a parte da entrega).
  const released =
    order.payment_status === 'paid' ||
    ['confirmed', 'preparing', 'delivering'].includes(order.status);
  return !released;
}

// Formata created_at no fuso da loja (a máquina Windows pode estar em outro
// fuso/locale). ESPELHA formatDateTimeBR de src/lib/store-timezone.ts do web,
// para a comanda sair idêntica à pré-visualização do painel.
function formatOrderDateTime(value: string, timezone?: string | null): string {
  const date = new Date(value);
  try {
    return new Intl.DateTimeFormat('pt-BR', {
      timeZone: timezone || 'America/Sao_Paulo',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(date).replace(', ', ' ');
  } catch {
    return date.toLocaleString('pt-BR');
  }
}

export interface OrderItem {
  id: string;
  // Produto do cardápio (nulo no iFood/Goomer): é por ele que se acha a CATEGORIA do item,
  // e a categoria diz em qual impressora de setor ele sai. Ver ./print-stations.ts.
  product_id?: string | null;
  product_name: string;
  quantity: number;
  unit_price: number;
  subtotal: number;
  notes: string;
  complements: Array<{ name?: string; price?: number; groupName?: string | null; receiptLabel?: string | null; receiptFraction?: boolean | null }>;
  // Tamanho escolhido (colunas novas em order_items; pedidos antigos não têm).
  size_id?: string | null;
  size_name?: string | null;
  // Item de CORTESIA (brinde por valor mínimo). Pedidos anteriores à feature não têm.
  is_gift?: boolean | null;
}

export interface Store {
  id: string;
  name: string;
  address: string;
  phone: string;
  timezone?: string | null;
}

export interface Settings {
  autoPrint: boolean;
  soundEnabled: boolean;
  selectedPrinter: string;
  volume: number;
  /**
   * "Imprimir cupom fiscal neste computador". POR COMPUTADOR, como a impressora. NASCE SEM
   * ESCOLHA (ausente): com dois PCs na loja o cupom sairia no primeiro que pegasse, não
   * necessariamente no do caixa. Só o `true` explícito imprime; enquanto o lojista não escolhe,
   * o app avisa "Escolha se este computador imprime o cupom fiscal" e o painel cobre pelo plano B.
   */
  fiscalPrintHere?: boolean;
  /**
   * IMPRESSORAS POR SETOR: qual impressora do Windows DESTE computador é cada cadastro do
   * painel (`id do cadastro → nome da impressora`). POR COMPUTADOR, como `selectedPrinter`
   * (que é a do CAIXA e continua obrigatória). Cadastro AUSENTE daqui = ninguém escolheu
   * ainda (o app avisa e não imprime a via); `''` = "não imprimir neste computador". Nos dois
   * casos nada se perde: os itens continuam na comanda completa do caixa.
   */
  stationPrinters?: Record<string, string>;
}


/**
 * FILA DA COMANDA — o pedido que não imprimiu tem que sair quando o computador voltar.
 *
 * O INCIDENTE (Fogão a Lenha, 04/09/2026): caiu a energia três vezes e as comandas desses
 * momentos nunca saíram. O app JÁ retentava a impressão a cada 10s, mas só ENQUANTO
 * LIGADO: a lista de "o que já imprimi" vivia em `useRef`, ou seja, em RAM. Desligou, a
 * lista sumiu — e ao abrir, a linha de base marcava como já impresso tudo o que
 * encontrasse em aberto, exceto o confirmado nos últimos 5 minutos. Esses 5 minutos foram
 * dimensionados para o watchdog do webview (120s até o reload), NUNCA para queda de
 * energia, que dura muito mais. Resultado: energia voltando depois de 5 minutos, o pedido
 * nascia "já impresso" e a comanda não saía — em silêncio, sem aviso para ninguém.
 *
 * A CORREÇÃO É A LISTA SOBREVIVER AO DESLIGAMENTO. Ela passa a ser gravada em disco
 * (localStorage), e a linha de base deixa de afirmar "já imprimiu" sobre o que ela nunca
 * viu imprimir: ao voltar, o app compara o que o servidor tem em aberto com o que ELE
 * imprimiu, e manda para a impressora a diferença.
 *
 * A FILA É DESTE COMPUTADOR, e não da loja. Numa loja com dois PCs, cada um precisa
 * imprimir a SUA comanda — foi por isso que as vias extras pelo servidor foram revertidas
 * (`20260903234500_drop_order_extra_receipts.sql`). Por isso o carimbo que o servidor
 * guarda (`orders.receipt_printed_at`) serve ao painel e ao diagnóstico, e NUNCA veta a
 * impressão aqui: a máquina que perdesse a corrida ficaria sem papel nenhum, e "a comanda
 * some numa das duas máquinas" é bem pior de diagnosticar do que sair repetida.
 *
 * Espelha `src/lib/order-receipt-queue.ts` do web (projetos separados, sem import entre
 * eles); a varredura que amarra os dois lados está em `desktop-order-intake.test.ts`.
 */
const PRINTED_ORDERS_STORAGE_KEY = 'kyberfood.desktop.printedOrders';
const RECEIPT_QUEUE_SINCE_STORAGE_KEY = 'kyberfood.desktop.receiptQueueSince';

/**
 * Até quando um pedido pendente ainda merece papel.
 *
 * Seis horas cobrem qualquer queda dentro do MESMO expediente, que é o caso em que a
 * comanda ainda tem uso. Acima disso o pedido já foi resolvido de outro jeito, e cuspir a
 * comanda do almoço às 20h põe na bancada um pedido fantasma. O que fica de fora não é
 * engolido: vira aviso (`notifyStaleReceipt`).
 */
const RECEIPT_QUEUE_MAX_AGE_MS = 6 * 60 * 60 * 1000;

/** Por quanto tempo a lista gravada em disco é mantida — depois disso nada mais imprime mesmo. */
const PRINTED_ORDERS_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * DESFECHOS PENDENTES DO CUPOM FISCAL, em DISCO e por loja (o mesmo mecanismo da lista de
 * comandas impressas): o papel já saiu (ou já falhou) e o banco ainda não soube. Sobrevivem a
 * reinício e são regravados a cada volta da fila — nunca reimpressos. Disco ilegível = lista
 * vazia (o painel cobre o job preso pelo prazo de `claimed_at`).
 */
const FISCAL_OUTCOMES_STORAGE_KEY = 'kyberfood.desktop.fiscalOutcomes';

function loadFiscalOutcomes(storeId: string): PendingFiscalOutcome[] {
  try {
    return parseStoredFiscalOutcomes(localStorage.getItem(`${FISCAL_OUTCOMES_STORAGE_KEY}.${storeId}`));
  } catch {
    return [];
  }
}

function saveFiscalOutcomes(storeId: string, outcomes: PendingFiscalOutcome[]) {
  try {
    const key = `${FISCAL_OUTCOMES_STORAGE_KEY}.${storeId}`;
    if (outcomes.length === 0) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(outcomes));
  } catch {
    // Sem disco o desfecho fica só nesta volta: o painel cobre pelo prazo de `claimed_at`.
  }
}

function printedOrdersKey(storeId: string): string {
  // Por LOJA: o app pode ser reapontado para outra loja, e a lista de uma não diz nada
  // sobre a outra.
  return `${PRINTED_ORDERS_STORAGE_KEY}.${storeId}`;
}

/** Pedidos já impressos NESTA máquina: id -> quando saiu. Poda o que passou do TTL. */
function loadPrintedOrders(storeId: string): Map<string, number> {
  const printed = new Map<string, number>();
  try {
    const raw = localStorage.getItem(printedOrdersKey(storeId));
    if (!raw) return printed;
    const parsed = JSON.parse(raw) as Record<string, number>;
    const cutoff = Date.now() - PRINTED_ORDERS_TTL_MS;
    Object.entries(parsed || {}).forEach(([id, at]) => {
      if (typeof at === 'number' && at > cutoff) printed.set(id, at);
    });
  } catch {
    // Disco ilegível: o app volta ao comportamento de quem nunca imprimiu nada — e é o
    // `queueSince` (também perdido, logo redefinido para agora) que impede isso de virar
    // uma bobina inteira de histórico.
  }
  return printed;
}

function savePrintedOrders(storeId: string, printed: Map<string, number>) {
  try {
    const cutoff = Date.now() - PRINTED_ORDERS_TTL_MS;
    const obj: Record<string, number> = {};
    printed.forEach((at, id) => { if (at > cutoff) obj[id] = at; });
    localStorage.setItem(printedOrdersKey(storeId), JSON.stringify(obj));
  } catch {
    // Sem disco a fila degrada para o que era antes (memória): a impressão continua
    // funcionando, só não sobrevive ao desligamento.
  }
}

/**
 * Dá a comanda como RESOLVIDA neste computador sem imprimir nada — o caminho da impressão
 * desligada PELO PAINEL. Grava na mesma lista de impressos (memória + disco) para que
 * religar a chave não despeje na impressora os pedidos que o outro sistema já imprimiu.
 * O servidor NÃO é carimbado: o carimbo afirma que a comanda saiu DAQUI.
 */
function resolveReceiptWithoutPrinting(storeId: string | null, orderId: string, printedIds: Set<string>) {
  printedIds.add(orderId);
  if (!storeId) return;
  const printed = loadPrintedOrders(storeId);
  printed.set(orderId, Date.now());
  savePrintedOrders(storeId, printed);
}

/**
 * Desde quando ESTA instalação mantém fila.
 *
 * Na primeira execução da versão com fila — e depois de uma reinstalação, que leva a lista
 * junto — não há como saber o que já foi impresso antes. Sem este corte, o app cuspiria de
 * uma vez todas as comandas em aberto no instante da atualização.
 */
function resolveReceiptQueueSince(storeId: string): number {
  const key = `${RECEIPT_QUEUE_SINCE_STORAGE_KEY}.${storeId}`;
  try {
    const saved = Number(localStorage.getItem(key));
    if (Number.isFinite(saved) && saved > 0) return saved;
    const now = Date.now();
    localStorage.setItem(key, String(now));
    return now;
  } catch {
    return Date.now();
  }
}

/**
 * O instante que conta para a idade do pedido: a CONFIRMAÇÃO (no PIX, quando o pagamento
 * caiu), que é o momento em que a comanda passou a ser devida.
 */
function receiptReferenceTime(order: Order): number | null {
  const stamp = Date.parse(order.updated_at || order.created_at);
  return Number.isFinite(stamp) ? stamp : null;
}

type ReceiptQueueVerdict = 'print' | 'already_printed' | 'not_printable' | 'before_queue' | 'too_old' | 'screen_only' | 'hold';

/**
 * COMANDA QUE ESPERA (loja com o acréscimo ao pedido e "esperar e depois imprimir"): o servidor
 * carimba `metadata.print_hold_until` na criação, e a comanda automática — e o som de pedido
 * novo — só saem depois desse horário, para o que o cliente acrescentar logo depois sair junto.
 * ESPELHA src/lib/order-print-hold.ts (readOrderPrintHoldUntil, isOrderPrintHeld e
 * ORDER_PRINT_HOLD_SANITY_MS). `serverNow` é a hora do SERVIDOR estimada por este computador;
 * espera mais longa que o teto (10 min + 1 de folga) é relógio errado ou marca estranha: imprime.
 */
const ORDER_PRINT_HOLD_SANITY_MS = (10 + 1) * 60 * 1000;

function orderPrintHoldUntil(order: Pick<Order, 'metadata'>): number | null {
  const raw = order.metadata?.print_hold_until;
  if (typeof raw !== 'string' || !raw) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

function isOrderPrintHeld(order: Pick<Order, 'metadata'>, serverNow: number): boolean {
  const until = orderPrintHoldUntil(order);
  if (until === null || !Number.isFinite(serverNow)) return false;
  const remaining = until - serverNow;
  return remaining > 0 && remaining <= ORDER_PRINT_HOLD_SANITY_MS;
}

/**
 * A comanda automática ainda é DEVIDA (agora ou depois da espera)? ESPELHA isReceiptOwed de
 * src/lib/order-receipt-queue.ts: a reimpressão pedida pelo painel durante a espera conta como A
 * comanda do pedido (sai com as vias e a automática não repete).
 */
function isReceiptOwed(verdict: ReceiptQueueVerdict): boolean {
  return verdict === 'print' || verdict === 'hold';
}

/**
 * Pedido do salão que a loja mandou SÓ para a tela da cozinha (`metadata.auto_print === false`,
 * gravado pelo servidor). Só o `false` explícito vale. ESPELHA orderAutoPrintOff de
 * src/lib/order-receipt-queue.ts.
 */
function orderAutoPrintOff(order: Pick<Order, 'metadata'>): boolean {
  return order.metadata?.auto_print === false;
}

/**
 * O pedido chegou COM os itens? A comanda automática só sai se sim.
 *
 * O aviso do realtime traz só a linha de `orders`; os itens vêm numa segunda busca, e quando
 * ela falha (internet caindo no balcão) sobra o pedido sem itens. Imprimir essa cópia é
 * comanda sem o que fazer. Sem itens o pedido NÃO é marcado: o polling (10s), que sempre traz
 * os itens, imprime a comanda inteira. Trava: desktop-order-items-guard.test.ts.
 */
function orderItemsLoaded(order: Pick<Order, 'items'>): boolean {
  return Array.isArray(order.items) && order.items.length > 0;
}

function classifyReceiptPrint(
  order: Order,
  opts: { printedLocally: boolean; queueSince: number; now: number; serverNow?: number },
): ReceiptQueueVerdict {
  if (!['confirmed', 'preparing', 'delivering'].includes(order.status)) return 'not_printable';
  if (opts.printedLocally) return 'already_printed';
  if (orderAutoPrintOff(order)) return 'screen_only';

  const reference = receiptReferenceTime(order);
  // Sem data legível não dá para saber se é o pedido de agora ou o da semana passada;
  // tratar como antigo mantém o comportamento de sempre, e o oposto arriscaria despejar
  // histórico na bobina por causa de um campo malformado.
  if (reference === null) return 'before_queue';
  if (reference < opts.queueSince) return 'before_queue';
  if (opts.now - reference > RECEIPT_QUEUE_MAX_AGE_MS) return 'too_old';
  // COMANDA QUE ESPERA: comparada com a hora do SERVIDOR (estimada); sem ela, a deste computador.
  if (isOrderPrintHeld(order, opts.serverNow ?? opts.now)) return 'hold';
  return 'print';
}

// ===== POLLING DE PEDIDOS: só o que MUDOU =====
//
// O polling de 10s baixava a lista inteira dos últimos 50 pedidos, com os itens, a cada
// volta, em toda loja com o app aberto — 24 horas por dia. Medido no estudo de custo do
// Supabase (26/09/2026): era ~2/3 do tráfego de saída do KyberFood, e quase tudo era a
// MESMA lista de novo. Agora o app guarda os pedidos em aberto e pede à API só o que mudou
// desde a última resposta (`updatedSince`); a lista cheia continua vindo no arranque, a cada
// ORDERS_FULL_RESYNC_MS e sempre que o delta não for confiável.
//
// A GARANTIA DA COMANDA NÃO MUDA: todos os pedidos em aberto continuam passando por
// `processIncomingOrder` a cada volta, então a impressão que falhou é retentada como antes.
// O que mudou é de onde vem a lista — da memória, atualizada pelo delta — e não o que se
// faz com ela.

/** Pedidos que o app acompanha: a fila da IA e os que estão na cozinha / na rua. */
const ACTIVE_ORDER_STATUSES = ['ai_attention', 'confirmed', 'preparing', 'delivering'];

/**
 * De quanto em quanto tempo a lista inteira volta a ser pedida.
 *
 * O delta não enxerga pedido APAGADO nem o que eventualmente escapar do cursor; a lista
 * cheia periódica é a rede que reconcilia a memória com o banco.
 */
const ORDERS_FULL_RESYNC_MS = 5 * 60_000;

/**
 * Folga do cursor. O `updated_at` do pedido é gravado com o relógio do INÍCIO da transação
 * no banco, então uma mudança pode aparecer com um horário um pouco anterior à resposta que
 * a antecedeu. Pedir de novo um minuto de mudanças já vistas é barato e inofensivo (o
 * reprocessamento é idempotente); perder uma, não.
 */
const ORDERS_DELTA_OVERLAP_MS = 60_000;

interface OrdersSyncState {
  /** Loja a que este estado pertence: resposta de outra loja é descartada. */
  storeId: string;
  /** A partir de quando pedir mudanças. `null` = a próxima volta pede a lista inteira. */
  cursor: string | null;
  /** Quando a última lista inteira foi aplicada. */
  lastFullAt: number;
}

interface OrdersPollResponse {
  orders?: Order[];
  serverTime?: string;
  delta?: boolean;
  deltaLimit?: number;
}

/**
 * O pedaço da URL que decide lista inteira × só o que mudou.
 *
 * Sem cursor, ou com a lista inteira velha, volta a pedir tudo — é isso que reconcilia a
 * memória com o banco de tempos em tempos.
 */
function ordersSyncQuery(state: OrdersSyncState, now: number): string {
  if (!state.cursor) return '';
  if (now - state.lastFullAt >= ORDERS_FULL_RESYNC_MS) return '';
  return `&updatedSince=${encodeURIComponent(state.cursor)}`;
}

/**
 * Aplica uma resposta do polling à memória de pedidos em aberto.
 *
 * - Resposta SEM `delta: true` é SEMPRE uma lista inteira — inclusive a do servidor antigo,
 *   que ignora o `updatedSince`: a memória é reconstruída do zero, como era antes.
 * - Delta MESCLA: pedido em aberto entra/atualiza, pedido que saiu dos estados em aberto
 *   (concluído, cancelado) sai da memória.
 * - Delta que veio no teto (`deltaLimit`) pode ter deixado mudança para trás: ele é aplicado
 *   (cada linha é o estado atual do pedido) e o cursor é zerado, para a próxima volta pedir
 *   a lista inteira.
 * - Sem `serverTime` (servidor antigo) o cursor também fica nulo: o app continua pedindo a
 *   lista inteira, exatamente como fazia.
 */
function applyOrdersPoll(
  active: Map<string, Order>,
  state: OrdersSyncState,
  data: OrdersPollResponse,
  now: number,
): { active: Map<string, Order>; state: OrdersSyncState } {
  const orders = Array.isArray(data.orders) ? data.orders : [];
  const isDelta = data.delta === true;
  const next = isDelta ? new Map(active) : new Map<string, Order>();
  for (const order of orders) {
    if (!order?.id) continue;
    if (ACTIVE_ORDER_STATUSES.includes(order.status)) next.set(order.id, order);
    else next.delete(order.id);
  }

  const serverMs = typeof data.serverTime === 'string' ? Date.parse(data.serverTime) : NaN;
  const truncated = isDelta && typeof data.deltaLimit === 'number' && orders.length >= data.deltaLimit;
  const cursor = Number.isFinite(serverMs) && !truncated
    ? new Date(serverMs - ORDERS_DELTA_OVERLAP_MS).toISOString()
    : null;

  return {
    active: next,
    state: { storeId: state.storeId, cursor, lastFullAt: isDelta ? state.lastFullAt : now },
  };
}

/**
 * Comanda que ficou pendente tempo demais NÃO sai calada.
 *
 * Papel do almoço saindo à noite vira pedido fantasma na bancada, então ela não é impressa
 * — mas era exatamente esse silêncio que fazia o lojista descobrir o problema pelo cliente
 * cobrando a entrega. Uma notificação por pedido, como a de falha de impressão.
 */
const staleReceiptNotifiedIds = new Set<string>();
function notifyStaleReceipt(order: Order) {
  if (staleReceiptNotifiedIds.has(order.id)) return;
  staleReceiptNotifiedIds.add(order.id);
  try {
    if (window.Notification && Notification.permission === 'granted') {
      new Notification('Comanda antiga NÃO impressa', {
        body: `Pedido ${orderDisplayNumber(order)} ficou horas sem imprimir. Confira no painel e reimprima se ainda for preciso.`,
        icon: '/icon.png',
      });
    }
  } catch {
    /* o aviso é secundário: nunca pode derrubar o caminho da impressão */
  }
}

/**
 * IMPRESSORAS POR SETOR — o que este computador já fez de cada pedido (ver ./print-stations.ts).
 *
 * Existe para a RETENTATIVA não repetir papel: o pedido só conta como impresso quando a
 * comanda do caixa E as vias dos setores saíram, e o polling volta a cada 10s enquanto falta
 * alguma. Sem esta memória, a volta seguinte mandaria a comanda do caixa de novo (o contador
 * de vias dela é apagado quando ela termina) e repetiria a via da pizza que já saiu.
 *
 * Vive em memória, como `printedViasRef`: fechar o app no meio reimprime o pedido inteiro ao
 * voltar — papel repetido, nunca papel faltando.
 */
interface StationPrintState {
  /** Pedidos cuja comanda do CAIXA já saiu inteira (todas as vias). */
  cashierDone: Set<string>;
  /** Pedido → cadastros cuja via já saiu. */
  done: Map<string, Set<string>>;
  /**
   * Impressora do Windows → desde quando ela vem falhando (apagado no 1º sucesso). É por
   * IMPRESSORA, não por pedido: com a impressora da cozinha fora, só o primeiro pedido espera
   * o prazo; os seguintes tentam uma vez e já saem no caixa.
   */
  printerFailingSince: Map<string, number>;
  /** Pedido → itens separados por setor (lidos uma vez; a retentativa não consulta de novo). */
  groups: Map<string, Array<{ station: PrintStation; items: OrderItem[] }>>;
  /** Pedido → quando a leitura das categorias falhou pela 1ª vez. */
  lookupFailingSince: Map<string, number>;
}

function newStationPrintState(): StationPrintState {
  return {
    cashierDone: new Set(),
    done: new Map(),
    printerFailingSince: new Map(),
    groups: new Map(),
    lookupFailingSince: new Map(),
  };
}

/** O pedido terminou (tudo saiu): a memória dele não serve mais e cresceria sem fim. */
function forgetStationPrints(state: StationPrintState, orderId: string) {
  state.cashierDone.delete(orderId);
  state.done.delete(orderId);
  state.groups.delete(orderId);
  state.lookupFailingSince.delete(orderId);
}

/**
 * Avisa o balcão de que uma comanda NÃO saiu.
 *
 * O app passa a vida escondido na bandeja, então `setPrintError` (texto na tela) não é
 * visto por ninguém — era por isso que uma falha de impressão sumia sem deixar rastro.
 * UMA notificação por pedido: o polling retenta a cada 10s e avisar a cada tentativa
 * viraria spam, que é o jeito mais rápido de a equipe aprender a ignorar o aviso.
 */
const printFailureNotifiedIds = new Set<string>();
function notifyPrintFailure(order: Order, reason: string) {
  if (printFailureNotifiedIds.has(order.id)) return;
  printFailureNotifiedIds.add(order.id);
  try {
    if (window.Notification && Notification.permission === 'granted') {
      new Notification('Comanda NÃO impressa', {
        body: `Pedido ${orderDisplayNumber(order)} — ${reason}. Confira a impressora.`,
        icon: '/icon.png',
      });
    }
  } catch {
    /* o aviso é secundário: nunca pode derrubar o caminho da impressão */
  }
}

/**
 * A MESMA loja, com os mesmos dados — compara campo a campo, nunca a referência.
 *
 * A sessão é renovada sozinha (TOKEN_REFRESHED, ~1x por hora e a cada volta da internet), e
 * cada renovação relia a loja e chamava `setStore` com um objeto NOVO de conteúdo igual. Os
 * efeitos que dependem de `[store]` rodavam de novo a cada vez: o polling reiniciava, o
 * realtime e a fila de impressão eram refeitos e — o que custava papel — o contador de vias
 * (`printedViasRef`) era zerado, de modo que uma 2ª via que tinha falhado voltava a sair a
 * comanda inteira. Mesma loja com os mesmos dados mantém o objeto ANTIGO, e nada reinicia.
 */
function sameStore(a: Store | null, b: Store | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.id === b.id &&
    a.name === b.name &&
    a.address === b.address &&
    a.phone === b.phone &&
    (a.timezone ?? null) === (b.timezone ?? null)
  );
}

/**
 * Mesmo conteúdo, para listas e configurações que chegam do servidor sempre como objeto NOVO.
 *
 * O polling (10s) e o heartbeat (30s) gravavam no estado um array/objeto novo mesmo quando
 * nada tinha mudado, e o React redesenhava a tela inteira a cada volta — inclusive com a
 * janela escondida na bandeja o dia todo, num PC fraco de balcão. Conteúdo igual mantém a
 * referência antiga e o React não redesenha nada. Na dúvida (valor que não vira JSON),
 * responde "diferente": redesenhar à toa é o erro barato; deixar de mostrar um pedido não é.
 */
function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

/**
 * Pedidos que JÁ abriram a janela de impressão do navegador (o plano B quando a impressora
 * não responde).
 *
 * O plano B rodava a CADA tentativa: com a impressora desligada, o polling retenta a cada
 * 10s e cada volta abria uma janela nova — dezenas de MB cada, acumulando a tarde inteira
 * num PC de 4 GB, e todas invisíveis com o app escondido na bandeja. Agora a janela abre no
 * máximo UMA vez por pedido, e só com o app à vista (ver `printOrder`). A retentativa pela
 * impressora continua igual: é ela que imprime de verdade.
 */
const browserFallbackOrderIds = new Set<string>();

/**
 * DRIVER de cada impressora do Windows (`get_printer_driver` do Rust), por 5 min. Vai no heartbeat
 * (diagnóstico) e só decide o modo simples na TRANSIÇÃO, enquanto a opção da loja não chegou
 * (`./printer-driver.ts`). `null` = não deu para ler. Nunca rejeita.
 */
const PRINTER_DRIVER_CACHE_MS = 5 * 60_000;
const printerDriverCache = new Map<string, { driver: string | null; at: number }>();

async function readPrinterDriver(printerName: string | null | undefined): Promise<string | null> {
  const name = typeof printerName === 'string' ? printerName : '';
  if (!name.trim()) return null;
  const cached = printerDriverCache.get(name);
  if (cached && Date.now() - cached.at < PRINTER_DRIVER_CACHE_MS) return cached.driver;
  let driver: string | null = null;
  try {
    const raw = await invoke('get_printer_driver', { printerName: name });
    driver = typeof raw === 'string' && raw.trim() ? raw.trim() : null;
  } catch {
    driver = null;
  }
  printerDriverCache.set(name, { driver, at: Date.now() });
  return driver;
}

/**
 * A comanda desta impressora vai em TEXTO PURO? A opção da loja (`simplePrinter`) manda; sem ela,
 * o driver (transição). Ponto único: `decideSimplePrinter`.
 */
async function printerIsSimple(printerName: string | null | undefined, option: boolean | undefined): Promise<boolean> {
  if (option === true || option === false) return option;
  return decideSimplePrinter(option, await readPrinterDriver(printerName));
}

const DEFAULT_SETTINGS: Settings = {
  autoPrint: true,
  soundEnabled: true,
  selectedPrinter: '',
  volume: 0.5,
};

// Por enquanto o app desktop serve APENAS para receber pedidos, imprimir a
// comanda e tocar o som — a visualização/gerência de pedidos é feita no site.
// A UI de pedidos (filas, detalhes, aceitar/recusar, mudar status) fica OCULTA
// atrás desta flag, mas o código é mantido para reativar no futuro sem reescrever.
const SHOW_ORDER_MANAGEMENT = false;

// Carrega as configurações do dispositivo (impressora, som, auto-impressão)
// persistidas localmente, para não se perderem ao reabrir o app.
function loadStoredSettings(): Settings {
  try {
    const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) return DEFAULT_SETTINGS;
    return { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

// Supabase config.
// Fallbacks públicos: a URL do projeto e a anon key são as MESMAS embutidas no
// app web (públicas por design, protegidas por RLS). Usá-las como fallback
// garante que o app desktop funcione mesmo quando o build não injeta as
// variáveis VITE_* — antes, createClient('') estourava no carregamento do
// módulo, ANTES do React renderizar, e o resultado era a tela toda branca.
const FALLBACK_SUPABASE_URL = 'https://ieghgwrmzoewezzyxvfn.supabase.co';
const FALLBACK_SUPABASE_ANON_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImllZ2hnd3Jtem9ld2V6enl4dmZuIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzQyNzg0MTYsImV4cCI6MjA4OTg1NDQxNn0.iRnTWaiRohfC_i98mldxuhNKk1Gx23dySrkKhefArec';
// URL do painel web em produção (mesma origem da API que o desktop consome).
const FALLBACK_API_URL = 'https://kyberfood.com.br';

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL || FALLBACK_SUPABASE_URL;
const supabaseKey = import.meta.env.VITE_SUPABASE_ANON_KEY || FALLBACK_SUPABASE_ANON_KEY;
const apiUrl = import.meta.env.VITE_API_URL || FALLBACK_API_URL;
// Login persistente: o app roda numa loja e precisa ficar SEMPRE conectado —
// o lojista não pode ter que refazer login toda vez que liga o PC. Guardamos a
// sessão no localStorage (persistSession) e renovamos o token automaticamente
// (autoRefreshToken), de modo que enquanto o refresh token for válido o app
// reautentica sozinho ao abrir, sem pedir senha de novo.
const AUTH_STORAGE_KEY = 'kyberfood.desktop.auth';

/**
 * Credenciais salvas para o RELOGIN AUTOMÁTICO.
 *
 * Regra do produto: uma vez que a conta foi conectada neste PC, ela NUNCA se desconecta
 * sozinha. Sessão perdida (refresh token expirado depois de dias sem internet, relógio do
 * PC errado, sessão revogada do outro lado) não pode virar "tela de login esperando alguém
 * digitar" — isso é a loja muda, sem IA e sem comanda, até alguém reparar. Só o botão Sair
 * desconecta de verdade, e é ele que apaga o que está aqui.
 *
 * Sobre guardar a senha: ela vai para o disco CIFRADA pela DPAPI do Windows (a chave fica
 * com o Windows, por usuário) — ver `credential-vault.ts`, que também migra sozinho o
 * formato antigo (base64) sem nunca deixar a loja sem credencial. A senha em claro só existe
 * na memória do app.
 */

/**
 * Cadência do heartbeat. O servidor dá a loja como offline após 5 min sem batida
 * (DESKTOP_PRESENCE_GRACE_MS, em src/lib/store-availability.ts do app web), então 60s
 * ainda deixa 5 batidas de folga. Era 30s até 18/12/2026: a proteção da Hostinger barrou por
 * IP lojas que chamavam o site demais no almoço (ver `poll-cadence.ts`).
 */
const HEARTBEAT_INTERVAL_MS = 60_000;
/**
 * Intervalo MÍNIMO entre duas batidas que não são retentativa. Foco, volta da internet, volta
 * da aba, detector de suspensão e o efeito sendo remontado podem disparar batidas seguidas; no
 * incidente de 17/11/2026 um app em laço mandou mais de mil por minuto e ajudou a derrubar o
 * site de todas as lojas. Com esta trava, por mais que os gatilhos disparem, sai no máximo uma a
 * cada 5 s (o servidor tem o MESMO freio, `desktop-heartbeat-throttle.ts`).
 */
const HEARTBEAT_MIN_GAP_MS = 5_000;
/** Idem para a varredura da fila de impressão do painel: no máximo uma a cada 3 s. */
const PRINT_JOB_SWEEP_MIN_GAP_MS = 3_000;
/**
 * Prazo da consulta da varredura. Ela vai direto ao Supabase, que espera o token por dentro:
 * sem este sinal de cancelamento, a consulta presa sairia horas depois junto com as outras.
 * Cancelada, ela é descartada antes de ir à rede quando o token enfim chega.
 */
const PRINT_JOB_SWEEP_DEADLINE_MS = 20_000;

/**
 * FREIO DO RELOGIN AUTOMÁTICO — o teto que faltava no caminho de SUCESSO.
 *
 * INCIDENTE (15/09/2026, 10:32–10:52 UTC, a máquina do dono com a loja "KyberFood
 * Teste"): em 20 minutos o app fez **231 logins com senha BEM-SUCEDIDOS** (~12 por
 * minuto, um a cada 5s) e levou **477 respostas 429** do Supabase Auth. Parou de repente
 * quando o app foi fechado; 230 das 266 sessões do projeto inteiro nasceram nessa janela.
 *
 * A BOLA DE NEVE: o refresh do token toma 429 -> `getAuthHeaders()` devolve um token
 * vencido -> as chamadas voltam 401 -> relogin -> **dá certo**, sessão nova -> o 429
 * continua -> 401 de novo, 5 segundos depois. Cada volta gasta mais uma chamada de auth
 * e aproxima ainda mais do rate limit: quanto mais o app tentava se salvar, mais fundo
 * afundava.
 *
 * O `attemptAutoRelogin` só tinha backoff no `catch` — ou seja, apenas quando o login
 * FALHAVA. O laço observado nunca chegou lá, porque os logins davam 200.
 *
 * O freio NÃO pode virar desistência: a conta só sai pelo botão Sair (a Leley Sorvetes
 * Tanabi passou dois dias sem comanda por causa de um clique lá). Por isso ele só ESPACA
 * as tentativas, sem teto de quantidade — no pior caso o app tenta de 15 em 15 minutos,
 * para sempre.
 */
const RELOGIN_MIN_INTERVAL_MS = 60_000;
/** Teto da espera. Acima disso o app demoraria demais para voltar quando a rede voltar. */
const RELOGIN_MAX_INTERVAL_MS = 15 * 60_000;
/**
 * Acima deste silêncio, o relogin anterior é dado como RESOLVIDO e a espera volta a zero.
 * É o que separa "a sessão caiu de novo daqui a uma semana" (normal, relogar na hora) de
 * "o relogin não resolveu e o 401 voltou em segundos" (o laço).
 *
 * ELE TEM QUE SER MAIOR QUE `RELOGIN_MAX_INTERVAL_MS`, e isso não é folga arbitrária: o
 * silêncio só prova estabilidade quando o app estava OPERANDO nele. Se a espera máxima
 * passasse daqui, o próprio adiamento zeraria o contador ao voltar — o app teria ficado
 * "estável" só porque estava esperando —, o backoff nunca chegaria ao topo e voltaria a
 * martelar do zero. O freio afrouxaria sozinho, em silêncio. Trava em
 * `desktop-relogin-throttle.test.ts` ("o teto da espera é menor que o silêncio").
 */
const RELOGIN_STABLE_MS = 30 * 60_000;

/**
 * Quanto esperar antes do PRÓXIMO relogin, dado quantos já saíram em sequência sem que o
 * app ficasse estável no meio. Zero na primeira vez: um 401 legítimo e isolado (sessão
 * realmente expirada) continua sendo resolvido NA HORA, que é o que mantém o polling de
 * pedidos de pé.
 */
function reloginBackoffMs(streak: number): number {
  if (streak <= 0) return 0;
  return Math.min(RELOGIN_MAX_INTERVAL_MS, RELOGIN_MIN_INTERVAL_MS * 2 ** (streak - 1));
}

function saveCredentials(credentials: SavedCredentials) {
  try {
    // O cofre cifra, confere e grava (e espelha na reserva); a credencial já vale na hora.
    saveSavedCredentials(CREDENTIALS_STORAGE_KEY, credentials);
  } catch {
    /* sem storage o relogin automático não existe, mas o login normal continua */
  }
}

function loadCredentials(): SavedCredentials | null {
  return loadSavedCredentials(CREDENTIALS_STORAGE_KEY);
}

function clearCredentials() {
  try {
    forgetSavedCredentials(CREDENTIALS_STORAGE_KEY);
    localStorage.removeItem(CREDENTIALS_STORAGE_KEY);
    // A reserva TAMBÉM some: sem isto o botão Sair não desconectaria de verdade — a
    // restauração devolveria a credencial apagada no próximo arranque.
    void writeDeviceStateFile();
  } catch {
    /* ignora */
  }
}

/**
 * PREENCHIMENTO da tela de login — deliberadamente separado da credencial de cima.
 *
 * A de cima faz o app religar SOZINHO e por isso o botão Sair a apaga; se não apagasse,
 * "Sair" não sairia — o relogin automático reconectaria no segundo seguinte. Esta aqui
 * não dispara nada: ela só deixa o e-mail e a senha já digitados, para quem clicou em
 * Sair (ou teve a sessão recusada) voltar clicando UMA vez em Entrar.
 *
 * Guardá-la não é exposição nova: é o mesmo conteúdo que a outra chave já guarda, com a
 * mesma cifra (`credential-vault.ts`).
 */
function saveLoginPrefill(credentials: SavedCredentials) {
  try {
    saveSavedCredentials(LOGIN_PREFILL_STORAGE_KEY, credentials);
  } catch {
    /* sem storage a tela só abre vazia, como antes */
  }
}

function loadLoginPrefill(): SavedCredentials | null {
  return loadSavedCredentials(LOGIN_PREFILL_STORAGE_KEY);
}

/**
 * A senha salva foi RECUSADA (o lojista trocou a senha da conta). O e-mail continua
 * preenchido — ele não mudou —, mas a senha sai: deixá-la ali prometeria "é só clicar em
 * Entrar" para uma senha que o servidor acabou de rejeitar.
 */
function forgetPrefillPassword() {
  try {
    const prefill = loadLoginPrefill();
    if (!prefill) return;
    saveLoginPrefill({ email: prefill.email, password: '' });
  } catch {
    /* ignora */
  }
}

// Timeout em TODA chamada HTTP do Supabase (auth + REST). Sem isto, uma chamada
// pendurada (rede instável, endpoint lento, refresh de token) fica esperando
// PARA SEMPRE — foi o que deixava o app preso em "Conectando…" ao reabrir.
// Aborta em 15s para o fluxo nunca ficar travado.
const fetchWithTimeout: typeof fetch = (input, init) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  const external = init?.signal;
  if (external) {
    if (external.aborted) controller.abort();
    else external.addEventListener('abort', () => controller.abort(), { once: true });
  }
  return fetch(input, { ...init, signal: controller.signal }).finally(() => clearTimeout(timer));
};

const supabase = createClient(supabaseUrl, supabaseKey, {
  auth: {
    persistSession: true,
    autoRefreshToken: true,
    detectSessionInUrl: false,
    storageKey: AUTH_STORAGE_KEY,
    // A sessão (access + refresh token) vai ao disco CIFRADA pela DPAPI do Windows, e não
    // mais em claro no localStorage. O cofre lê o valor em claro que já existe, migra
    // sozinho e, em qualquer falha de cifra, grava como antes — ver `session-vault.ts`.
    storage: sessionVaultStorage,
    // Lock EM MEMÓRIA (processLock) no lugar do navigator.locks padrão: o
    // navigator.locks podia DEADLOCKAR ao reabrir o app após sair pela bandeja,
    // travando getSession/refresh e, com eles, a tela de "Conectando…" para
    // sempre. processLock é seguro para uma única janela (serializa os refreshes
    // em memória, sem depender de locks do navegador que não são liberados).
    lock: processLock,
  },
  global: { fetch: fetchWithTimeout },
});

/**
 * Chamada direta a uma função do banco, com prazo (`direct-db.ts`). Nunca lança: devolve o dado, ou
 * `null` com `authError` quando o problema é a sessão (aí quem resolve é o relogin automático).
 */
async function callDirectRpc(
  fn: string,
  // A chamada vem pronta de quem chama, com o NOME LITERAL da função: a varredura de
  // `browser-protected-columns.test.ts` só aceita RPC de nome fixo e da lista dela.
  run: () => PromiseLike<{ data: unknown; error: { message?: string; code?: string } | null; status?: number }>,
): Promise<{ data: unknown; authError: boolean }> {
  try {
    const { data, error, status } = await withDeadline(
      Promise.resolve(run()),
      DIRECT_CALL_DEADLINE_MS,
      `banco direto (${fn})`,
    );
    if (error) {
      console.warn(`Banco direto (${fn}) recusou:`, error.message || error);
      return { data: null, authError: isDirectAuthError(error, status) };
    }
    return { data, authError: false };
  } catch (err) {
    console.warn(`Banco direto (${fn}) falhou:`, err);
    return { data: null, authError: false };
  }
}

/** A batida direta no banco (presença deste computador). Falha = o site assume, como sempre foi. */
async function sendDirectBeat(
  storeId: string,
  deviceId: string,
  version: string | null,
  printerFields: Record<string, string | null>,
): Promise<{ ok: boolean; configRev: string | null }> {
  const reply = await callDirectRpc(DIRECT_BEAT_RPC, () => supabase.rpc('desktop_app_beat', {
    p_store_id: storeId,
    p_device_id: deviceId,
    p_app_version: version,
    // Sem impressora escolhida nada vai (o banco mantém o que já tem), como no corpo do site.
    p_printer: Object.keys(printerFields).length > 0 ? printerFields : null,
  }));
  return readBeatReply(reply.data);
}

// Identidade estável desta instalação. Uma loja pode ter mais de um PC com o app aberto;
// o servidor guarda uma linha de presença por dispositivo e considera a loja online se
// QUALQUER um estiver batendo. Sem um id por máquina, um PC sobrescreveria o outro.
const DEVICE_ID_STORAGE_KEY = 'kyberfood.desktop.deviceId';

function getDeviceId(): string {
  try {
    const saved = localStorage.getItem(DEVICE_ID_STORAGE_KEY);
    if (saved) return saved;
    const generated = globalThis.crypto?.randomUUID?.() || `device-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    localStorage.setItem(DEVICE_ID_STORAGE_KEY, generated);
    return generated;
  } catch {
    // Sem localStorage o app continua contando como presença, só perde a distinção
    // entre dispositivos da mesma loja.
    return 'default';
  }
}

/**
 * Prazo para obter o token antes de uma chamada ao site. Sem internet, `getSession()` fica
 * preso atrás da renovação da sessão (trava do supabase-js) — no incidente de 18/11/2026 o
 * app da Tempero de Mãe ficou 4h30 assim e, quando a internet voltou, soltou de uma vez tudo
 * o que tinha acumulado, e a Hostinger barrou o site de todas as lojas. Passado o prazo, a
 * chamada desiste ANTES de sair: o token que chega atrasado não vira requisição.
 */
const AUTH_HEADERS_DEADLINE_MS = 15_000;

// Chamadas simultâneas dividem o mesmo `getSession()`: preso, ele vira UM pendente, não um por tique.
const readSessionShared = shareInFlight(() => supabase.auth.getSession());

// A API web exige autenticação (cookie ou Bearer); o desktop envia o token da sessão Supabase.
async function getAuthHeaders(): Promise<Record<string, string>> {
  const { data: { session } } = await withDeadline(readSessionShared(), AUTH_HEADERS_DEADLINE_MS, 'token da sessão');
  return session?.access_token ? { Authorization: `Bearer ${session.access_token}` } : {};
}

// Audio context for notifications
let audioContext: AudioContext | null = null;

/**
 * Quanto tempo depois do último alarme o som é DESLIGADO (suspenso).
 *
 * Um AudioContext criado fica RODANDO para sempre: a thread de áudio acorda a cada poucos
 * milissegundos o dia inteiro, mesmo em silêncio — custo de processador à toa num PC fraco.
 * Suspender depois do alarme para isso; o próximo alarme o liga de novo pelo MESMO caminho
 * (`resume()`) que já existia para o contexto que nasce suspenso. A folga é larga (o alarme
 * dura ~1,8s) para uma rajada de pedidos não ficar ligando e desligando o som.
 */
const ALARM_IDLE_SUSPEND_MS = 15_000;
let audioSuspendTimer: ReturnType<typeof setTimeout> | null = null;

// Alarme de novo pedido: precisa ser CHAMATIVO e ALTO para a equipe ouvir na hora,
// mas curto (no máx. ~2s). Tocamos uma tríade ascendente repetida 3 vezes (~1,8s),
// com volume elevado, agendada com precisão pelo relógio do AudioContext.
function playNotificationSound() {
  if (!audioContext) {
    audioContext = new AudioContext();
  }
  const ctx = audioContext;
  // O contexto pode estar "suspended" (política de autoplay, ou desligado pelo
  // `ALARM_IDLE_SUSPEND_MS` depois do alarme anterior): tenta retomar.
  if (ctx.state === 'suspended') {
    ctx.resume().catch(() => {});
  }
  // Alarme novo cancela o desligamento agendado pelo anterior e agenda outro, contado a
  // partir de AGORA: senão o desligamento do alarme antigo cortaria este no meio.
  if (audioSuspendTimer) clearTimeout(audioSuspendTimer);
  audioSuspendTimer = setTimeout(() => {
    audioSuspendTimer = null;
    if (ctx.state === 'running') ctx.suspend().catch(() => {});
  }, ALARM_IDLE_SUSPEND_MS);

  const tone = (
    freq: number,
    startOffset: number,
    duration: number,
    type: OscillatorType = 'triangle',
    peak = 0.6,
  ) => {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.frequency.value = freq;
    osc.type = type;
    const startAt = ctx.currentTime + startOffset;
    // Envelope com ataque rápido e cauda curta -> soa "urgente" e recortado.
    gain.gain.setValueAtTime(0.0001, startAt);
    gain.gain.exponentialRampToValueAtTime(peak, startAt + 0.015);
    gain.gain.setValueAtTime(peak, startAt + Math.max(0.04, duration - 0.04));
    gain.gain.exponentialRampToValueAtTime(0.0001, startAt + duration);
    osc.start(startAt);
    osc.stop(startAt + duration + 0.02);
  };

  // 3 ciclos de ~0,6s = ~1,8s de alarme (dentro do teto de 2s). Cada ciclo é uma
  // tríade ascendente (Sol -> Si -> Mi agudo), em volume alto, que chama atenção.
  const CYCLE_COUNT = 3;
  const CYCLE_INTERVAL = 0.6; // segundos entre o início de cada ciclo
  for (let i = 0; i < CYCLE_COUNT; i++) {
    const base = i * CYCLE_INTERVAL;
    tone(784, base + 0.0, 0.15); // Sol5
    tone(988, base + 0.17, 0.15); // Si5
    tone(1319, base + 0.34, 0.22, 'sine', 0.7); // Mi6, acento mais forte
  }
}

function App() {
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  // Enquanto restauramos a sessão salva no arranque, mostramos um splash em vez
  // de piscar a tela de login (que faria o lojista achar que foi deslogado).
  const [authLoading, setAuthLoading] = useState(true);
  const [store, setStore] = useState<Store | null>(null);
  const [newOrders, setNewOrders] = useState<Order[]>([]);
  const [inProgressOrders, setInProgressOrders] = useState<Order[]>([]);
  const [settings, setSettings] = useState<Settings>(loadStoredSettings);
  const [printConfig, setPrintConfig] = useState<PrintConfig>(DEFAULT_PRINT_CONFIG);
  // Estado da trava de presença, respondido pelo heartbeat. `aiServing` começa true para
  // a tela não acusar problema antes da primeira batida; `heartbeatFailing` só liga depois
  // das retentativas, e é o que avisa o lojista de que a IA está prestes a parar.
  const [aiServing, setAiServing] = useState(true);
  const [heartbeatFailing, setHeartbeatFailing] = useState(false);
  // Modo da trava de presença desta loja, respondido pelo mesmo heartbeat. Só em
  // 'enforce' fechar/sair daqui derruba a IA — dizer isso na loja em 'off' seria um susto
  // falso, então a confirmação de saída só cita a IA quando é verdade.
  const [aiGateMode, setAiGateMode] = useState<string | null>(null);
  // A nota fiscal está ligada NESTA loja? Vem do heartbeat (`fiscalPrintEnabled`, calculado no
  // servidor). Começa e fica `false` sem a resposta: sem ela o app não consulta a fila do cupom
  // nem mostra a opção nas Configurações.
  const [fiscalPrintEnabled, setFiscalPrintEnabled] = useState(false);
  const fiscalPrintEnabledRef = useRef(false);
  // Fora dos efeitos de propósito: sobrevivem ao efeito ser remontado (é justamente a remontagem
  // em sequência que dispararia batidas e varreduras em rajada).
  const lastHeartbeatAtRef = useRef(0);
  const lastPrintSweepAtRef = useRef(0);
  // UMA rodada por vez em cada laço (`burst-guard.ts`): rodada presa não deixa outra começar,
  // então nada se acumula para sair em rajada quando a internet volta.
  const heartbeatGateRef = useRef(createLoopGate());
  // Quando o app foi ao SITE pela última vez e com qual impressão digital da configuração
  // (`direct-db.ts`): a batida vai direto ao banco e o site só entra quando precisa.
  const siteSyncRef = useRef<SiteSyncState>(INITIAL_SITE_SYNC);
  const ordersPollGateRef = useRef(createLoopGate());
  const printSweepGateRef = useRef(createLoopGate());
  const sessionCheckGateRef = useRef(createLoopGate());
  // Bloqueio do cupom fiscal que só aparece num job (bobina menor, impressora sumida): UM aviso
  // fixo na tela, sem notificação a cada volta.
  const [fiscalNotice, setFiscalNotice] = useState<string | null>(null);
  // Alguém tentou abrir o app pela SEGUNDA vez: esta janela foi trazida para a frente e o
  // aviso explica por quê (ver SINGLE_INSTANCE_EVENT).
  const [alreadyOpenNotice, setAlreadyOpenNotice] = useState(false);
  // Confirmação da saída da conta. O botão fica ao lado do de configurações e NÃO pedia
  // nada: um clique errado deslogava a loja, e sem login o app não imprime comanda
  // nenhuma — foi assim que a Leley Sorvetes Tanabi passou dois dias sem imprimir
  // (05/09/2026, um clique em "Sair da conta" às 17:27; ninguém percebeu).
  const [confirmLogout, setConfirmLogout] = useState(false);
  // Janela do "Destravar impressora" (confirma, roda e mostra o resultado).
  const [showResetPrinter, setShowResetPrinter] = useState(false);
  // Relogin automático em andamento: mostra "Reconectando…" em vez da tela de login, para
  // ninguém achar que precisa digitar a senha (e para o app não parecer deslogado).
  const [reconnecting, setReconnecting] = useState(false);
  // true SÓ durante o logout explícito (botão Sair). É o que separa "o lojista quis sair"
  // de "a sessão caiu" — no segundo caso o app tem que voltar sozinho.
  const loggingOutRef = useRef(false);
  const reloginBusyRef = useRef(false);
  const reloginTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Instante do último relogin BEM-SUCEDIDO e quantos saíram em sequência sem o app
  // ficar estável no meio. Juntos são o freio contra o laço de 15/09/2026 (ver
  // RELOGIN_MIN_INTERVAL_MS): sem eles, um 401 persistente vira uma sessão nova a cada
  // batida do polling, para sempre.
  const lastReloginAtRef = useRef(0);
  const reloginStreakRef = useRef(0);
  // Espera em curso entre duas tentativas: liga o aviso de conexão instável na tela.
  const [reloginWaiting, setReloginWaiting] = useState(false);
  const [appVersion, setAppVersion] = useState<string>('');
  // Refs para o handler de realtime sempre imprimir com os valores mais recentes
  // (o efeito de subscribe não re-roda a cada atualização de config/settings).
  const settingsRef = useRef(settings);
  const printConfigRef = useRef(printConfig);
  useEffect(() => { settingsRef.current = settings; }, [settings]);
  useEffect(() => { printConfigRef.current = printConfig; }, [printConfig]);
  // Impressão automática desligada PELO PAINEL (ver loadPanelAutoPrint). O ref é o que
  // `processIncomingOrder` (memoizado) lê; o estado é o aviso na tela. Os dois são escritos
  // JUNTOS, nunca por efeito: o efeito roda depois do render, e nessa janela o polling já
  // teria impresso com o valor antigo.
  const panelAutoPrintRef = useRef(true);
  const [panelAutoPrint, setPanelAutoPrint] = useState(true);
  // Refs das listas para os handlers de realtime/reconciliação lerem o estado
  // atual sem recriar o canal a cada mudança.
  const newOrdersRef = useRef(newOrders);
  const inProgressOrdersRef = useRef(inProgressOrders);
  useEffect(() => { newOrdersRef.current = newOrders; }, [newOrders]);
  useEffect(() => { inProgressOrdersRef.current = inProgressOrders; }, [inProgressOrders]);
  // Pedidos que já ALERTAMOS (som + notificação), para não tocar duas vezes —
  // seja pelo realtime, seja pelo polling de segurança. Dedup SEPARADO da
  // impressão: o alerta pode sair na chegada ('ai_attention') e a comanda só ao
  // CONFIRMAR — por isso o mesmo pedido precisa ser reprocessado depois do alerta.
  const seenOrderIdsRef = useRef<Set<string>>(new Set());
  // Pedidos cuja comanda já IMPRIMIMOS, para imprimir exatamente 1x. A regra do
  // negócio é: imprimir SÓ quando o pedido chega em CONFIRMADO (nunca em
  // 'ai_attention'/aguardando aprovação). Ver processIncomingOrder.
  const printedOrderIdsRef = useRef<Set<string>>(new Set());
  // Pedidos com impressão EM ANDAMENTO. `printedOrderIdsRef` só recebe o pedido depois
  // que o spooler aceita a comanda; enquanto a impressão corre, é este conjunto que
  // impede o realtime e o polling (que rodam em paralelo) de mandarem a mesma comanda
  // duas vezes. Sem ele, mover a marcação para depois do sucesso abriria duplicata.
  const printingOrderIdsRef = useRef<Set<string>>(new Set());
  /**
   * Quantas vias de cada pedido JÁ SAÍRAM nesta máquina.
   *
   * Sem isto, uma falha na 2ª via faria a retentativa do polling imprimir a comanda INTEIRA
   * de novo — a cozinha receberia a 1ª via duas vezes. Com o contador, a retentativa continua
   * de onde parou, e o pedido só é dado como impresso quando TODAS as vias saíram: nenhum
   * pedido fica com menos vias do que o lojista configurou.
   */
  const printedViasRef = useRef<Map<string, number>>(new Map());
  // De qual loja é o contador acima: ele só é zerado quando a loja MUDA (ver o efeito do polling).
  const printedViasStoreIdRef = useRef<string>('');
  // IMPRESSORAS POR SETOR: o que já saiu de cada pedido (ver `StationPrintState`). Zerado
  // junto com o contador de vias, pelas mesmas razões.
  const stationPrintStateRef = useRef<StationPrintState>(newStationPrintState());
  // Linha de base: na 1ª sincronização após o login NÃO alertamos os pedidos que
  // já existiam. Ela vale só para o SOM/notificação — a impressão é decidida pela fila
  // gravada em disco, senão a comanda pendente de uma queda de energia nasceria "já
  // impressa" e nunca sairia (ver o bloco da fila da comanda).
  const baselineDoneRef = useRef(false);
  /**
   * Pedidos em aberto que o polling conhece, mantidos pelo delta (ver o bloco "POLLING DE
   * PEDIDOS: só o que MUDOU"), e o cursor de onde pedir as próximas mudanças.
   */
  const activeOrdersRef = useRef<Map<string, Order>>(new Map());
  const ordersSyncRef = useRef<OrdersSyncState>({ storeId: '', cursor: null, lastFullAt: 0 });
  /**
   * O realtime de pedidos está entregando (canal `SUBSCRIBED`)? Com ele vivo, a busca de pedidos
   * pelo site espaça para 60 s (`poll-cadence.ts`). Nasce `false`: até conectar, 10 s.
   */
  const ordersRealtimeLiveRef = useRef(false);
  /** Quando saiu a última busca de pedidos do laço periódico (relógio do PC, só para espaçar). */
  const lastOrdersPollAtRef = useRef(0);
  /**
   * Contexto da fila de comandas: a loja e desde quando ESTA instalação a mantém.
   *
   * Vive num ref porque `processIncomingOrder` é memoizado com deps vazias (para o polling
   * não recriar o callback a cada render) e mesmo assim precisa do valor atual.
   */
  const receiptQueueRef = useRef<{ storeId: string; since: number }>({ storeId: '', since: Date.now() });
  // Ref sempre apontando para o printOrder mais recente, para o polling (memoizado)
  // imprimir sem capturar um closure antigo.
  const printOrderRef = useRef<(order: Order, options?: { copies?: number }) => Promise<boolean>>(async () => false);
  // Mesmo motivo: avisar o servidor de que a comanda saiu, a partir do callback memoizado.
  const markReceiptPrintedRef = useRef<(orderId: string) => Promise<void>>(async () => {});
  /**
   * Reimpressão pedida pelo painel, pelo MESMO caminho da comanda automática.
   *
   * `true` = saiu; `false` = a impressora falhou; `null` = não deu para montar a comanda
   * (pedido não encontrado), e aí o chamador cai no texto que veio no job.
   */
  const reprintReceiptRef = useRef<((orderId: string) => Promise<boolean | null>) | null>(null);
  const deliveryQrTestPrintRef = useRef<
    ((printerName: string, options?: { deliveryQr?: boolean }) => Promise<{ ok: boolean; message: string }>) | null
  >(null);
  const [showSettings, setShowSettings] = useState(false);
  const [selectedOrder, setSelectedOrder] = useState<Order | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Erro de impressão visível na tela (o app vive na bandeja: console não basta).
  const [printError, setPrintError] = useState<string | null>(null);
  // RELÓGIO DO COMPUTADOR ERRADO (incidente Q Sabor, 11/10/2026): o login confere o
  // vencimento do token com o relógio LOCAL, então com a data/hora errada o app desloga e
  // fica reconectando sem dizer por quê. Este aviso diz a causa e como corrigir.
  const [clockNotice, setClockNotice] = useState<ClockSkewNotice | null>(null);
  // Âncora da hora do SERVIDOR para a fila do cupom fiscal: a hora medida aqui + o
  // `performance.now()` do mesmo instante (`fiscalClockAnchor`). A idade do job é contada por
  // ela e pelo relógio monotônico, nunca pelo relógio cru do PC; `null` sem medida confiável.
  const fiscalClockRef = useRef<FiscalServerClock | null>(null);
  // A MESMA âncora estima a hora do servidor para a COMANDA QUE ESPERA (`print_hold_until`).
  // Sem medida confiável, o relógio deste computador (o motor ignora espera absurda).
  const serverNowEstimateRef = useRef<() => number>(
    () => fiscalServerNowMs(fiscalClockRef.current, performance.now()) ?? Date.now(),
  );
  const checkClock = useCallback(async () => {
    try {
      const sentAtMs = Date.now();
      const res = await httpJson<{ now?: unknown }>(`${apiUrl}/api/time`, { timeoutSeconds: 10 });
      const receivedAtMs = Date.now();
      const receivedPerfMs = performance.now();
      if (!res.ok) return;
      const skew = measureClockSkew({ sentAtMs, receivedAtMs, serverNowMs: res.data?.now });
      // Medida não confiável (rede lenta, resposta estranha) não muda nada: sem certeza,
      // nada é afirmado — nem o aviso aparece, nem um aviso verdadeiro some.
      if (skew === null) return;
      fiscalClockRef.current = fiscalClockAnchor(receivedAtMs, skew, receivedPerfMs);
      setClockNotice(describeClockSkew(skew, Date.now(), 'app'));
    } catch {
      // Sem internet não há como conferir; o aviso de conexão já cobre esse caso.
    }
  }, []);
  useEffect(() => {
    void checkClock();
    const interval = window.setInterval(() => void checkClock(), CLOCK_CHECK_INTERVAL_MS);
    return () => window.clearInterval(interval);
  }, [checkClock]);
  // Quando a conta cai ou o login falha, confere de novo na hora: é exatamente o sintoma
  // que o relógio errado produz, e quem acabou de acertar o relógio vê o aviso sumir.
  useEffect(() => {
    if (reconnecting || error) void checkClock();
  }, [reconnecting, error, checkClock]);
  // Aviso ao mudar status (falha de rede, conflito de concorrência, Saipos) —
  // sem isto o botão "parecia" não funcionar quando a chamada falhava.
  const [actionError, setActionError] = useState<string | null>(null);
  // "Com quem saiu?": a janela aberta quando o "Saiu para Entrega" de um pedido de entrega pergunta o entregador.
  const [courierAsk, setCourierAsk] = useState<CourierAsk | null>(null);
  // Trava POR PEDIDO: o GET da lista e a janela aberta de cada pedido (o POST solta antes de sair).
  const courierPendingRef = useRef<Set<string>>(new Set());
  // Fila dos pedidos que já buscaram a lista e esperam a vez da janela (ordem de chegada).
  const courierQueueRef = useRef<CourierQueueItem[]>([]);
  // Pedidos com a lista sendo buscada agora (o botão daquele pedido mostra "Buscando entregadores...").
  const [courierFetchingIds, setCourierFetchingIds] = useState<ReadonlySet<string>>(() => new Set());
  // O pedido da janela "Com quem saiu?" aberta (uma por vez; null = nenhuma).
  const courierWindowOrderRef = useRef<string | null>(null);
  // Sinal do heartbeat: 'on' só com a roteirização da loja ligada; null = o "saiu" de hoje.
  const routingSignalRef = useRef<'on' | null>(null);
  // Última atividade (pedido recebido/impresso) — mostrada no painel de status
  // para a equipe ter certeza de que o app está recebendo e imprimindo.
  const [lastOrderInfo, setLastOrderInfo] = useState<{ number: string; at: number; printed: boolean } | null>(null);
  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null);
  const [updateDismissed, setUpdateDismissed] = useState(false);
  const [updateCheck, setUpdateCheck] = useState<UpdateCheck>({ state: 'idle' });

  /**
   * Verifica se há versão mais nova publicada.
   *
   * Roda sozinha ao abrir e a cada 6h, mas TAMBÉM é acionável pelo lojista (`manual`):
   * antes só existia a checagem silenciosa, então quem não via o botão aparecer não tinha
   * como saber se estava atualizado ou se a checagem tinha simplesmente falhado. No modo
   * manual o resultado é sempre dito em voz alta — inclusive "já está atualizado".
   */
  const checkForUpdate = useCallback(async (manual = false) => {
    if (manual) setUpdateCheck({ state: 'checking' });

    try {
      const currentVersion = await getVersion();
      // Reaproveitado no heartbeat: saber qual versão está em cada loja ajuda a
      // diagnosticar uma presença que não aparece, e alimenta a comparação de versões
      // na página de Integrações do painel.
      setAppVersion(currentVersion);

      const manifest = await fetchLatestManifest();
      const latest = String(manifest?.version ?? '').trim();
      if (!latest) throw new Error('manifesto sem versão');

      if (compareVersions(latest, currentVersion) > 0) {
        setUpdateInfo({
          version: latest,
          url: String(manifest?.url_win || FALLBACK_DOWNLOAD_URL),
          notes: manifest?.notes ? String(manifest.notes) : undefined,
        });
        // Uma versão nova reabre o aviso mesmo que a anterior tenha sido dispensada.
        setUpdateDismissed(false);
        setUpdateCheck({ state: 'outdated', latest });
      } else {
        setUpdateInfo(null);
        setUpdateCheck({ state: 'up-to-date', latest });
      }
    } catch (err) {
      console.warn('Falha ao verificar atualização:', err);
      setUpdateCheck({ state: 'error' });
    }
  }, []);

  useEffect(() => {
    let cancelled = false;

    // No ARRANQUE a atualização é aplicada sozinha (o app reinicia já na versão nova).
    // Não instalando nada — updater desligado, sem versão nova, ou falha — cai na checagem
    // de sempre, que só AVISA. Ou seja: esta linha nunca tira um aviso que já existia.
    void (async () => {
      const restarting = await installUpdateOnLaunch();
      if (restarting || cancelled) return;
      checkForUpdate();
    })();

    // Reverifica a cada 6 horas enquanto o app estiver aberto. Aqui NÃO se instala: só
    // acende o botão, porque reiniciar no meio do expediente perde pedido.
    const interval = setInterval(() => checkForUpdate(), 6 * 60 * 60 * 1000);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [checkForUpdate]);

  // A confirmação "já está atualizado" é passageira: some sozinha para não virar ruído
  // permanente no cabeçalho.
  useEffect(() => {
    if (updateCheck.state !== 'up-to-date' && updateCheck.state !== 'error') return;
    const timer = setTimeout(() => setUpdateCheck({ state: 'idle' }), 6000);
    return () => clearTimeout(timer);
  }, [updateCheck]);

  // "O KyberFood já está aberto": quem clica no atalho pela segunda vez tem a janela
  // trazida para a frente pelo Rust (plugin de instância única) e lê aqui o porquê. Sem
  // esta linha a janela apareceria do nada e a pessoa continuaria clicando no atalho.
  useEffect(() => {
    if (!isTauri) return;
    let cancelled = false;
    let unlisten: (() => void) | null = null;
    void listen(SINGLE_INSTANCE_EVENT, () => {
      if (cancelled) return;
      setAlreadyOpenNotice(true);
    })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      })
      // Falhar aqui custa o aviso, nunca o app: a janela continua sendo trazida para a
      // frente pelo Rust, que é a metade que resolve o problema.
      .catch((err) => console.warn('Falha ao ouvir o aviso de app já aberto:', err));
    return () => {
      cancelled = true;
      if (unlisten) unlisten();
    };
  }, []);

  // O aviso some sozinho: ele explica um clique que já passou, e ficar para sempre na tela
  // vira ruído em cima dos avisos que o lojista PRECISA ler (impressora, conexão).
  useEffect(() => {
    if (!alreadyOpenNotice) return;
    const timer = setTimeout(() => setAlreadyOpenNotice(false), ALREADY_OPEN_NOTICE_MS);
    return () => clearTimeout(timer);
  }, [alreadyOpenNotice]);

  // Sessão caiu com a confirmação aberta (o relogin automático leva a tela para
  // "Reconectando…"): ao voltar, o modal reapareceria perguntando se a pessoa quer sair de
  // uma conta que ela nunca pediu para deixar.
  useEffect(() => {
    if (!isAuthenticated) setConfirmLogout(false);
  }, [isAuthenticated]);

  const handleUpdateClick = async () => {
    if (!updateInfo) return;

    // Com o updater nativo ligado, o botão INSTALA e reinicia — o lojista não precisa
    // baixar nem passar pelo instalador do Windows. Aqui reiniciar é seguro: foi ele quem
    // pediu, na hora que escolheu. (Versão Windows 7: nunca — o pacote nativo é o de 64 bits.)
    try {
      const { shouldUpdate } = IS_WIN7_BUILD ? { shouldUpdate: false } : await checkUpdate();
      if (shouldUpdate) {
        setUpdateCheck({ state: 'installing' });
        await writeDeviceStateFile();
        await installUpdate();
        await relaunch();
        return;
      }
    } catch (err) {
      console.warn('Instalacao automatica indisponivel, abrindo o download:', err);
    }

    // Sem updater nativo (ou se ele falhar), o caminho é o de sempre: baixar o instalador.
    setUpdateCheck({ state: 'idle' });
    try {
      await openExternal(updateInfo.url);
    } catch {
      window.open(updateInfo.url, '_blank');
    }
  };

  // Persiste as configurações do dispositivo sempre que mudam.
  useEffect(() => {
    try {
      localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
      // Espelha na reserva: é o que devolve a impressora e o som depois de uma atualização.
      void writeDeviceStateFile();
    } catch {
      /* ignora falha de storage */
    }
  }, [settings]);

  // Sinal de vida para o watchdog NATIVO (RendererWatchdog, em src-tauri/src/main.rs).
  //
  // Fora de qualquer condição de login de propósito: se o WebView2 congelar — o que já
  // derrubou a IA com o app aberto na bandeja —, quem percebe e ressuscita é o Rust, e ele
  // só consegue perceber pela ausência deste ping.
  useEffect(() => {
    if (!isTauri) return;
    const ping = () => { invoke('renderer_alive').catch(() => {}); };
    ping();
    const id = setInterval(ping, 15_000);
    return () => clearInterval(id);
  }, []);

  // Heartbeat: avisa o servidor que o app está online e busca a configuração de impressão
  // atual definida pelo lojista.
  //
  // Este heartbeat NÃO é mais só cosmético: é ele que mantém a IA atendendo no WhatsApp
  // (o servidor considera a loja offline após 5 min sem batida). Por isso ele bate a cada
  // 60s — 5 batidas de folga —, tem retentativa curta em caso de falha, volta a bater
  // assim que a máquina acorda ou a rede retorna, e o resultado vira um selo na tela.
  useEffect(() => {
    if (!isAuthenticated || !store) return;
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    // A impressora do CAIXA, o driver e o modo que vale agora (`printer-driver.ts`), para o
    // servidor saber como cada loja imprime. Sem impressora escolhida, nada vai (o corpo de sempre).
    const heartbeatPrinterFields = async (): Promise<Record<string, string | null>> => {
      const printerName = settingsRef.current.selectedPrinter;
      if (!printerName) return {};
      const driver = await readPrinterDriver(printerName);
      const simple = decideSimplePrinter(printConfigRef.current.simplePrinter, driver);
      return { printer_name: printerName, printer_driver: driver, printer_mode: simple ? 'text_only' : 'escpos' };
    };

    // Sessão ou loja nova: a primeira batida busca a configuração no site, como sempre.
    siteSyncRef.current = INITIAL_SITE_SYNC;

    const sendHeartbeat = async (attempt = 0) => {
      if (cancelled) return;
      // Trava contra rajada: batida nova (não retentativa) a menos de 5 s da anterior não sai.
      if (attempt === 0) {
        const agora = Date.now();
        if (agora - lastHeartbeatAtRef.current < HEARTBEAT_MIN_GAP_MS) return;
        if (heartbeatGateRef.current.busy()) return;
        lastHeartbeatAtRef.current = agora;
      }
      // Uma batida por vez: a anterior presa (esperando o token) não deixa outra começar.
      if (!heartbeatGateRef.current.tryEnter()) return;
      // A BATIDA VAI DIRETO AO BANCO (`direct-db.ts`): é ela que mantém a loja "conectada", e não
      // pode depender de a internet da loja alcançar o site (a Hostinger barra IP). O site só
      // entra abaixo quando a batida direta falha, quando a configuração mudou ou de 5 em 5 min.
      const printerFields = await heartbeatPrinterFields().catch(() => ({} as Record<string, string | null>));
      const direct = await sendDirectBeat(store.id, getDeviceId(), appVersion || null, printerFields);
      if (cancelled) {
        heartbeatGateRef.current.leave();
        return;
      }
      const beatAt = Date.now();
      if (!shouldSyncSiteNow({ now: beatAt, directOk: direct.ok, configRev: direct.configRev, state: siteSyncRef.current })) {
        setHeartbeatFailing(false);
        heartbeatGateRef.current.leave();
        return;
      }
      try {
        // Pelo cliente nativo (httpJson): um bloqueio de CORS aqui deixaria a configuração de
        // impressão parada sem nenhum sintoma visível — o mesmo tipo de falha silenciosa que
        // quebrava a verificação de atualização.
        const res = await httpJson<{
          print_config?: unknown;
          // `mode` é a trava de presença DESTA loja ('off' | 'warn' | 'enforce'):
          // só em 'enforce' fechar o app derruba a IA, e é isso que decide se a
          // confirmação de saída pode dizer que a atendente vai parar.
          ai_gate?: { ai_serving?: boolean; mode?: string };
          // A nota ligada na loja (servidor): só o `true` liga a fila do cupom fiscal.
          fiscalPrintEnabled?: boolean;
          // 'on' = a roteirização da loja está ligada ("Com quem saiu?"). Ausente = o "saiu" de hoje.
          routing?: string;
        }>(
          `${apiUrl}/api/desktop/heartbeat?storeId=${store.id}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...(await getAuthHeaders()) },
            body: { device_id: getDeviceId(), app_version: appVersion || null, ...printerFields },
          }
        );
        // 401 = o token da sessão não vale mais. Não adianta repetir a batida com ele: a
        // conta precisa voltar, e é o relogin automático que faz isso (com a credencial
        // salva). Sem este ramo, a loja ficaria offline até alguém abrir o app e digitar.
        if (res.status === 401) {
          void reloginRef.current();
          throw new Error('HTTP 401');
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);

        const data = res.data;
        if (cancelled) return;
        if (data?.print_config) {
          const config = normalizePrintConfig(data.print_config);
          setPrintConfig(prev => (sameJson(prev, config) ? prev : config));
          panelAutoPrintRef.current = config.autoPrint;
          setPanelAutoPrint(config.autoPrint);
          savePanelAutoPrint(store.id, config.autoPrint);
          savePanelStations(store.id, config.stations);
          savePanelDeliveryQr(store.id, config.deliveryQr === true);
          savePanelSimplePrinter(store.id, config.simplePrinter);
        }
        setAiServing(data?.ai_gate?.ai_serving !== false);
        setAiGateMode(typeof data?.ai_gate?.mode === 'string' ? data.ai_gate.mode : null);
        fiscalPrintEnabledRef.current = data?.fiscalPrintEnabled === true;
        setFiscalPrintEnabled(fiscalPrintEnabledRef.current);
        routingSignalRef.current = readRoutingSignal(data);
        siteSyncRef.current = nextSiteSyncState(siteSyncRef.current, { ok: true, now: beatAt, configRev: direct.configRev });
        setHeartbeatFailing(false);
      } catch (err) {
        console.warn('Falha no heartbeat do desktop:', err);
        // Sem resposta do site não há sinal: o "saiu" segue o de hoje até a próxima resposta.
        routingSignalRef.current = null;
        siteSyncRef.current = nextSiteSyncState(siteSyncRef.current, { ok: false, now: beatAt, configRev: null });
        if (cancelled) return;
        // A batida direta entrou: a loja ESTÁ conectada. Só o site não respondeu, e ele não é
        // martelado (a próxima ida espera `SITE_SYNC_RETRY_MS`); a configuração fica a última.
        if (direct.ok) {
          setHeartbeatFailing(false);
          return;
        }
        // Backoff curto (5s, 10s, 20s) DENTRO do ciclo de 60s: um soluço de rede não pode
        // derrubar a IA por engano. Esgotadas as tentativas, só acende o aviso na tela — o
        // intervalo continua batendo, então o app se recupera sozinho quando a rede volta.
        if (attempt < 2) {
          retryTimer = setTimeout(() => sendHeartbeat(attempt + 1), 5_000 * 2 ** attempt);
        } else {
          setHeartbeatFailing(true);
        }
      } finally {
        heartbeatGateRef.current.leave();
      }
    };

    const beatNow = () => sendHeartbeat();

    beatNow();
    // A cada 60s: mantém o status "conectado" e sincroniza a config de impressão.
    const interval = setInterval(beatNow, HEARTBEAT_INTERVAL_MS);
    // Voltar de suspensão do PC ou de queda de rede: bate na hora em vez de esperar o
    // próximo tick — é justamente o momento em que a IA está parada esperando o app.
    window.addEventListener('online', beatNow);
    window.addEventListener('focus', beatNow);
    document.addEventListener('visibilitychange', beatNow);

    // Detector de congelamento/suspensão: se o relógio andou MUITO mais que o tique de 5s,
    // este webview esteve parado (PC suspenso, timer estrangulado) e o servidor pode já ter
    // dado a loja como offline. Bate imediatamente em vez de esperar o ciclo normal.
    let lastTick = Date.now();
    const driftWatch = setInterval(() => {
      const now = Date.now();
      if (now - lastTick > 20_000) beatNow();
      lastTick = now;
    }, 5_000);

    return () => {
      cancelled = true;
      clearInterval(interval);
      clearInterval(driftWatch);
      if (retryTimer) clearTimeout(retryTimer);
      window.removeEventListener('online', beatNow);
      window.removeEventListener('focus', beatNow);
      document.removeEventListener('visibilitychange', beatNow);
    };
  }, [isAuthenticated, store, appVersion]);

  // Alerta (som + notificação) e IMPRESSÃO da comanda de um pedido. Idempotente:
  // chamado por realtime e polling, com dedup próprio para cada ação, então pode
  // ser invocado à vontade a cada avistamento do pedido.
  //
  // Regra de impressão (a que o lojista pediu): a comanda sai UMA vez, e SÓ
  // quando o pedido chega em CONFIRMADO (ou além) — NUNCA em 'ai_attention'
  // (pedido ainda aguardando aprovação). Como o alerta pode sair antes (na
  // chegada), o dedup de impressão é SEPARADO do dedup de alerta: um pedido que
  // já tocou o som em 'ai_attention' ainda precisa imprimir ao virar 'confirmed'.
  const processIncomingOrder = useCallback((order: Order) => {
    // PIX pago online: segura o som + a impressão até o pagamento cair. NÃO marca
    // como visto/impresso — assim, quando o pedido virar 'confirmed'/'paid', o
    // polling ou o realtime reprocessam e a comanda sai (com som) no momento certo.
    if (isAwaitingOnlinePixPayment(order)) return;

    // COMANDA QUE ESPERA (`metadata.print_hold_until`): a loja escolheu esperar alguns minutos
    // antes de imprimir, para o que o cliente acrescentar logo depois sair junto. Segura o som +
    // a impressão como o PIX acima, sem marcar nada: o polling (10s) passa o pedido por aqui de
    // novo e, vencida a espera, ele toca e imprime. Comparado com a hora do SERVIDOR.
    if (
      ['confirmed', 'preparing', 'delivering'].includes(order.status)
      && !printedOrderIdsRef.current.has(order.id)
      && isOrderPrintHeld(order, serverNowEstimateRef.current())
    ) return;

    // ALERTA: som + notificação uma vez por pedido, no primeiro avistamento
    // (inclusive em 'ai_attention', para o balcão saber que chegou pedido a aprovar).
    const firstSighting = !seenOrderIdsRef.current.has(order.id);
    if (firstSighting) {
      seenOrderIdsRef.current.add(order.id);
      if (settingsRef.current.soundEnabled) {
        playNotificationSound();
      }
      if (window.Notification && Notification.permission === 'granted') {
        new Notification('Novo Pedido!', {
          body: `Cliente: ${order.customer_name} - R$ ${Number(order.total).toFixed(2)}`,
          icon: '/icon.png',
        });
      }
    }

    // IMPRESSÃO: exatamente 1x, e só a partir de CONFIRMADO. Antes disso não
    // imprime nada (pedido ainda não aprovado). Se a janela 'confirmed' for
    // perdida (realtime cai + pulo de poll) e o pedido só for avistado já em
    // 'preparing'/'delivering', a comanda ainda sai (1x) — melhor tarde que nunca.
    //
    // O pedido só entra em `printedOrderIdsRef` DEPOIS que o spooler aceita a comanda.
    // Marcar antes (como era) transformava qualquer falha — impressora sem papel,
    // desligada, nenhuma selecionada — em comanda PERDIDA: o pedido ficava marcado como
    // impresso, o polling nunca tentava de novo, e o único aviso era um texto numa
    // janela que vive escondida na bandeja. Falhando, o pedido volta à fila e a próxima
    // passada do polling (10s) tenta outra vez.
    //
    // QUEM DECIDE É A FILA, não a linha de base: o pedido que ficou sem comanda numa queda
    // de energia continua pendente depois do desligamento, porque a lista de impressos é
    // gravada em disco. `too_old` é o único caso em que a comanda pendente não sai — e
    // mesmo esse avisa em vez de calar.
    const verdict = classifyReceiptPrint(order, {
      printedLocally: printedOrderIdsRef.current.has(order.id),
      queueSince: receiptQueueRef.current.since,
      now: Date.now(),
      serverNow: serverNowEstimateRef.current(),
    });

    // IMPRESSÃO DESLIGADA PELO PAINEL: a comanda desta loja sai por OUTRO sistema (PDV,
    // Cardápio Web), e imprimir aqui também mandaria o mesmo pedido duas vezes à cozinha.
    // O pedido é dado como RESOLVIDO neste computador (só no disco daqui — o servidor não é
    // carimbado, porque esta máquina não imprimiu nada): sem isso, religar a chave cuspiria
    // de uma vez as comandas de horas de pedidos que o outro sistema já imprimiu, e o aviso de
    // "comanda antiga não impressa" dispararia para cada um deles.
    const panelPrintingOff = !panelAutoPrintRef.current;
    if (panelPrintingOff && verdict === 'print') {
      resolveReceiptWithoutPrinting(receiptQueueRef.current.storeId, order.id, printedOrderIdsRef.current);
    }
    // PEDIDO DO SALÃO "SÓ NA TELA DA COZINHA": a loja escolheu não imprimir o pedido da mesa
    // (ele aparece na tela da cozinha). Resolvido aqui sem papel e sem carimbar o servidor; a
    // reimpressão pedida pelo painel continua saindo (ela não passa por este veredito).
    if (verdict === 'screen_only') {
      resolveReceiptWithoutPrinting(receiptQueueRef.current.storeId, order.id, printedOrderIdsRef.current);
    }
    if (!panelPrintingOff && verdict === 'too_old') notifyStaleReceipt(order);

    // SEM OS ITENS, NADA DE PAPEL (`orderItemsLoaded`): a cópia sem itens vem do realtime quando
    // a busca dos itens falhou. O pedido não é marcado; o polling imprime a comanda inteira.
    const canPrint = verdict === 'print'
      && !panelPrintingOff
      && settingsRef.current.autoPrint
      && !printingOrderIdsRef.current.has(order.id)
      && orderItemsLoaded(order);

    if (firstSighting) {
      setLastOrderInfo({ number: orderDisplayNumber(order), at: Date.now(), printed: false });
    }

    if (canPrint) {
      printingOrderIdsRef.current.add(order.id);
      void printOrderRef.current(order)
        .then((ok) => {
          if (!ok) return;
          printedOrderIdsRef.current.add(order.id);
          // Em DISCO, e não só em memória: é o que faz a queda de energia deixar de
          // reimprimir o que já saiu — e o que impede a fila de virar duplicata.
          const { storeId } = receiptQueueRef.current;
          if (storeId) {
            const printed = loadPrintedOrders(storeId);
            printed.set(order.id, Date.now());
            savePrintedOrders(storeId, printed);
          }
          // Avisa o servidor que a comanda saiu (best-effort — ver markReceiptPrinted).
          void markReceiptPrintedRef.current(order.id);
          setLastOrderInfo({ number: orderDisplayNumber(order), at: Date.now(), printed: true });
        })
        .finally(() => {
          printingOrderIdsRef.current.delete(order.id);
        });
    }
  }, []);

  // PILAR CONFIÁVEL de recebimento de pedidos. Busca os pedidos no backend (REST,
  // autenticado por Bearer) — que funciona mesmo quando o realtime do Supabase
  // falha/derruba eventos — e:
  //  - detecta QUALQUER pedido novo (independente de como entrou e mesmo que já
  //    tenha virado 'confirmed' pela Saipos em segundos) para imprimir + tocar som;
  //  - mantém as listas (usadas pela UI de pedidos, hoje oculta) sincronizadas.
  // Na 1ª execução após o login estabelece a linha de base (não alerta o que já
  // existia), para não reimprimir pedidos antigos ao abrir o app.
  const syncFromServer = useCallback(async (storeId: string) => {
    // Uma busca por vez: a anterior presa (esperando o token) não deixa outra começar; o
    // próximo tique de 10 s pega o que esta pulou.
    if (!ordersPollGateRef.current.tryEnter()) return;
    try {
      // Pelo cliente NATIVO (httpJson), nunca pelo fetch do webview: este polling é o
      // PILAR de recebimento de pedidos e o fetch do webview NÃO chega até aqui. A
      // requisição sai de tauri://localhost com header Authorization, o que obriga o
      // navegador a um preflight OPTIONS — e o preflight não carrega o Bearer, então o
      // middleware do site o responde com 307 para /login, sem cabeçalho CORS nenhum.
      // O navegador então bloqueia a chamada real, o catch abaixo só escreve no console
      // e o app fica dependendo SÓ do realtime. Foi exatamente assim que o pedido da
      // Daliane (Leley Tanabi, 30/08/2026 19:46) se perdeu: o realtime do Supabase
      // reiniciou entre 19:44 e 19:47, ninguém entregou o INSERT nem o UPDATE do
      // pagamento, e a comanda nunca saiu. O heartbeat já tinha sido migrado para o
      // caminho nativo pelo MESMO motivo; este ficou para trás.
      //
      // Em regime normal pede SÓ o que mudou desde a última resposta (`updatedSince`); a
      // lista inteira volta no arranque, a cada ORDERS_FULL_RESYNC_MS e quando o delta não
      // for confiável. Servidor antigo ignora o parâmetro e devolve a lista inteira — que
      // `applyOrdersPoll` trata como tal.
      const now = Date.now();
      if (ordersSyncRef.current.storeId !== storeId) {
        activeOrdersRef.current = new Map();
        ordersSyncRef.current = { storeId, cursor: null, lastFullAt: 0 };
      }
      // DIRETO NO BANCO PRIMEIRO (`direct-db.ts`): a função devolve o MESMO contrato do
      // GET /api/orders, então `applyOrdersPoll` não muda. Só quando ela não serve (função ainda
      // não publicada, erro, prazo) a busca vai pelo site, como sempre foi: a garantia da comanda
      // não pode depender de a internet da loja alcançar o site (a Hostinger barra IP).
      const sinceQuery = ordersSyncQuery(ordersSyncRef.current, now);
      const directReply = await callDirectRpc(DIRECT_ORDERS_POLL_RPC, () => supabase.rpc('desktop_orders_poll', {
        p_store_id: storeId,
        p_updated_since: sinceQuery ? ordersSyncRef.current.cursor : null,
      }));
      if (directReply.authError) void reloginRef.current();
      let data: OrdersPollResponse | null = readDirectOrdersReply<Order>(directReply.data);
      if (!data) {
        const res = await httpJson<OrdersPollResponse>(`${apiUrl}/api/orders?storeId=${storeId}${sinceQuery}`, {
          headers: await getAuthHeaders(),
        });
        // 401 = sessão expirada. Sem o relogin o polling ficaria mudo até alguém abrir o
        // app e digitar a senha — e é ele que garante a comanda quando o realtime falha.
        if (res.status === 401) {
          void reloginRef.current();
          return;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        data = res.data;
      }
      if (!data?.orders) return;
      // Resposta que chegou depois de a loja mudar (logout, troca de conta) não é desta.
      if (ordersSyncRef.current.storeId !== storeId) return;
      const applied = applyOrdersPoll(activeOrdersRef.current, ordersSyncRef.current, data, now);
      activeOrdersRef.current = applied.active;
      ordersSyncRef.current = applied.state;
      // Mais recente primeiro, a mesma ordem da lista que a API devolvia inteira.
      const all = [...applied.active.values()].sort(
        (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime(),
      );
      const queue = all.filter(o => o.status === 'ai_attention');
      const inProgress = all.filter(o => ['confirmed', 'preparing', 'delivering'].includes(o.status));
      const active = [...queue, ...inProgress];

      if (!baselineDoneRef.current) {
        // LINHA DE BASE: vale só para o ALERTA (som + notificação). Abrir o app não pode
        // tocar o alarme por cada pedido que já estava em aberto. Pedido PIX online ainda
        // aguardando pagamento fica de fora, para alertar normalmente quando o PIX cair.
        //
        // ELA NÃO DECIDE MAIS IMPRESSÃO — era exatamente isso que engolia a comanda depois
        // de uma queda de energia: ela afirmava "já imprimiu" sobre pedidos que nunca viu
        // imprimir. Quem responde por papel agora é a fila gravada em disco, e por isso os
        // pedidos são processados logo abaixo, na mesma passada: o que ficou pendente sai.
        active.forEach(o => {
          if (isAwaitingOnlinePixPayment(o)) return;
          seenOrderIdsRef.current.add(o.id);
        });
        baselineDoneRef.current = true;
      }

      // Reprocessa todos os ativos na ordem de chegada; o dedup interno (alerta e
      // impressão separados) garante que cada ação ocorra 1x. Sem pré-filtro por "visto":
      // um pedido que já alertou em 'ai_attention' precisa ser reavaliado para imprimir
      // quando chegar em CONFIRMADO.
      active
        .sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime())
        .forEach(o => processIncomingOrder(o));

      // Conteúdo igual mantém a lista antiga: sem isto a tela inteira era redesenhada a cada
      // 10s, o dia todo, mesmo escondida na bandeja (ver `sameJson`).
      setNewOrders(prev => (sameJson(prev, queue) ? prev : queue));
      setInProgressOrders(prev => (sameJson(prev, inProgress) ? prev : inProgress));
    } catch (err) {
      console.error('Erro ao sincronizar pedidos:', err);
    } finally {
      ordersPollGateRef.current.leave();
    }
  }, [processIncomingOrder]);

  // PILAR CONFIÁVEL de recebimento: sincroniza com o backend no arranque e a
  // cada 10s, SEMPRE (independente do realtime). Garante que TODO pedido novo —
  // não importa como entrou — apareça, imprima e toque o som em no máximo ~10s,
  // mesmo quando o realtime do Supabase falha (visto nos logs: replicação/CDC
  // derrubando eventos). O app vive na bandeja, então o intervalo segue ativo
  // com a janela escondida.
  useEffect(() => {
    if (!isAuthenticated || !store) return;
    // Nova sessão/loja: zera a linha de base (não a reaproveita entre lojas).
    seenOrderIdsRef.current = new Set();
    // A lista de impressos vem do DISCO, não vazia: é ela que sobrevive a uma queda de
    // energia e faz o app saber, ao voltar, quais comandas ainda faltam sair — e quais já
    // saíram, para não repetir.
    printedOrderIdsRef.current = new Set(loadPrintedOrders(store.id).keys());
    receiptQueueRef.current = { storeId: store.id, since: resolveReceiptQueueSince(store.id) };
    // ANTES da primeira busca de pedidos: é o que impede o app de imprimir os pendentes ao
    // abrir, numa loja que desligou a impressão pelo painel (o heartbeat ainda não respondeu).
    const panelAutoPrintSaved = loadPanelAutoPrint(store.id);
    panelAutoPrintRef.current = panelAutoPrintSaved;
    setPanelAutoPrint(panelAutoPrintSaved);
    // IMPRESSORAS POR SETOR desta loja, também ANTES da primeira busca (ver loadPanelStations).
    // O ref é escrito na hora: o efeito que o atualiza só roda depois do render, e o primeiro
    // pedido da fila já teria saído sem as vias dos setores.
    const stationsSaved = loadPanelStations(store.id);
    if (!sameJson(printConfigRef.current.stations, stationsSaved)) {
      printConfigRef.current = { ...printConfigRef.current, stations: stationsSaved };
      setPrintConfig((prev) => ({ ...prev, stations: stationsSaved }));
    }
    // QR DO ENTREGADOR desta loja, também ANTES da primeira busca (ver loadPanelDeliveryQr).
    const deliveryQrSaved = loadPanelDeliveryQr(store.id);
    if (printConfigRef.current.deliveryQr !== deliveryQrSaved) {
      printConfigRef.current = { ...printConfigRef.current, deliveryQr: deliveryQrSaved };
      setPrintConfig((prev) => ({ ...prev, deliveryQr: deliveryQrSaved }));
    }
    // IMPRESSORA SIMPLES desta loja, também ANTES da primeira busca (ver loadPanelSimplePrinter).
    const simplePrinterSaved = loadPanelSimplePrinter(store.id);
    if (printConfigRef.current.simplePrinter !== simplePrinterSaved) {
      printConfigRef.current = { ...printConfigRef.current, simplePrinter: simplePrinterSaved };
      setPrintConfig((prev) => ({ ...prev, simplePrinter: simplePrinterSaved }));
    }
    // O contador de vias só recomeça quando a LOJA muda. Rodar este efeito de novo para a
    // mesma loja (sessão renovada, relogin) não pode esquecer que a 1ª via já saiu: a
    // retentativa da 2ª mandaria a comanda inteira de novo para a cozinha.
    if (printedViasStoreIdRef.current !== store.id) {
      printedViasRef.current = new Map();
      stationPrintStateRef.current = newStationPrintState();
      printedViasStoreIdRef.current = store.id;
    }
    baselineDoneRef.current = false;
    // A memória do polling é por loja: a primeira volta pede a lista inteira.
    activeOrdersRef.current = new Map();
    ordersSyncRef.current = { storeId: store.id, cursor: null, lastFullAt: 0 };
    lastOrdersPollAtRef.current = Date.now();
    syncFromServer(store.id);
    // Tique de 10 s, mas com o realtime de pedidos vivo a busca só sai de 60 em 60 s
    // (`poll-cadence.ts`): é ela que mais chama o site, e a Hostinger barra o IP que exagera.
    const interval = setInterval(() => {
      const now = Date.now();
      if (!shouldPollOrdersNow(now, lastOrdersPollAtRef.current, ordersRealtimeLiveRef.current)) return;
      lastOrdersPollAtRef.current = now;
      syncFromServer(store.id);
    }, ORDERS_POLL_TICK_MS);
    return () => clearInterval(interval);
  }, [isAuthenticated, store, syncFromServer]);

  // ACELERADOR OPCIONAL: realtime do Supabase para imprimir "na hora" quando ele
  // está saudável. NÃO é a fonte da verdade — o polling acima garante a entrega.
  // O dedup por seenOrderIdsRef evita imprimir/alertar o mesmo pedido duas vezes.
  useEffect(() => {
    if (!isAuthenticated || !store) return;

    let channel: RealtimeChannel;
    // Evita que handlers assíncronos atualizem o estado após o cleanup do efeito.
    let disposed = false;

    const subscribeToOrders = () => {
      channel = supabase
        .channel(`orders:${store.id}`)
        .on(
          'postgres_changes',
          { event: 'INSERT', schema: 'public', table: 'orders', filter: `store_id=eq.${store.id}` },
          async (payload) => {
            const base = payload.new as Order;
            // Dedup rápido: se o polling já processou, nem busca os itens.
            if (seenOrderIdsRef.current.has(base.id)) return;

            // O evento traz só a linha de `orders`; os itens ficam em
            // `order_items`. Buscamos o pedido completo para a comanda sair certa.
            // Se a busca falhar, `newOrder` fica SEM itens e não imprime (`orderItemsLoaded`).
            let newOrder = base;
            try {
              const { data: full, error } = await supabase
                .from('orders')
                .select('*, items:order_items(*)')
                .eq('id', base.id)
                .single();
              if (error) console.warn('Não consegui carregar os itens do novo pedido:', error);
              if (full) newOrder = full as unknown as Order;
            } catch (err) {
              console.error('Erro ao carregar itens do novo pedido:', err);
            }
            if (disposed) return;

            // Toca som + auto-imprime (com dedup). Se o polling correu em paralelo
            // e já marcou como visto, processIncomingOrder ignora.
            processIncomingOrder(newOrder);
            setNewOrders(prev => prev.some(o => o.id === newOrder.id) ? prev : [newOrder, ...prev]);
          }
        )
        .on(
          'postgres_changes',
          { event: 'UPDATE', schema: 'public', table: 'orders', filter: `store_id=eq.${store.id}` },
          (payload) => {
            const updatedOrder = payload.new as Order;
            const wasInQueue = newOrdersRef.current.find(o => o.id === updatedOrder.id);
            const wasInProgress = inProgressOrdersRef.current.some(o => o.id === updatedOrder.id);

            // Mantém as listas (usadas pela UI de pedidos, hoje oculta) coerentes.
            if (updatedOrder.status !== 'ai_attention') {
              setNewOrders(prev => prev.filter(o => o.id !== updatedOrder.id));
            } else {
              setNewOrders(prev =>
                prev.map(o => o.id === updatedOrder.id
                  ? { ...o, ...updatedOrder, items: updatedOrder.items ?? o.items }
                  : o)
              );
            }

            if (updatedOrder.status === 'completed' || updatedOrder.status === 'cancelled') {
              setInProgressOrders(prev => prev.filter(o => o.id !== updatedOrder.id));
              return;
            }

            setInProgressOrders(prev =>
              prev.map(o => o.id === updatedOrder.id
                ? { ...o, ...updatedOrder, items: updatedOrder.items ?? o.items }
                : o)
            );

            if (['confirmed', 'preparing', 'delivering'].includes(updatedOrder.status) && !wasInProgress) {
              // A cópia da fila só serve se tiver os itens: a do INSERT cuja busca falhou não tem
              // (Bem Caseira, 09/12/2026, pedido #2258 saiu sem itens). Sem eles, busca de novo.
              if (wasInQueue && orderItemsLoaded(wasInQueue)) {
                const merged = { ...wasInQueue, ...updatedOrder, items: updatedOrder.items ?? wasInQueue.items };
                setInProgressOrders(prev => prev.some(o => o.id === merged.id) ? prev : [merged, ...prev]);
                // PIX pago online: a impressão/som foi segurada no INSERT (pedido
                // ainda não pago). Este UPDATE é a liberação para produção — é a
                // hora certa de imprimir + tocar. O dedup por seenOrderIdsRef
                // evita reimprimir pedidos offline que já saíram no INSERT.
                processIncomingOrder(merged);
              } else {
                (async () => {
                  try {
                    const { data: full } = await supabase
                      .from('orders')
                      .select('*, items:order_items(*)')
                      .eq('id', updatedOrder.id)
                      .single();
                    if (disposed || !full) return;
                    const fullOrder = full as unknown as Order;
                    setInProgressOrders(prev => prev.some(o => o.id === fullOrder.id) ? prev : [fullOrder, ...prev]);
                    // Mesmo caso do ramo acima, mas para pedidos que não estavam
                    // na fila local (ex.: app aberto depois do pedido criado).
                    processIncomingOrder(fullOrder);
                  } catch (err) {
                    console.error('Erro ao carregar pedido atualizado:', err);
                  }
                })();
              }
            }
          }
        )
        .subscribe((status) => {
          if (disposed) return;
          // Só com o canal VIVO a busca de segurança espaça para 60 s; qualquer outro status
          // (erro, estouro, fechado) volta para 10 s na hora.
          ordersRealtimeLiveRef.current = isRealtimeLiveStatus(status);
          // Ao (re)conectar, sincroniza para recuperar o que possa ter sido
          // perdido enquanto o realtime esteve fora.
          if (status === 'SUBSCRIBED') {
            syncFromServer(store.id);
          }
        });
    };

    subscribeToOrders();

    return () => {
      disposed = true;
      // Canal desmontado = sem realtime: a busca volta para 10 s até o próximo SUBSCRIBED.
      ordersRealtimeLiveRef.current = false;
      if (channel) {
        supabase.removeChannel(channel);
      }
    };
  }, [isAuthenticated, store, syncFromServer, processIncomingOrder]);

  // ===========================================================================
  // FILA DE IMPRESSÃO DO PAINEL (desktop_print_jobs)
  //
  // O painel monta o documento (hoje, o Fechamento do Dia) e enfileira um job; aqui ele
  // sai em ESC/POS direto no spooler, com corte no fim. É o que evita o caminho antigo, em
  // que o navegador imprimia uma folha A4 e a bobina andava até completar a altura dela.
  //
  // O JOB É GENÉRICO: ele traz o TEXTO já montado, a largura em colunas e o tamanho da
  // fonte. O app não sabe o que é um fechamento — impressão nova pedida pelo painel passa a
  // funcionar sem build novo do desktop, que é atualizado loja a loja.
  //
  // QUEM EVITA IMPRESSÃO EM DOBRO É O CAS EM `status`: reivindicamos com
  // `pending -> printing` e o painel, ao desistir da espera, faz `pending -> cancelled`.
  // Só um dos dois vence, então o realtime que chega atrasado não reimprime o que o
  // navegador já imprimiu.
  // ===========================================================================
  const printJobSeenRef = useRef<Set<string>>(new Set());

  const finishPrintJob = useCallback(async (jobId: string, status: 'printed' | 'failed', error: string | null) => {
    try {
      await supabase
        .from('desktop_print_jobs')
        .update({ status, error, finished_at: new Date().toISOString() })
        .eq('id', jobId);
    } catch (err) {
      // O papel já saiu (ou já falhou): não conseguir gravar o desfecho só faz o painel
      // esperar o prazo dele e imprimir pelo navegador. Nada a desfazer aqui.
      console.warn('Falha ao registrar o desfecho da impressao:', err);
    }
  }, []);

  const runPrintJob = useCallback(async (job: any) => {
    const jobId = String(job?.id || '');
    if (!jobId || printJobSeenRef.current.has(jobId)) return;
    if (job?.status && job.status !== 'pending') return;

    const createdMs = job?.created_at ? new Date(job.created_at).getTime() : NaN;
    if (Number.isFinite(createdMs) && Date.now() - createdMs > PRINT_JOB_MAX_AGE_MS) return;

    // Reivindicação atômica. Lista vazia = o painel cancelou ou outro dispositivo pegou.
    let claimed: any = null;
    try {
      const { data, error } = await supabase
        .from('desktop_print_jobs')
        .update({ status: 'printing', claimed_at: new Date().toISOString(), device_id: getDeviceId() })
        .eq('id', jobId)
        .eq('status', 'pending')
        .select('id, content, paper_width, font_size_pt, order_id, kind');
      if (error) throw error;
      claimed = Array.isArray(data) ? data[0] : data;
    } catch (err) {
      console.warn('Falha ao reivindicar a impressao:', err);
      return;
    }
    if (!claimed) return;
    printJobSeenRef.current.add(jobId);

    const printerName = settingsRef.current.selectedPrinter;
    if (!printerName) {
      setPrintError('Nenhuma impressora configurada — abra Configurações');
      await finishPrintJob(jobId, 'failed', 'Nenhuma impressora configurada');
      return;
    }

    // TESTE DO QR DO ENTREGADOR, pedido pelo painel ANTES de a chave estar ligada ("em
    // teste"): a comanda de teste de sempre, pelo MESMO printOrder, com o QR. O app antigo não
    // lê `kind` e imprime o texto do job (sem QR) — e o lojista responde "não saiu o QR".
    if (claimed.kind === DELIVERY_QR_TEST_JOB_KIND && deliveryQrTestPrintRef.current) {
      let teste: { ok: boolean; message: string } | null = null;
      try {
        teste = await deliveryQrTestPrintRef.current(printerName, { deliveryQr: true });
      } catch (err) {
        console.warn('Falha no teste do QR do entregador:', err);
      }
      if (teste?.ok) {
        setPrintError(null);
        await finishPrintJob(jobId, 'printed', null);
      } else {
        await finishPrintJob(jobId, 'failed', (teste?.message || `Falha ao imprimir na impressora "${printerName}"`).slice(0, 300));
      }
      return;
    }

    // REIMPRESSÃO DE COMANDA: monta pelo MESMO caminho da impressão automática.
    //
    // O job traz o TEXTO pronto, montado pelo site — e é justamente aí que a reimpressão
    // saía diferente da comanda que a cozinha conhece: são dois montadores do mesmo
    // documento, e o do app instalado quase sempre está numa versão anterior à do site (o
    // instalador chega por auto-update, loja a loja). Some-se o modo GRÁFICO, que a comanda
    // automática usa e o texto puro do job não.
    //
    // Com o pedido em mãos, `printOrder` é literalmente o mesmo código dos dois lados: a
    // paridade passa a ser por construção, não por dois trechos que alguém precisa lembrar
    // de manter iguais. Falhando a busca do pedido, cai no texto do job — perder o layout é
    // degradação, não imprimir é o problema que o botão existe para resolver.
    const reprintOrderId = String(claimed.order_id || '');
    if (reprintReceiptRef.current && reprintOrderId) {
      // O `try` do texto começa só mais abaixo, então uma REJEIÇÃO aqui escaparia de
      // `runPrintJob` inteiro: o job ficaria preso em `printing` para sempre (o id já está
      // em `printJobSeenRef`, então nem a varredura o retenta) e — pior — o painel leria
      // isso como SUCESSO: aos 25s ele tenta cancelar, perde o CAS porque o status não é
      // mais `pending`, e devolve `printed`. O lojista veria "enviado para a impressora"
      // sem papel nenhum. Tratar como `null` faz cair no texto do job, que é o pior caso
      // aceitável: papel divergente, mas papel.
      let done: boolean | null = null;
      try {
        done = await reprintReceiptRef.current(reprintOrderId);
      } catch (err) {
        console.warn('Falha ao reimprimir pelo pedido; caindo para o texto do job:', err);
        done = null;
      }
      if (done) {
        setPrintError(null);
        await finishPrintJob(jobId, 'printed', null);
        return;
      }
      // `null` (pedido não encontrado/ilegível) segue para o texto abaixo; `false` é falha
      // da impressora, e nesse caso repetir pelo outro caminho só gastaria papel.
      if (done === false) {
        await finishPrintJob(jobId, 'failed', `Falha ao imprimir na impressora "${printerName}"`);
        return;
      }
    }

    try {
      // Sem avanço extra de linhas: o build_escpos do Rust já avança o papel e corta. O
      // pedido de origem foi justamente sobra de papel em branco.
      // IMPRESSORA SIMPLES (`printerIsSimple`): o texto do job já vem montado pelo painel (sem
      // refazer a largura), mas sai sem nenhum comando ESC/GS.
      const plain = await printerIsSimple(printerName, printConfigRef.current.simplePrinter);
      await invoke('print_receipt', {
        printerName,
        content: String(claimed.content || ''),
        width: Number(claimed.paper_width) || 48,
        fontSize: Number(claimed.font_size_pt) || FONT_SIZE_PT.normal,
        ...(plain ? { plainText: true } : {}),
      });
      setPrintError(null);
      await finishPrintJob(jobId, 'printed', null);
    } catch (err: any) {
      setPrintError(`Falha ao imprimir na impressora "${printerName}" — verifique a impressora`);
      await finishPrintJob(jobId, 'failed', String(err?.message || err).slice(0, 300));
    }
  }, [finishPrintJob]);

  useEffect(() => {
    if (!isAuthenticated || !store) return;
    let disposed = false;

    // Varredura: pega o que o realtime não entregou (ele cai com frequência neste app —
    // é o mesmo motivo do polling de pedidos). Só o que ainda está pendente e recente.
    const sweep = async () => {
      if (disposed) return;
      // Trava contra rajada (ver `PRINT_JOB_SWEEP_MIN_GAP_MS`); o realtime continua entregando.
      const agora = Date.now();
      if (agora - lastPrintSweepAtRef.current < PRINT_JOB_SWEEP_MIN_GAP_MS) return;
      // Uma varredura por vez: a anterior presa (esperando o token) não deixa outra começar.
      if (!printSweepGateRef.current.tryEnter()) return;
      lastPrintSweepAtRef.current = agora;
      try {
        const since = new Date(Date.now() - PRINT_JOB_MAX_AGE_MS).toISOString();
        const { data, error } = await supabase
          .from('desktop_print_jobs')
          .select('id, status, created_at')
          .eq('store_id', store.id)
          .eq('status', 'pending')
          .gte('created_at', since)
          .order('created_at', { ascending: true })
          .limit(5)
          .abortSignal(AbortSignal.timeout(PRINT_JOB_SWEEP_DEADLINE_MS));
        if (error || !Array.isArray(data)) return;
        for (const job of data) {
          if (disposed) return;
          await runPrintJob(job);
        }
      } catch (err) {
        console.warn('Falha ao varrer a fila de impressao:', err);
      } finally {
        printSweepGateRef.current.leave();
      }
    };

    const channel = supabase
      .channel(`print_jobs:${store.id}`)
      .on(
        'postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'desktop_print_jobs', filter: `store_id=eq.${store.id}` },
        (payload) => { if (!disposed) void runPrintJob(payload.new); },
      )
      .subscribe((status) => {
        if (status === 'SUBSCRIBED' && !disposed) void sweep();
      });

    const timer = setInterval(() => { void sweep(); }, PRINT_JOB_SWEEP_MS);

    return () => {
      disposed = true;
      clearInterval(timer);
      supabase.removeChannel(channel);
    };
  }, [isAuthenticated, store, runPrintJob]);

  // ===========================================================================
  // CUPOM FISCAL (fiscal_print_jobs) — DANFE NFC-e, plano PDV enxuto 5.8
  //
  // Fila PRÓPRIA, separada da comanda e da fila do painel: o app antigo nem a conhece (nunca
  // imprime cupom sem QR), e esta versão a lê por POLLING — a tabela fica fora do realtime.
  // Mesmo cliente e mesma sessão (o dono) da `desktop_print_jobs`; o banco dá ao dono só SELECT e
  // UPDATE das colunas de estado (sem INSERT/DELETE: o job é do servidor).
  //
  // A MÁQUINA DE ESTADOS é `runFiscalQueueRound` (pura, em `fiscal-print.ts`, testada no
  // monorepo com portas falsas). Aqui só se ligam as PORTAS ao Supabase e ao Rust, e o laço:
  //  - a fila só é LIDA com a nota ligada NA LOJA (`fiscalPrintEnabled`, heartbeat) e o cupom
  //    ligado NESTE PC; loja sem nota não ganha consulta nenhuma;
  //  - o laço roda mesmo assim para regravar desfechos pendentes guardados em DISCO (papel que
  //    saiu e o banco não soube), inclusive com a opção do PC desligada;
  //  - idade do job pela hora do SERVIDOR (âncora de `checkClock` + `performance.now()`).
  //
  // Nada aqui toca a comanda (`printOrder`, os renderizadores, a fila do painel).
  // ===========================================================================
  const fiscalJobSeenRef = useRef<Set<string>>(new Set());
  const fiscalRoundGateRef = useRef(createFiscalRoundGate());
  // Bloqueios que dá para saber sem job: o PC ainda não escolheu, ou escolheu e não tem impressora.
  const fiscalPrintChoiceMissing = settings.fiscalPrintHere === undefined;
  const fiscalPrinterMissing = settings.fiscalPrintHere === true && !settings.selectedPrinter;
  // IMPRESSORAS POR SETOR sem escolha NESTE computador: o painel cadastrou, mas aqui ninguém
  // disse qual impressora é (nem "não imprimir neste computador"). A via não sai — os itens
  // continuam na comanda do caixa — e o aviso fica fixo até alguém escolher.
  const stationsWithoutChoice = printConfig.stations.filter(
    (station) => stationPrinterChoice(settings.stationPrinters, station.id).state === 'unset',
  );

  useEffect(() => {
    // Fora do app (Vite aberto no navegador) não há raster nem spooler.
    if (!isTauri || !isAuthenticated || !store) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let failures = 0;
    const storeId = store.id;
    const deviceId = getDeviceId();

    // 401 = sessão vencida (o relogin resolve); qualquer outro erro = tenta na próxima volta.
    const result = <T,>(value: T, error: unknown, status: number): FiscalPortResult<T> =>
      status === 401 ? { ok: false, unauthorized: true } : error ? { ok: false } : { ok: true, value };

    const ports: FiscalQueuePorts = {
      list: async (sinceIso) => {
        try {
          const { data, error, status } = await supabase
            .from('fiscal_print_jobs')
            .select('id, status, created_at, content')
            .eq('store_id', storeId)
            .eq('status', 'pending')
            .gte('created_at', sinceIso)
            .order('created_at', { ascending: true })
            .limit(FISCAL_PRINT_POLL_LIMIT);
          return result(Array.isArray(data) ? data : [], error, status);
        } catch {
          return { ok: false };
        }
      },
      claim: async (jobId, claimedAt) => {
        try {
          const { data, error, status } = await supabase
            .from('fiscal_print_jobs')
            .update({ status: 'printing', claimed_at: claimedAt, device_id: deviceId })
            .eq('id', jobId)
            .eq('status', 'pending')
            .select('id');
          return result(Array.isArray(data) ? data.length > 0 : Boolean(data), error, status);
        } catch {
          return { ok: false };
        }
      },
      readOwn: async (jobId) => {
        try {
          const { data, error, status } = await supabase
            .from('fiscal_print_jobs')
            .select('status')
            .eq('id', jobId)
            .eq('device_id', deviceId)
            .maybeSingle();
          return result(typeof data?.status === 'string' ? data.status : null, error, status);
        } catch {
          return { ok: false };
        }
      },
      expire: async (jobId, finishedAt) => {
        try {
          const { error, status } = await supabase
            .from('fiscal_print_jobs')
            .update({ status: 'failed', error: FISCAL_PRINT_EXPIRED_ERROR, device_id: deviceId, finished_at: finishedAt })
            .eq('id', jobId)
            .eq('status', 'pending');
          return result(undefined, error, status);
        } catch {
          return { ok: false };
        }
      },
      finish: async ({ jobId, status: outcome, error: reason, finishedAt }) => {
        try {
          const { error, status } = await supabase
            .from('fiscal_print_jobs')
            .update({ status: outcome, error: reason, finished_at: finishedAt })
            .eq('id', jobId)
            .eq('status', 'printing')
            .eq('device_id', deviceId);
          return result(undefined, error, status);
        } catch {
          return { ok: false };
        }
      },
      printVia: async (printerName, layout, width) => {
        await invoke('print_fiscal_receipt', { printerName, layout, width });
      },
    };

    const round = async () => {
      if (disposed) return;
      // UMA volta por vez, mesmo com o efeito reiniciado (troca de loja) e a volta anterior
      // ainda imprimindo: duas voltas juntas poderiam disputar o mesmo job e o mesmo disco.
      const gate = fiscalRoundGateRef.current;
      if (!gate.tryEnter()) {
        timer = setTimeout(() => { void round(); }, 1_000);
        return;
      }
      let ok = false;
      let nextDelay: number | null = null;
      try {
        const polling = fiscalPrintEnabledRef.current && settingsRef.current.fiscalPrintHere === true;
        const outcomes = loadFiscalOutcomes(storeId);
        // Nada a ler nem a regravar: nenhuma consulta (é o estado de toda loja sem nota).
        if (!polling && outcomes.length === 0) {
          nextDelay = FISCAL_PRINT_POLL_MS;
          return;
        }
        const done = await runFiscalQueueRound(
          {
            serverNow: () => fiscalServerNowMs(fiscalClockRef.current, performance.now()),
            polling,
            pc: {
              printerName: settingsRef.current.selectedPrinter,
              paperWidth: printConfigRef.current.paperWidth,
              fiscalPrintHere: settingsRef.current.fiscalPrintHere,
            },
            outcomes,
            seen: fiscalJobSeenRef.current,
            persist: (pending) => saveFiscalOutcomes(storeId, pending),
          },
          ports,
        );
        if (done.unauthorized) void reloginRef.current();
        if (done.needsClock) void checkClock();
        for (const job of done.jobs) {
          // Bloqueio que o lojista precisa resolver vira UM aviso fixo (sem notificação a cada
          // volta); o primeiro cupom impresso o apaga.
          if (job.kind === 'skipped' && (job.block === 'no_printer' || job.block === 'paper')) {
            setFiscalNotice(FISCAL_BLOCK_NOTICES[job.block]);
          }
          if (job.kind === 'done' && job.outcome.status === 'printed' && !job.outcome.error) setFiscalNotice(null);
          // Sem `setPrintError(null)` no sucesso: o cupom não pode apagar o aviso de uma COMANDA.
          if (job.kind === 'done' && (job.outcome.status === 'failed' || job.outcome.error === FISCAL_PRINT_VIA2_FAILED)) {
            setPrintError(`O cupom fiscal não saiu inteiro na impressora "${settingsRef.current.selectedPrinter}" — verifique a impressora`);
          }
        }
        ok = done.ok;
      } catch (err) {
        console.warn('Falha na fila do cupom fiscal:', err);
      } finally {
        gate.leave();
        failures = nextDelay !== null || ok ? 0 : failures + 1;
        if (!disposed) timer = setTimeout(() => { void round(); }, nextDelay ?? fiscalPrintPollDelayMs(failures));
      }
    };
    void round();

    return () => {
      disposed = true;
      if (timer) clearTimeout(timer);
    };
  }, [isAuthenticated, store, checkClock]);

  // Request notification permission
  useEffect(() => {
    if (window.Notification && Notification.permission === 'default') {
      Notification.requestPermission();
    }
  }, []);

  // Print order
  //
  // Devolve `true` só quando a comanda foi ACEITA pelo spooler. Quem chama usa isso para
  // decidir se marca o pedido como impresso — falso significa "tente de novo", e é o que
  // impede uma falha momentânea de virar comanda perdida.
  /**
   * Imprime a comanda de um pedido.
   *
   * `silent` (comanda de TESTE): quem chamou mostra o resultado por conta própria, então o
   * banner global e a notificação do sistema ficam de fora. Não é enfeite — são dois motivos:
   * o pedido de teste tem id FIXO, e `notifyPrintFailure` deduplica por id num Set de módulo,
   * de modo que a primeira falha do teste emudeceria todas as seguintes (justamente as que o
   * lojista faz DEPOIS de mexer na impressora); e um teste bem-sucedido apagaria o aviso de
   * uma comanda REAL que não saiu, escondendo do balcão o pedido que ficou sem papel.
   */
  const printOrder = async (
    order: Order,
    options?: { copies?: number; silent?: boolean; printerName?: string; deliveryQr?: boolean },
  ): Promise<boolean> => {
    // Sem impressora configurada não há para onde imprimir: o app vive na
    // bandeja, então o diálogo do window.open(...).print() nunca seria visto.
    // Mostra um aviso e deixa o pedido disponível para reimpressão manual.
    // `printerName` explícito é a impressora que quem chamou ACABOU de escolher: o teste sai
    // do seletor de Configurações, e `settingsRef` só é atualizado no render seguinte ao
    // `setSettings` — sem isso o teste imprimiria na impressora ANTERIOR e o lojista
    // concluiria que a nova não funciona. Sem ele vale a configurada, o caminho de sempre.
    const printerName = options?.printerName || settingsRef.current.selectedPrinter;
    const silencioso = options?.silent === true;
    const avisaFalha = (banner: string, motivo: string) => {
      if (silencioso) return;
      setPrintError(banner);
      notifyPrintFailure(order, motivo);
    };
    if (!printerName) {
      avisaFalha('Nenhuma impressora configurada — abra Configurações', 'Nenhuma impressora configurada');
      return false;
    }
    // REIMPRESSÃO SAI SEMPRE EM UMA VIA (decisão de produto): quem aperta o botão quer uma
    // folha na mão, e o pedido já saiu no número de vias configurado quando chegou.
    const reimpressao = options?.copies !== undefined;
    const totalVias = reimpressao ? Math.max(1, options!.copies!) : normalizePrintCopies(printConfigRef.current.copies);
    // De onde continuar: a via que falhou na tentativa anterior, nunca a comanda inteira.
    const jaSairam = reimpressao ? 0 : (printedViasRef.current.get(order.id) || 0);
    // IMPRESSORAS POR SETOR: a comanda do CAIXA deste pedido já saiu inteira numa volta
    // anterior e o que falta é a via de algum setor. Vai direto a elas — repetir o caminho
    // abaixo mandaria a comanda do caixa de novo. Só entra aqui o pedido que ficou pendente
    // por causa de um setor; loja sem impressoras cadastradas nunca tem esta marca.
    if (!reimpressao && stationPrintStateRef.current.cashierDone.has(order.id)) {
      return printStationTickets(order, printerName);
    }
    if (jaSairam >= totalVias) return true;

    try {
      // Generate plain text receipt for thermal printer (respeita a config do lojista)
      // `deliveryQr: true` = o TESTE do QR pedido pelo painel ANTES de a chave estar ligada
      // ("em teste"): só esta impressão sai com o QR; a configuração da loja não muda.
      const baseCfg = options?.deliveryQr === true ? { ...printConfigRef.current, deliveryQr: true } : printConfigRef.current;
      // IMPRESSORA SIMPLES (opção da loja, `./printer-driver.ts`): texto puro — sem gráfico
      // (mesmo com `fontStyle: 'graphic'`), sem QR (o número sai como sem QR) e com 46 colunas
      // no 80 mm. Desligada = a comanda completa, byte a byte.
      const textOnly = await printerIsSimple(printerName, baseCfg.simplePrinter);
      const cfg: PrintConfig = textOnly ? { ...baseCfg, fontStyle: 'printer', deliveryQr: false } : baseCfg;
      const receiptText = textOnly
        ? encodeReceiptText(layoutToLines(buildReceiptLayout(order, store!, cfg), textOnlyColumns(cfg.paperWidth), true)) + '\n\n\n'
        : encodeReceiptText(buildReceiptDoc(order, store!, cfg)) + '\n\n\n';
      // MODO GRÁFICO: o mesmo documento vai como blocos (JSON) e o Rust o desenha como
      // imagem com a fonte embutida. O texto de sempre viaja junto como fallback — se o
      // spooler recusar o raster, a comanda sai no modo texto em vez de não sair.
      const receiptLayout = cfg.fontStyle === 'graphic'
        ? encodeReceiptLayout(buildReceiptLayout(order, store!, cfg))
        : null;
      // QR DO ENTREGADOR NO MODO TEXTO: a matriz vai ao comando NOVO (texto + QR + UM corte).
      // Sem QR (toda loja sem a chave) a chamada é a de sempre, `print_receipt`, byte a byte.
      const receiptQr = receiptLayout ? null : receiptDeliveryQrModules(order, cfg);
      // ETIQUETA DO PEDIDO no nome do documento da fila do Windows: é por ela que o
      // "Destravar impressora" sabe de qual pedido era a comanda que ficou presa (./printer-reset.ts).
      // O teste (id sentinela) sai sem etiqueta e nunca é reimpresso.
      const docLabel = orderDocLabel(order.id);
      const labelArg = docLabel ? { docLabel } : {};

      // UMA CHAMADA POR VIA: o build_escpos do Rust corta o papel no fim de cada impressão, e
      // o texto repetido numa chamada só sairia como uma tira única para alguém rasgar no meio.
      for (let via = jaSairam + 1; via <= totalVias; via += 1) {
        try {
          // Invoke Rust print command
          if (receiptLayout) {
            await invoke('print_receipt_graphic', {
              printerName,
              layout: receiptLayout,
              fallbackContent: receiptText,
              width: cfg.paperWidth,
              fontSize: FONT_SIZE_PT[cfg.fontSize],
              ...labelArg,
            });
          } else if (receiptQr) {
            await invoke('print_receipt_with_qr', {
              printerName,
              content: receiptText,
              width: cfg.paperWidth,
              fontSize: FONT_SIZE_PT[cfg.fontSize],
              qr: receiptQr,
              ...labelArg,
            });
          } else {
            await invoke('print_receipt', {
              printerName,
              content: receiptText,
              width: cfg.paperWidth,
              fontSize: FONT_SIZE_PT[cfg.fontSize],
              ...(textOnly ? { plainText: true } : {}),
              ...labelArg,
            });
          }
        } catch (err) {
          if (via === 1) throw err;
          // Vias anteriores JÁ SAÍRAM: reimprimir a comanda inteira daria a mesma via duas
          // vezes para a cozinha. Guarda o que já saiu e devolve `false` — o polling volta em
          // 10s e imprime só o que falta, até o pedido ter todas as vias.
          console.error(`Erro ao imprimir a ${via}a via:`, err);
          printedViasRef.current.set(order.id, via - 1);
          avisaFalha(
            `A ${via}ª via do pedido ${orderDisplayNumber(order)} não saiu — verifique a impressora`,
            `A ${via}ª via não saiu na impressora "${printerName}"`,
          );
          return false;
        }
        if (!reimpressao) printedViasRef.current.set(order.id, via);
      }

      // Todas as vias saíram: o contador não serve mais (quem lembra do pedido impresso é o
      // printedOrderIdsRef) e ficaria crescendo sem fim numa loja de movimento.
      //
      // SÓ NO CAMINHO DA COMANDA, nunca no da reimpressão: apagar o contador a partir de uma
      // via de cortesia jogaria fora o "a via 1 já saiu" de uma comanda automática que parou
      // no meio, e a retentativa do polling mandaria a via 1 de novo para a cozinha.
      if (!reimpressao) printedViasRef.current.delete(order.id);
      if (!silencioso) setPrintError(null);
      console.log('Order printed successfully');
      // A COMANDA DO CAIXA SAIU. Para reimpressão/teste (uma folha na mão de quem clicou) e
      // para a loja SEM impressoras por setor — todas as de hoje — acaba aqui, como sempre.
      if (reimpressao || printConfigRef.current.stations.length === 0) return true;
    } catch (err) {
      console.error('Error printing order:', err);
      avisaFalha(
        `Falha ao imprimir na impressora "${printerName}" — verifique a impressora e reimprima`,
        `Impressora "${printerName}" não respondeu`,
      );
      // Fallback to browser printing if it fails.
      //
      // FORA DO TESTE: no teste quem clicou está OLHANDO a tela e recebe a falha escrita ali.
      // Uma janela de impressão do navegador surgindo por cima do modal responderia outra
      // pergunta (a do navegador), e ainda faria o lojista achar que o teste funcionou.
      //
      // NO MÁXIMO UMA VEZ POR PEDIDO E SÓ COM O APP À VISTA (ver `browserFallbackOrderIds`):
      // escondido na bandeja ninguém vê a janela, e a retentativa de 10s abria uma nova a cada
      // volta. A reimpressão pedida por um clique (`copies`) sempre pode abrir: quem clicou
      // está olhando a tela.
      const appVisivel = typeof document === 'undefined' || document.visibilityState === 'visible';
      const podeAbrirJanela = !silencioso
        && appVisivel
        && (reimpressao || !browserFallbackOrderIds.has(order.id));
      if (podeAbrirJanela && !reimpressao) browserFallbackOrderIds.add(order.id);
      // O HTML de fallback sai SEM o QR (é texto); com a chave do QR o número sai grande, como
      // na comanda de papel.
      const receiptHtml = podeAbrirJanela ? generateReceiptHtml(order, store!, printConfigRef.current.bigOrderNumber === true || receiptHasDeliveryQr(order, printConfigRef.current), printConfigRef.current.averageTimes ?? null) : null;
      const printWindow = receiptHtml ? window.open('', '_blank', 'width=400,height=600') : null;
      if (printWindow && receiptHtml) {
        printWindow.document.write(receiptHtml);
        printWindow.document.close();
        printWindow.print();
        setTimeout(() => printWindow.close(), 1000);
      }
      // NÃO é sucesso: com a janela escondida na bandeja o window.print() acima não
      // imprime nada que alguém veja. O pedido volta à fila para o polling retentar.
      return false;
    }

    // IMPRESSORAS POR SETOR, DEPOIS e FORA do `try` da comanda do caixa: uma falha na
    // impressora da pizza não pode cair no plano B do caixa (janela do navegador, aviso de
    // "impressora do caixa não respondeu"). A marca abaixo é o que impede a retentativa de
    // reimprimir a comanda do caixa enquanto a via de um setor ainda não saiu.
    stationPrintStateRef.current.cashierDone.add(order.id);
    return printStationTickets(order, printerName);
  };

  /**
   * Manda um documento (blocos) a UMA impressora, no modo que o lojista configurou — o mesmo
   * par texto/gráfico da comanda do caixa, pelos mesmos comandos do Rust. Rejeita se o
   * spooler recusar.
   */
  const sendLayoutToPrinter = async (printerName: string, blocks: ReceiptBlock[], cfg: PrintConfig) => {
    // IMPRESSORA SIMPLES (opção da loja, `./printer-driver.ts`): texto puro, 46 colunas.
    if (await printerIsSimple(printerName, cfg.simplePrinter)) {
      await invoke('print_receipt', {
        printerName,
        content: encodeReceiptText(layoutToLines(blocks, textOnlyColumns(cfg.paperWidth), true)) + '\n\n\n',
        width: cfg.paperWidth,
        fontSize: FONT_SIZE_PT[cfg.fontSize],
        plainText: true,
      });
      return;
    }
    const content = encodeReceiptText(layoutToLines(blocks, cfg.paperWidth)) + '\n\n\n';
    if (cfg.fontStyle === 'graphic') {
      await invoke('print_receipt_graphic', {
        printerName,
        layout: encodeReceiptLayout(blocks),
        fallbackContent: content,
        width: cfg.paperWidth,
        fontSize: FONT_SIZE_PT[cfg.fontSize],
      });
      return;
    }
    await invoke('print_receipt', {
      printerName,
      content,
      width: cfg.paperWidth,
      fontSize: FONT_SIZE_PT[cfg.fontSize],
    });
  };

  /**
   * AS VIAS DOS SETORES de um pedido cuja comanda do caixa JÁ SAIU (ver ./print-stations.ts).
   *
   * Devolve `true` quando não falta nada — e é `true` de saída para tudo o que não é desta
   * função: loja sem cadastro, computador que não ligou nenhum cadastro a uma impressora,
   * pedido sem item de setor (iFood, Goomer). `false` = falta via; o polling volta em 10s e
   * tenta SÓ o que falta.
   *
   * NUNCA REJEITA: quem chama é o caminho da comanda, e um erro daqui não pode virar "a
   * comanda do caixa falhou".
   *
   * O PLANO B É O CAIXA: impressora do setor falhando há `STATION_FALLBACK_AFTER_MS` → a via
   * sai na impressora do caixa com o aviso no topo. A impressora do setor é SEMPRE tentada
   * primeiro (é assim que o app percebe que ela voltou), e o caixa só entra depois da recusa.
   */
  const printStationTickets = async (order: Order, cashierPrinter: string): Promise<boolean> => {
    const state = stationPrintStateRef.current;
    const finish = () => {
      forgetStationPrints(state, order.id);
      return true;
    };
    try {
      if (!store) return finish();
      const cfg = printConfigRef.current;
      // Só os cadastros que ESTE computador ligou a uma impressora do Windows. "Sem escolha"
      // e "não imprimir aqui" não imprimem via — os itens estão na comanda do caixa.
      const targets: Array<{ station: PrintStation; printerName: string }> = [];
      for (const station of cfg.stations) {
        const choice = stationPrinterChoice(settingsRef.current.stationPrinters, station.id);
        if (choice.state === 'printer') targets.push({ station, printerName: choice.printerName });
      }
      if (targets.length === 0) return finish();

      // OS ITENS DE CADA SETOR. A categoria não vem no item do pedido: é lida do produto,
      // UMA vez por pedido (a retentativa reaproveita). Só para quem tem impressora "só os
      // itens dela" ligada neste computador.
      let groups = state.groups.get(order.id);
      if (!groups && targets.some((t) => !t.station.fullReceipt)) {
        const productIds = stationProductIds(order.items);
        if (productIds.length === 0) {
          groups = [];
        } else {
          try {
            // O produto guarda o NOME da categoria (`products.category`), não o id: as
            // categorias da loja traduzem nome → id (ver categoryIdsByName).
            const [productsRes, categoriesRes] = await Promise.all([
              supabase
                .from('products')
                .select('id, category')
                .in('id', productIds)
                .eq('store_id', store.id),
              supabase.from('categories').select('id, name').eq('store_id', store.id),
            ]);
            if (productsRes.error) throw productsRes.error;
            if (categoriesRes.error) throw categoriesRes.error;
            const idsByName = categoryIdsByName(
              categoriesRes.data as Array<{ id: string; name: string | null }> | null,
              cfg.stations,
            );
            const categoryByProduct = new Map<string, string | null>();
            for (const row of (productsRes.data as Array<{ id: string; category: string | null }> | null) || []) {
              categoryByProduct.set(row.id, productCategoryId(row.category, idsByName));
            }
            groups = splitItemsByStation(order.items, (id) => categoryByProduct.get(id), cfg.stations);
          } catch (err) {
            // LEITURA QUE FALHOU NÃO É "PEDIDO SEM ITEM DE SETOR": tenta de novo nas próximas
            // voltas. Passado o prazo, desiste com AVISO — a comanda completa já está no
            // caixa, e segurar o pedido para sempre só o faria sair repetido ao reabrir o app.
            console.warn('Nao consegui ler as categorias para separar o pedido por setor:', err);
            const since = state.lookupFailingSince.get(order.id) ?? Date.now();
            state.lookupFailingSince.set(order.id, since);
            if (stationPrintTarget(since, Date.now()) === 'station') {
              setPrintError(`Não consegui separar o pedido ${orderDisplayNumber(order)} por setor — tentando de novo`);
              return false;
            }
            setPrintError(`O pedido ${orderDisplayNumber(order)} NÃO saiu separado por setor — use a comanda completa do caixa`);
            notifyPrintFailure(order, 'Não consegui separar o pedido por setor. Use a comanda completa do caixa');
            groups = [];
          }
        }
        state.groups.set(order.id, groups);
      }

      const done = state.done.get(order.id) ?? new Set<string>();
      state.done.set(order.id, done);
      let allOk = true;
      let wentToCashier = false;
      for (const { station, printerName } of targets) {
        if (done.has(station.id)) continue;
        let items: OrderItem[] = [];
        if (!station.fullReceipt) {
          items = groups?.find((group) => group.station.id === station.id)?.items ?? [];
          // Nada deste setor no pedido: não há via a imprimir.
          if (items.length === 0) continue;
        }
        const ticket = (outage: boolean) => (station.fullReceipt
          ? buildFullStationLayout(order, store, cfg, station, outage)
          : buildOrderStationLayout(order, store, station, items, outage));
        try {
          await sendLayoutToPrinter(printerName, ticket(false), cfg);
          done.add(station.id);
          state.printerFailingSince.delete(printerName);
          continue;
        } catch (err) {
          console.error(`Erro ao imprimir a via de ${station.name}:`, err);
        }
        const since = state.printerFailingSince.get(printerName) ?? Date.now();
        state.printerFailingSince.set(printerName, since);
        if (stationPrintTarget(since, Date.now()) === 'station') {
          // Ainda dentro do prazo: pode ser só a troca da bobina. A próxima volta tenta de novo.
          allOk = false;
          setPrintError(`A via de ${station.name} do pedido ${orderDisplayNumber(order)} não saiu na impressora "${printerName}" — se ela não voltar, a via sai na do caixa`);
          notifyPrintFailure(order, `A via de ${station.name} não saiu na impressora "${printerName}"`);
          continue;
        }
        try {
          await sendLayoutToPrinter(cashierPrinter, ticket(true), cfg);
          done.add(station.id);
          wentToCashier = true;
          setPrintError(`A impressora "${printerName}" (${station.name}) não respondeu — a via do pedido ${orderDisplayNumber(order)} saiu na impressora do caixa`);
        } catch (err) {
          console.error(`Erro ao imprimir a via de ${station.name} no caixa:`, err);
          allOk = false;
          setPrintError(`A via de ${station.name} do pedido ${orderDisplayNumber(order)} não saiu nem na impressora do caixa — verifique as impressoras`);
          notifyPrintFailure(order, `A via de ${station.name} não saiu em nenhuma impressora`);
        }
      }
      if (!allOk) return false;
      // O aviso de "saiu no caixa" fica na tela (alguém precisa levar a via e ver a
      // impressora); sem isso, some o aviso de uma via que falhou e agora saiu.
      if (!wentToCashier) setPrintError(null);
      return finish();
    } catch (err) {
      // Qualquer surpresa aqui não pode custar a comanda: a do caixa já saiu.
      console.error('Erro inesperado nas vias dos setores:', err);
      return finish();
    }
  };

  /**
   * Avisa o servidor de que a comanda deste pedido SAIU.
   *
   * BEST-EFFORT DE PROPÓSITO: quando isto roda, o papel já está na mão da cozinha. O
   * carimbo serve ao painel (mostrar quais pedidos ficaram sem comanda) e ao próximo
   * diagnóstico — no incidente do Fogão a Lenha não havia como dizer QUAIS comandas não
   * saíram, porque o banco não guardava nada sobre isso. Falhar aqui (internet caída, que é
   * justamente o cenário da queda de energia) não pode custar nada: a fila que decide a
   * impressão é a lista gravada NESTE computador, não este registro.
   *
   * Pelo cliente NATIVO (httpJson), como o polling e o heartbeat: o fetch do webview morre
   * no preflight CORS e o erro só apareceria no console.
   */
  const markReceiptPrinted = async (orderId: string): Promise<void> => {
    if (!store) return;
    // Direto no banco primeiro (`direct-db.ts`); o site é a reserva. Com o IP da loja barrado na
    // Hostinger, era esta chamada que deixava as comandas como "não impressas" no painel.
    const direct = await callDirectRpc(DIRECT_RECEIPT_PRINTED_RPC, () => supabase.rpc('desktop_mark_receipt_printed', {
      p_store_id: store.id,
      p_order_id: orderId,
      p_device_id: getDeviceId(),
    }));
    if (isReceiptMarkAccepted(direct.data)) return;
    try {
      await httpJson(`${apiUrl}/api/desktop/receipt-printed?storeId=${store.id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(await getAuthHeaders()) },
        body: { order_id: orderId, device_id: getDeviceId() },
      });
    } catch (err) {
      console.warn('Não consegui registrar a comanda impressa no servidor:', err);
    }
  };

  /**
   * Reimprime a comanda de um pedido a pedido do painel.
   *
   * O QUE ELA RESOLVE: a reimpressão saía do montador do SITE e a comanda automática, do
   * montador do APP — dois códigos para o mesmo documento, e o do app quase sempre numa
   * versão anterior (o instalador chega por auto-update, loja a loja). O papel saía
   * diferente do que a cozinha conhece. Aqui é `printOrder`, o mesmo dos dois lados.
   *
   * UMA VIA, SEMPRE (`copies: 1`): quem aperta o botão quer uma folha na mão; a comanda do
   * pedido já saiu no número de vias configurado.
   *
   * ENCERRA A PENDÊNCIA DA FILA quando dá certo, e isso não é detalhe: se a comanda
   * automática tinha falhado (impressora sem papel, energia caindo), o pedido continua na
   * fila e o polling tentaria de novo a cada 10s — a cozinha receberia uma SEGUNDA comanda
   * do mesmo pedido logo depois da que o lojista acabou de reimprimir.
   */
  const reprintReceipt = async (orderId: string): Promise<boolean | null> => {
    if (!store) return null;
    let order: Order | null = null;
    try {
      const { data, error } = await supabase
        .from('orders')
        // Sem o join de produtos: a comanda usa `product_name` do item e nunca `item.product`
        // (é o mesmo select dos outros dois fetches de pedido do app). Um embed a mais é uma
        // chance a mais de o select inteiro falhar — e falhar aqui volta a imprimir o texto
        // do site, que é justamente o papel divergente que esta função existe para evitar.
        .select('*, items:order_items(*)')
        .eq('id', orderId)
        // A loja entra no filtro além da RLS: um id de outra loja não pode virar papel aqui.
        .eq('store_id', store.id)
        .maybeSingle();
      if (error) throw error;
      order = (data as Order) || null;
    } catch (err) {
      console.warn('Nao consegui carregar o pedido para reimprimir:', err);
      return null;
    }
    if (!order) return null;

    /**
     * ESTA REIMPRESSÃO ESTÁ NO LUGAR DA COMANDA QUE FALTOU, ou é uma via de cortesia?
     *
     * A distinção decide TUDO o que vem abaixo, e ignorá-la produz os dois erros opostos:
     *
     * - Tratar tudo como cortesia (1 via, sem encerrar a pendência) faria a comanda
     *   automática sair de novo 10s depois, pelo polling — a cozinha receberia a segunda
     *   via logo após a que o lojista acabou de tirar.
     * - Tratar tudo como substituta (encerrando a pendência) é PIOR: reimprimir um pedido
     *   que ainda aguarda pagamento PIX — coisa que o lojista faz para conferir — marcaria
     *   como impressa uma comanda que ainda nem era devida, e quando o pagamento caísse a
     *   comanda de verdade NUNCA sairia, sem nada acusar (o carimbo do servidor também
     *   apagaria o aviso "Comanda não impressa" do painel).
     *
     * Quem responde é o MESMO veredito da fila que a impressão automática usa, mais a
     * mesma guarda de PIX de `processIncomingOrder`: duas leituras diferentes fariam a
     * marcação e a impressão discordarem.
     */
    // A comanda ESPERANDO (`print_hold_until`) também é pendente: o lojista pediu antes da hora,
    // ela sai com as vias e a automática não repete.
    const pendente = !isAwaitingOnlinePixPayment(order)
      && isReceiptOwed(classifyReceiptPrint(order, {
        printedLocally: printedOrderIdsRef.current.has(order.id),
        queueSince: receiptQueueRef.current.since,
        now: Date.now(),
        serverNow: serverNowEstimateRef.current(),
      }));

    // Uma comanda de cada vez, o MESMO conjunto que a impressão automática usa: sem isso,
    // o clique do lojista e o tick do polling (10s) imprimem o mesmo pedido em paralelo —
    // e é exatamente o que acontece quando a energia volta e ele não vê papel nenhum.
    if (printingOrderIdsRef.current.has(order.id)) return true;
    printingOrderIdsRef.current.add(order.id);
    let ok = false;
    try {
      // SUBSTITUTA sai como a automática sairia: o número de vias que o lojista configurou,
      // continuando de onde uma tentativa anterior parou. CORTESIA sai em UMA via — quem
      // aperta o botão sobre um pedido já impresso quer uma folha na mão.
      ok = pendente
        ? await printOrderRef.current(order)
        : await printOrderRef.current(order, { copies: 1 });
    } finally {
      printingOrderIdsRef.current.delete(order.id);
    }
    if (!ok) return false;
    if (!pendente) return true;

    // A comanda que faltava saiu: o pedido deixa de estar pendente NESTE computador, e o
    // servidor registra que ele tem comanda (é o que apaga o aviso do painel).
    printedOrderIdsRef.current.add(order.id);
    const { storeId } = receiptQueueRef.current;
    if (storeId) {
      const printed = loadPrintedOrders(storeId);
      printed.set(order.id, Date.now());
      savePrintedOrders(storeId, printed);
    }
    void markReceiptPrintedRef.current(order.id);
    return true;
  };

  // Mantém o ref de impressão apontando para o printOrder atual, para o polling
  // (memoizado) imprimir sempre com as configurações/loja mais recentes.
  /**
   * COMANDA DE TESTE — o botão de Configurações.
   *
   * Monta um pedido SIMULADO com os produtos REAIS do cardápio desta loja e o imprime pelo
   * MESMO `printOrder` da comanda automática. Ver `test-order.ts` para o porquê de o teste
   * ser um pedido inteiro em vez de quatro linhas de texto.
   *
   * O CARDÁPIO É LIDO NO CLIQUE, nunca junto do resto: esta consulta não existe no caminho
   * normal do app (que só lê pedidos e a loja), e carregá-la na abertura seria custo
   * recorrente por uma tela que quase ninguém abre.
   *
   * FALHAR AO LER O CARDÁPIO NÃO CANCELA O TESTE: `buildTestOrder` cai num cardápio de
   * reserva. Quem clicou quer saber se a impressora responde — trocar essa resposta por "não
   * consegui ler seu cardápio" seria devolver um problema que não é o dele.
   *
   * Devolve a mensagem a mostrar na tela: `ok` diz o que saiu no papel (é assim que ele sabe
   * o que procurar), o erro diz o que conferir.
   */
  /**
   * DESTRAVAR A IMPRESSORA (botão da tela inicial e do aviso de falha). Limpa a fila do Windows
   * das impressoras DESTE computador (caixa e setores) e manda de novo as comandas do KyberFood
   * que estavam presas nela — a decisão é de `./printer-reset.ts`. A reimpressão é a de sempre
   * (`printOrder` com `copies`): não mexe na lista de impressos nem nas vias de setor.
   * Pedido que nunca chegou a entrar na fila não passa por aqui: a busca abaixo o imprime.
   */
  // `purgeAll` (segunda tentativa, botão "Apagar tudo da fila"): apaga também os documentos de
  // outros programas. Sem ele, esses documentos não são apagados — o Windows os imprime de novo.
  const resetPrinter = async (purgeAll = false): Promise<{ ok: boolean; message: string; canPurgeAll?: boolean }> => {
    const current = settingsRef.current;
    const printers = Array.from(new Set(
      [current.selectedPrinter, ...Object.values(current.stationPrinters || {})]
        .filter((name): name is string => typeof name === 'string' && name.trim() !== ''),
    ));
    if (printers.length === 0) {
      return { ok: false, message: 'Nenhuma impressora escolhida. Abra "Impressão e Som" e escolha a impressora.' };
    }
    const outcome: ResetOutcome = { removed: 0, restarted: 0, remaining: 0, reprinted: [], failed: [], skipped: 0, errors: [] };
    const labels: string[] = [];
    for (const printerName of printers) {
      try {
        const report = readPrinterResetReport(await invoke('reset_printer', { printerName, ...(purgeAll ? { purgeAll: true } : {}) }));
        outcome.removed += report.removed;
        outcome.restarted += report.restarted;
        outcome.remaining += report.remaining;
        labels.push(...report.unprintedLabels);
      } catch (err) {
        console.error('Erro ao destravar a impressora:', printerName, err);
        outcome.errors.push(`"${printerName}"`);
      }
    }
    const openOrders = new Map<string, number | null>();
    for (const [id, order] of activeOrdersRef.current) openOrders.set(id.toLowerCase(), receiptReferenceTime(order));
    const plan = planResetReprints({
      labels,
      openOrders,
      maxCopies: normalizePrintCopies(printConfigRef.current.copies),
      now: Date.now(),
    });
    outcome.skipped = plan.skipped;
    for (const item of plan.reprints) {
      const order = Array.from(activeOrdersRef.current.values()).find((o) => o.id.toLowerCase() === item.orderId);
      if (!order || !orderItemsLoaded(order)) {
        outcome.skipped += 1;
        continue;
      }
      const ok = await printOrder(order, { copies: item.copies, silent: true });
      (ok ? outcome.reprinted : outcome.failed).push(`#${orderDisplayNumber(order)}`);
    }
    // O que nunca entrou na fila (a impressora recusou) sai pela busca de sempre, já.
    if (store) void syncFromServer(store.id);
    const result = describeResetOutcome(outcome);
    if (result.ok) setPrintError(null);
    // Depois do "apagar tudo" não há terceira tentativa a oferecer.
    return purgeAll ? { ...result, canPurgeAll: false } : result;
  };

  // `deliveryQr`: o TESTE DO QR DO ENTREGADOR pedido pelo painel (job `delivery_qr_test`). O
  // pedido de teste já é de ENTREGA, então a mesma comanda sai com o QR (código TESTE).
  const printTestReceipt = async (
    printerName: string,
    options?: { deliveryQr?: boolean },
  ): Promise<{ ok: boolean; message: string }> => {
    if (!store) return { ok: false, message: 'Nenhuma loja carregada — faça login novamente.' };
    if (!printerName) {
      return { ok: false, message: 'Escolha uma impressora na lista acima antes de testar.' };
    }

    let products: TestOrderProduct[] = [];
    try {
      const { data, error } = await supabase
        .from('products')
        // Mesmo recorte de colunas do cardápio da venda: nome, preço, tamanhos e complementos.
        // Só o que estiver À VENDA entra — testar com item pausado ou na lixeira imprimiria
        // uma comanda que a loja não consegue produzir.
        .select('name, price, product_config, complements')
        .eq('store_id', store.id)
        .eq('is_active', true)
        .eq('is_available', true)
        .is('deleted_at', null)
        .limit(40);
      if (error) throw error;
      products = (data as TestOrderProduct[]) || [];
    } catch (err) {
      console.warn('Nao consegui ler o cardapio para a comanda de teste:', err);
    }

    const testOrder = buildTestOrder(products, new Date());
    // UMA VIA e SILENCIOSO: quem aperta o botão quer uma folha na mão, e o resultado é escrito
    // aqui na tela — o banner global e a notificação do sistema são da comanda de VERDADE.
    // O TESTE SAI SEMPRE COM O QR CODE (30/11/2026), com ou sem a chave do QR na loja: é pela
    // FOTO dele que a implantação sabe se a impressora aceita QR, negrito e linhas, ou se precisa
    // da opção "Impressora simples". Com a opção ligada o QR não sai (é o que ela imprimiria).
    void options;
    const simple = await printerIsSimple(printerName, printConfigRef.current.simplePrinter);
    const ok = await printOrder(testOrder as unknown as Order, { copies: 1, silent: true, printerName, deliveryQr: true });
    if (!ok) {
      return {
        ok: false,
        message: `Não consegui imprimir em "${printerName}". Confira se ela está ligada, com papel e selecionada acima.`,
      };
    }
    const nomes = testOrder.items.map((item) => item.product_name).join(', ');
    return {
      ok: true,
      message: simple
        ? `Comanda de teste enviada para "${printerName}" no modo IMPRESSORA SIMPLES (só texto, sem QR Code). Confira no papel: pedido #${testOrder.order_number}, ${nomes}. Ela sai marcada como TESTE — não produza.`
        : `Comanda de teste enviada para "${printerName}". Confira no papel: pedido #${testOrder.order_number}, ${nomes}, com o QR Code no fim. Tire uma FOTO e mande para a equipe KyberFood. Se o QR Code ou o negrito saíram como símbolos estranhos, ligue "Impressora simples" abaixo. Ela sai marcada como TESTE — não produza.`,
    };
  };

  /**
   * TESTE DE UMA IMPRESSORA DE SETOR — o botão "Testar" ao lado de cada cadastro.
   *
   * Sai o que aquela impressora vai receber de verdade: a VIA DO SETOR (ou o pedido completo,
   * se o cadastro é "pedido completo") do mesmo pedido simulado da comanda de teste, pelo
   * MESMO caminho das vias reais (`sendLayoutToPrinter`). Marcada como TESTE; nunca vai ao
   * servidor nem à fila.
   */
  const printStationTest = async (station: PrintStation, printerName: string): Promise<{ ok: boolean; message: string }> => {
    if (!store) return { ok: false, message: 'Nenhuma loja carregada — faça login novamente.' };
    if (!printerName) return { ok: false, message: `Escolha a impressora de ${station.name} antes de testar.` };
    let products: TestOrderProduct[] = [];
    try {
      const { data, error } = await supabase
        .from('products')
        .select('name, price, product_config, complements')
        .eq('store_id', store.id)
        .eq('is_active', true)
        .eq('is_available', true)
        .is('deleted_at', null)
        .limit(40);
      if (error) throw error;
      products = (data as TestOrderProduct[]) || [];
    } catch (err) {
      console.warn('Nao consegui ler o cardapio para o teste do setor:', err);
    }
    const testOrder = buildTestOrder(products, new Date()) as unknown as Order;
    const cfg = printConfigRef.current;
    try {
      const blocks = station.fullReceipt
        ? buildFullStationLayout(testOrder, store, cfg, station)
        : buildOrderStationLayout(testOrder, store, station, testOrder.items || []);
      await sendLayoutToPrinter(printerName, blocks, cfg);
    } catch (err) {
      console.error('Erro no teste da impressora do setor:', err);
      return {
        ok: false,
        message: `Não consegui imprimir em "${printerName}". Confira se ela está ligada, com papel e escolhida em ${station.name}.`,
      };
    }
    return {
      ok: true,
      message: `Teste de ${station.name} enviado para "${printerName}". Ele sai marcado como TESTE — não produza.`,
    };
  };

  useEffect(() => { printOrderRef.current = printOrder; });
  useEffect(() => { markReceiptPrintedRef.current = markReceiptPrinted; });
  useEffect(() => { reprintReceiptRef.current = reprintReceipt; });
  useEffect(() => { deliveryQrTestPrintRef.current = printTestReceipt; });

  /**
   * IMPRESSORA SIMPLES — a chave da tela Configurações. Grava a opção DA LOJA no servidor (a mesma
   * do painel, `desktop_print_config.simplePrinter`) e só então vale aqui e no disco. Falhou =
   * nada muda e a tela diz por quê (leitura/escrita que falhou nunca vira "ok").
   */
  const setSimplePrinterOption = async (simple: boolean): Promise<{ ok: boolean; message: string }> => {
    if (!store) return { ok: false, message: 'Nenhuma loja carregada — faça login novamente.' };
    try {
      const res = await httpJson<{ simplePrinter?: boolean; error?: string }>(
        `${apiUrl}/api/desktop/print-config/simple-printer`,
        { method: 'POST', headers: { 'Content-Type': 'application/json', ...(await getAuthHeaders()) }, body: { simplePrinter: simple } },
      );
      if (res.status === 401) void reloginRef.current();
      if (!res.ok || res.data?.simplePrinter !== simple) {
        return { ok: false, message: res.data?.error || 'Não consegui salvar. Confira a internet e tente de novo.' };
      }
    } catch (err) {
      console.warn('Falha ao salvar a impressora simples:', err);
      return { ok: false, message: 'Não consegui salvar. Confira a internet e tente de novo.' };
    }
    printConfigRef.current = { ...printConfigRef.current, simplePrinter: simple };
    setPrintConfig((prev) => ({ ...prev, simplePrinter: simple }));
    savePanelSimplePrinter(store.id, simple);
    return {
      ok: true,
      message: simple
        ? 'Pronto: as comandas agora saem só em texto, sem QR Code, negrito nem letra grande. Imprima o teste de novo para conferir.'
        : 'Pronto: as comandas voltam a sair completas, com QR Code, negrito e letra grande. Imprima o teste de novo para conferir.',
    };
  };

  // Aplica a mudança de status localmente (otimista), movendo o pedido entre as
  // listas na hora. O realtime confirma/reconcilia em seguida. Lê o estado atual
  // pelos refs para não depender da ordem de execução dos setState.
  const applyStatusLocally = (orderId: string, newStatus: string) => {
    const withStatus = (o: Order): Order => ({ ...o, status: newStatus });
    const source =
      newOrdersRef.current.find(o => o.id === orderId) ??
      inProgressOrdersRef.current.find(o => o.id === orderId);

    setSelectedOrder(prev => (prev && prev.id === orderId ? withStatus(prev) : prev));

    // Concluído/cancelado saem de todas as listas.
    if (newStatus === 'cancelled' || newStatus === 'completed') {
      setNewOrders(prev => prev.filter(o => o.id !== orderId));
      setInProgressOrders(prev => prev.filter(o => o.id !== orderId));
      return;
    }

    // confirmed/preparing/delivering: sai da fila de novos e entra/atualiza em andamento.
    setNewOrders(prev => prev.filter(o => o.id !== orderId));
    setInProgressOrders(prev => {
      if (prev.some(o => o.id === orderId)) {
        return prev.map(o => (o.id === orderId ? withStatus(o) : o));
      }
      return source ? [withStatus(source), ...prev] : prev;
    });
  };

  // Update order status — mantém desktop, painel web e Saipos em sintonia.
  // A rota compartilhada (/api/orders/[id]/status) grava no banco, notifica o
  // cliente e sincroniza com a Saipos; o realtime propaga para as demais telas.
  const sendPlainStatus = async (orderId: string, status: string) => {
    // Reflete a mudança imediatamente para a equipe (o realtime confirma depois).
    applyStatusLocally(orderId, status);
    setActionError(null);
    try {
      // Cliente NATIVO, mesmo motivo do polling: o fetch do webview morre no preflight
      // CORS (o middleware responde 307 ao OPTIONS, que não leva o Bearer).
      const response = await httpJson<any>(`${apiUrl}/api/orders/${orderId}/status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(await getAuthHeaders()) },
        body: { status },
      });

      if (response.ok) {
        syncFromServer(store!.id);
        return;
      }

      const data: any = response.data;

      if (response.status === 502) {
        // O status FOI salvo no KyberFood; apenas a sincronização com a Saipos
        // falhou. Mantemos a mudança (não desfazemos o trabalho da equipe) e avisamos.
        setActionError('Status atualizado, mas a sincronização com a Saipos falhou. Verifique a integração.');
        syncFromServer(store!.id);
        return;
      }

      // 409 (mudou em outra tela), 400, 401, 404…: nossa suposição otimista pode
      // estar errada — recarrega o estado real do servidor e avisa.
      setActionError(data?.error || 'Não foi possível atualizar o status. A tela foi recarregada.');
      syncFromServer(store!.id);
    } catch (err) {
      console.error('Error updating order:', err);
      setActionError('Sem conexão ao atualizar o status. Tente novamente.');
      syncFromServer(store!.id);
    }
  };

  // "COM QUEM SAIU?": o "Saiu para Entrega" de um pedido de ENTREGA pergunta o entregador SÓ quando o
  // heartbeat mandou `routing: 'on'`. Sem o sinal, `updateOrderStatus` chama `sendPlainStatus` direto.
  const orderOnScreen = (orderId: string): Order | null =>
    (selectedOrder?.id === orderId ? selectedOrder : null) ??
    newOrdersRef.current.find((o) => o.id === orderId) ??
    inProgressOrdersRef.current.find((o) => o.id === orderId) ??
    null;

  // Lista de entregadores: cliente NATIVO com prazo curto. Estourou ou falhou = o "saiu" de hoje.
  const readCourierList = async (storeId: string): Promise<CourierListReply> => {
    const listing = (async () =>
      httpJson<unknown>(`${apiUrl}/api/desktop/couriers?storeId=${storeId}`, {
        headers: await getAuthHeaders(),
        timeoutSeconds: COURIER_LIST_DEADLINE_MS / 1000,
      }))();
    try {
      const res = await withDeadline(listing, COURIER_LIST_DEADLINE_MS, 'lista de entregadores');
      return readCourierListReply(res.status, res.data);
    } catch {
      return { kind: 'send' };
    }
  };

  // O "saiu" COM entregador. Só cliente NATIVO e SEM a reserva pelo webview (`nativeOnly`): um POST que
  // pode já ter gravado não é repetido por outro caminho. Prazo próprio: passou disso = `DeadlineError`.
  const postCourierChoice = (orderId: string, courier: CourierOption, answer: PreviousAnswer | null) =>
    withDeadline(
      (async () =>
        httpJson<any>(`${apiUrl}/api/orders/${orderId}/status`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...(await getAuthHeaders()) },
          body: { status: 'delivering', courierId: courier.id, ...(answer ?? {}) },
          // Um pouco acima do prazo da janela: quem estoura primeiro é o prazo, com a frase certa.
          timeoutSeconds: COURIER_SEND_DEADLINE_MS / 1000 + 5,
          nativeOnly: true,
        }))(),
      COURIER_SEND_DEADLINE_MS,
      'envio com entregador',
    );

  // Avisos da janela e da fila ACUMULAM na faixa: a mensagem de um pedido não some quando a janela do
  // seguinte abre (a janela cobre a tela). Quem apaga é o "×" da faixa, ou um "Saiu" novo com a fila vazia.
  const addActionMessage = (text: string) =>
    setActionError((prev) => (prev && prev.includes(text) ? prev : prev ? `${prev} ${text}` : text));

  // Resposta que não é "as anteriores": sucesso relê (com os avisos); 502 e recusa mostram o texto que o
  // servidor montou (a frase e os avisos, como o painel web) e relê o estado real.
  const applyCourierStatusReply = (reply: Exclude<CourierStatusReply, { kind: 'decide' }>) => {
    if (reply.kind === 'ok') {
      if (reply.warnings.length > 0) addActionMessage(reply.warnings.join(' '));
      syncFromServer(store!.id);
      return;
    }
    addActionMessage(reply.text);
    syncFromServer(store!.id);
  };

  // Fecha a janela e solta o pedido. A janela do próximo da fila abre logo depois (`advanceCourierQueue`).
  const closeCourierWindow = (orderId: string) => {
    courierPendingRef.current.delete(orderId);
    if (courierWindowOrderRef.current === orderId) courierWindowOrderRef.current = null;
    setCourierAsk(null);
    advanceCourierQueue();
  };

  // Abre a janela de um pedido (o da fila, ou o pedido novo quando não há fila).
  const openCourierWindow = (item: CourierQueueItem) => {
    courierWindowOrderRef.current = item.orderId;
    setCourierAsk({
      orderId: item.orderId,
      orderNumber: item.orderNumber,
      phase: 'choose',
      sending: false,
      couriers: item.couriers,
      courier: null,
      pending: [],
      changed: false,
    });
  };

  // Abre a janela do PRÓXIMO da fila que ainda aceita "Saiu". Quem já mudou de status sai sem aviso.
  const advanceCourierQueue = () => {
    const { next, queue, discarded } = nextCourierAsk(courierQueueRef.current, (id) => {
      const order = orderOnScreen(id);
      return order !== null && store !== null && shouldAskCourier(order, { pickup: isPickupOrder(order), dineIn: orderTableName(order) !== '' });
    });
    courierQueueRef.current = queue;
    for (const id of discarded) courierPendingRef.current.delete(id);
    if (next) openCourierWindow(next);
  };

  // Envia a escolha da janela. A trava do pedido SOLTA antes do POST; a janela segue aberta até a resposta.
  const sendCourierRequest = async (ask: CourierAsk, courier: CourierOption, answer: PreviousAnswer | null) => {
    courierPendingRef.current.delete(ask.orderId);
    setCourierAsk({ ...ask, sending: true, courier });
    // O status local só muda DEPOIS da escolha, nunca ao clicar.
    applyStatusLocally(ask.orderId, 'delivering');
    let reply: CourierStatusReply;
    try {
      const response = await postCourierChoice(ask.orderId, courier, answer);
      reply = readCourierStatusReply(response.status, response.data);
    } catch (err) {
      // Estourou o prazo ou não chegou ao servidor: a janela FECHA, a lista é relida, e NADA é reenviado.
      console.error('Error updating order:', err);
      closeCourierWindow(ask.orderId);
      addActionMessage(err instanceof DeadlineError ? COURIER_SEND_TIMEOUT_TEXT : COURIER_SEND_NO_CONNECTION_TEXT);
      syncFromServer(store!.id);
      return;
    }
    if (reply.kind === 'decide') {
      // "As anteriores foram entregues?": a janela segue aberta, com a lista que o servidor mandou.
      setCourierAsk({ ...ask, sending: false, phase: 'decide', courier, pending: reply.pending, changed: reply.changed });
      return;
    }
    closeCourierWindow(ask.orderId);
    applyCourierStatusReply(reply);
  };

  // "Saiu para Entrega" de um pedido de entrega, com o sinal ligado. Trava POR PEDIDO (o GET, a fila e a
  // janela). Se outra janela está aberta, o pedido ENTRA NA FILA com a lista que buscou e abre quando a
  // atual fechar. Nada some atrás da janela: o aviso fica na faixa até o "×".
  const startDelivering = async (orderId: string) => {
    if (courierPendingRef.current.has(orderId)) {
      // Já buscando ou já esperando a vez: o toque repetido não manda outra pergunta, e não é silencioso.
      if (courierQueueRef.current.some((q) => q.orderId === orderId)) addActionMessage(COURIER_QUEUED_TEXT);
      return;
    }
    // Um "Saiu" novo, sem janela nem fila: a faixa de aviso começa limpa.
    if (!courierWindowOrderRef.current && courierQueueRef.current.length === 0) setActionError(null);
    courierPendingRef.current.add(orderId);
    setCourierFetchingIds((prev) => new Set(prev).add(orderId));
    let segue = false;
    try {
      const order = orderOnScreen(orderId);
      const pergunta =
        order !== null && store !== null && shouldAskCourier(order, { pickup: isPickupOrder(order), dineIn: orderTableName(order) !== '' });
      const list: CourierListReply = pergunta && store ? await readCourierList(store.id) : { kind: 'send' };
      if (order && list.kind === 'ask') {
        const item: CourierQueueItem = { orderId, orderNumber: orderDisplayNumber(order), couriers: list.couriers };
        if (courierWindowOrderRef.current || courierQueueRef.current.length > 0) {
          // Outra janela aberta (ou fila andando): o pedido espera a vez, com a lista que acabou de buscar.
          const { queue, result } = enqueueCourierAsk(courierQueueRef.current, item);
          courierQueueRef.current = queue;
          if (result === 'full') {
            addActionMessage(COURIER_QUEUE_FULL_TEXT);
            return;
          }
          if (result === 'already') {
            addActionMessage(COURIER_QUEUED_TEXT);
            segue = true;
            return;
          }
          segue = true;
          if (!courierWindowOrderRef.current) advanceCourierQueue();
          return;
        }
        segue = true;
        openCourierWindow(item);
        return;
      }
      // Sem pergunta: solta a trava ANTES do "saiu" de hoje.
      courierPendingRef.current.delete(orderId);
      await sendPlainStatus(orderId, 'delivering');
    } finally {
      setCourierFetchingIds((prev) => {
        const next = new Set(prev);
        next.delete(orderId);
        return next;
      });
      if (!segue) courierPendingRef.current.delete(orderId);
    }
  };

  // Escolheu alguém, ou "Sem entregador (decido depois)": esta última é o "saiu" de hoje, sem o campo.
  const chooseCourier = async (ask: CourierAsk, courier: CourierOption | null) => {
    if (!courier) {
      closeCourierWindow(ask.orderId);
      await sendPlainStatus(ask.orderId, 'delivering');
      return;
    }
    await sendCourierRequest(ask, courier, null);
  };

  // Cancelar não muda o status. Na pergunta "as anteriores", a tela já mostrou o saiu: relê o servidor.
  const cancelCourierAsk = (ask: CourierAsk) => {
    closeCourierWindow(ask.orderId);
    if (ask.phase === 'decide' && store) syncFromServer(store.id);
  };

  // Sem o sinal `routing: 'on'` do heartbeat, o "Saiu" é o de hoje: a mesma sequência de `1a6c2f2`,
  // sem nenhum `await` antes de `sendPlainStatus`.
  const updateOrderStatus = (orderId: string, status: string) =>
    status === 'delivering' && routingSignalRef.current === 'on' ? startDelivering(orderId) : sendPlainStatus(orderId, status);

  // Busca a loja "principal" do usuário — usuários com 2+ lojas quebravam o
  // .single(); pega a loja mais antiga sem errar quando há várias.
  //
  // Filtra is_active=true DE PROPÓSITO: o backend (validateAuth/validateBearerAuth)
  // resolve a loja com esse mesmo filtro. Sem ele aqui, um usuário cuja loja mais
  // antiga esteja INATIVA mandaria o heartbeat com o storeId da inativa, enquanto o
  // painel lê a presença da ativa — a loja apareceria "desconectada" mesmo com o app
  // batendo. Manter os dois lados idênticos garante que a presença cai na loja certa.
  const loadStoreForUser = useCallback(async (userId: string): Promise<Store | null> => {
    const { data: storeData } = await supabase
      .from('stores')
      // Colunas explicitas: a linha de stores carrega o certificado A1 do Sicoob + a senha
      // dele e os tokens de PIX/PDV, e este app roda com a chave PUBLICA no PC da loja.
      // Este componente so usa estes cinco campos (ver a interface Store, acima).
      .select('id, name, address, phone, timezone')
      .eq('user_id', userId)
      .eq('is_active', true)
      .order('created_at', { ascending: true })
      .limit(1)
      .maybeSingle();
    return (storeData as Store) ?? null;
  }, []);

  /**
   * Refaz o login sozinho com a credencial salva. A conta só sai de verdade pelo botão Sair.
   *
   * Retenta PARA SEMPRE (backoff até 60s) enquanto o erro puder ser temporário — rede caída,
   * Supabase fora do ar, PC recém-ligado sem internet. A única saída é a credencial ser
   * REJEITADA (senha trocada): aí a máquina não tem como resolver e o lojista precisa
   * digitar de novo.
   */
  const attemptAutoRelogin = useCallback(async (attempt = 0) => {
    if (loggingOutRef.current || reloginBusyRef.current) return;
    const credentials = loadCredentials();
    if (!credentials) return;

    // FREIO (ver RELOGIN_MIN_INTERVAL_MS): quando o relogin ANTERIOR deu certo e o 401
    // voltou assim mesmo, não adianta refazer na hora — foi isso que produziu 231 logins
    // em 20 minutos. A tentativa é ADIADA, nunca descartada: descartar deixaria um 401
    // legítimo sem resposta até a próxima batida do polling.
    const espera = reloginBackoffMs(reloginStreakRef.current);
    const desdeUltimo = Date.now() - lastReloginAtRef.current;
    if (lastReloginAtRef.current && desdeUltimo < espera) {
      // Um timer só: os quatro gatilhos (heartbeat, polling, sentinela e onAuthStateChange)
      // disparam em paralelo, e um agendamento por gatilho recriaria o laço mais devagar.
      if (!reloginTimerRef.current) {
        setReloginWaiting(true);
        reloginTimerRef.current = setTimeout(() => {
          reloginTimerRef.current = null;
          void attemptAutoRelogin(attempt);
        }, espera - desdeUltimo);
      }
      return;
    }

    reloginBusyRef.current = true;
    setReconnecting(true);
    try {
      const { data, error } = await supabase.auth.signInWithPassword(credentials);
      if (error) throw error;
      if (!data.session) throw new Error('sessão vazia');
      // Relogin que resolveu de fato deixa o app quieto por mais que RELOGIN_STABLE_MS;
      // o que não resolveu volta aqui em segundos, e é esse retorno rápido que faz a
      // espera seguinte crescer (60s, 2min, 4min… até o teto de 15min).
      const agora = Date.now();
      reloginStreakRef.current =
        lastReloginAtRef.current && agora - lastReloginAtRef.current < RELOGIN_STABLE_MS
          ? reloginStreakRef.current + 1
          : 0;
      lastReloginAtRef.current = agora;
      // Daqui o onAuthStateChange assume: recarrega a loja e religa o realtime.
      setError(null);
      setReconnecting(false);
      setReloginWaiting(false);
    } catch (err: any) {
      const message = String(err?.message || '').toLowerCase();
      const rejected =
        message.includes('invalid login') ||
        message.includes('invalid credentials') ||
        message.includes('email not confirmed') ||
        message.includes('user not found');

      if (rejected) {
        clearCredentials();
        // A senha guardada não vale mais; o e-mail continua preenchido na tela.
        forgetPrefillPassword();
        setReconnecting(false);
        setReloginWaiting(false);
        setError('A senha salva não vale mais. Entre novamente para o app voltar a receber pedidos.');
        return;
      }

      // 429 é o Supabase Auth dizendo "chega, espere" — repetir em 5s é exatamente o que
      // alimenta o laço. Ele NÃO é recusa de credencial (a conta continua boa), então cai
      // na mesma espera longa do freio em vez do backoff curto de falha de rede.
      const rateLimited =
        String(err?.status || '') === '429' ||
        String(err?.code || '').includes('rate_limit') ||
        message.includes('rate limit') ||
        message.includes('rate_limit') ||
        message.includes('too many requests');

      console.warn('Relogin automático falhou, vou tentar de novo:', err);
      const delay = rateLimited
        ? Math.max(RELOGIN_MIN_INTERVAL_MS, reloginBackoffMs(reloginStreakRef.current))
        : Math.min(60_000, 5_000 * 2 ** attempt);
      if (rateLimited) {
        // O 429 conta como tentativa gasta: sem isto, uma rajada de 429 manteria a espera
        // no piso de 1 min para sempre, em vez de ir abrindo até os 15.
        reloginStreakRef.current += 1;
        lastReloginAtRef.current = Date.now();
        setReloginWaiting(true);
      }
      if (reloginTimerRef.current) clearTimeout(reloginTimerRef.current);
      reloginTimerRef.current = setTimeout(() => {
        reloginTimerRef.current = null;
        void attemptAutoRelogin(attempt + 1);
      }, delay);
    } finally {
      reloginBusyRef.current = false;
    }
  }, []);

  // Ref estável para quem precisa disparar o relogin sem entrar na lista de dependências
  // (o heartbeat, por exemplo, que não pode ser recriado a cada render).
  const reloginRef = useRef(attemptAutoRelogin);
  useEffect(() => { reloginRef.current = attemptAutoRelogin; }, [attemptAutoRelogin]);

  // Sentinela da sessão: a cada minuto confere se a conta continua conectada. Existe porque
  // nem toda perda de sessão emite SIGNED_OUT — um refresh que falha em silêncio deixa o app
  // "logado" na tela e sem token válido, e a loja some do ar sem ninguém perceber.
  useEffect(() => {
    const check = async () => {
      if (loggingOutRef.current || !loadCredentials()) return;
      // Uma checagem por vez: presa atrás da renovação da sessão, não empilha outra a cada minuto.
      if (!sessionCheckGateRef.current.tryEnter()) return;
      try {
        const { data: { session } } = await supabase.auth.getSession();
        if (!session) void attemptAutoRelogin();
      } catch {
        // Falha de rede: o próprio relogin (ou a próxima checagem) resolve.
      } finally {
        sessionCheckGateRef.current.leave();
      }
    };
    const id = setInterval(check, 60_000);
    return () => clearInterval(id);
  }, [attemptAutoRelogin]);

  useEffect(() => () => { if (reloginTimerRef.current) clearTimeout(reloginTimerRef.current); }, []);

  // Restauração de sessão no arranque + sincronização contínua.
  // Usamos onAuthStateChange como fonte da verdade: ele emite INITIAL_SESSION no
  // arranque lendo a sessão salva do storage (sem depender de rede), o que evita
  // ficar preso esperando um getSession() que pode travar ao reabrir o app.
  useEffect(() => {
    let active = true;

    // Rede de segurança: o splash "Conectando…" NUNCA fica preso. Em no máximo
    // 6s some; se a sessão voltar depois, o onAuthStateChange loga sozinho.
    const splashTimer = setTimeout(() => {
      if (active) setAuthLoading(false);
    }, 6000);

    // Carrega a loja do usuário e libera a tela. Chamado FORA do callback do
    // onAuthStateChange (via setTimeout) porque chamadas ao Supabase dentro do
    // callback rodam sob o lock do auth e podem deadlockar.
    const ensureStoreLoaded = async (userId: string) => {
      try {
        const storeData = await loadStoreForUser(userId);
        if (!active) return;
        if (storeData) {
          // Renovação da sessão com a MESMA loja não troca o objeto (ver `sameStore`).
          setStore(prev => (sameStore(prev, storeData) ? prev : storeData));
          setIsAuthenticated(true);
        }
      } catch (err) {
        console.warn('Falha ao carregar a loja:', err);
      } finally {
        if (active) setAuthLoading(false);
      }
    };

    const { data: { subscription } } = supabase.auth.onAuthStateChange((event, session) => {
      if (!active) return;
      if (event === 'SIGNED_OUT' || !session?.user) {
        // Sem sessão (INITIAL_SESSION vazio ou logout): volta o realtime ao token
        // anônimo e mostra a tela de login.
        supabase.realtime.setAuth(supabaseKey);
        setIsAuthenticated(false);
        setStore(null);
        setAuthLoading(false);
        // ...a não ser que a conta já tenha sido conectada neste PC: aí isto NÃO é um
        // logout, é uma falha, e o app se reconecta sozinho com a credencial salva.
        if (!loggingOutRef.current && loadCredentials()) {
          // Já marca aqui (e não só dentro do relogin) para a tela de login não PISCAR
          // entre a perda da sessão e a primeira tentativa.
          setReconnecting(true);
          setTimeout(() => { if (active) void attemptAutoRelogin(); }, 0);
        }
        return;
      }
      // CRÍTICO p/ o realtime: a RLS de `orders` exige auth.uid() = dono da loja.
      // Propaga o token do usuário (inclusive em TOKEN_REFRESHED, senão o realtime
      // "morre" ~1h depois). setAuth do realtime é seguro dentro do callback.
      supabase.realtime.setAuth(session.access_token);
      // INITIAL_SESSION (arranque) / SIGNED_IN / TOKEN_REFRESHED / USER_UPDATED:
      // garante a loja carregada e tira o splash. Deferido para fora do callback.
      const userId = session.user.id;
      setTimeout(() => { if (active) ensureStoreLoaded(userId); }, 0);
    });

    // A sessão guardada não abriu na leitura (cifra do Windows indisponível naquele
    // instante) e abriu DEPOIS, em segundo plano: o supabase-js não emite evento nenhum
    // nesse caso, então é aqui que o app volta a ficar conectado, sem ninguém digitar nada.
    const stopLateUnlock = onSessionUnlockedLate(() => {
      if (!active || loggingOutRef.current) return;
      void supabase.auth.getSession().then(({ data: { session } }) => {
        if (!active || loggingOutRef.current || !session?.user) return;
        supabase.realtime.setAuth(session.access_token);
        void ensureStoreLoaded(session.user.id);
      }).catch(() => {});
    });

    return () => {
      active = false;
      clearTimeout(splashTimer);
      stopLateUnlock();
      subscription.unsubscribe();
    };
  }, [loadStoreForUser, attemptAutoRelogin]);

  // Login handler
  const handleLogin = async (email: string, password: string) => {
    try {
      const { data, error } = await supabase.auth.signInWithPassword({
        email,
        password,
      });

      if (error) throw error;

      const storeData = await loadStoreForUser(data.user.id);

      if (storeData) {
        // Credencial guardada no ato: a partir daqui este PC se reconecta sozinho a
        // qualquer perda de sessão, sem depender de alguém estar na frente da tela.
        saveCredentials({ email, password });
        // E o preenchimento da tela, que sobrevive ao Sair: se um dia alguém sair, a
        // volta é um clique em Entrar, não redigitar e-mail e senha no balcão.
        saveLoginPrefill({ email, password });
        loggingOutRef.current = false;
        // Login DIGITADO por uma pessoa zera o freio do relogin automático: quem estava
        // na frente da tela já resolveu o que o laço tentava resolver sozinho, e herdar
        // uma espera de 15 min aqui deixaria o app parado depois de um login que deu certo.
        reloginStreakRef.current = 0;
        lastReloginAtRef.current = 0;
        setReloginWaiting(false);
        setStore(prev => (sameStore(prev, storeData) ? prev : storeData));
        setIsAuthenticated(true);
        setReconnecting(false);
        setError(null);
      } else {
        setError('Nenhuma loja encontrada para este usuário');
      }
    } catch (err: any) {
      setError(err.message);
    }
  };

  // Logout EXPLÍCITO — a ÚNICA forma de a conta sair de verdade, e agora só depois do
  // "sim" na confirmação (LogoutConfirmModal): o botão fica ao lado do de configurações
  // e um clique errado deixa a loja sem imprimir até alguém digitar a senha de novo.
  // Fora daqui o login é permanente: fechar pela bandeja, reiniciar o PC, ficar dias sem
  // internet ou perder a sessão não desconectam nada — o app refaz o login sozinho com a
  // credencial salva. Por isso este é também o único ponto que apaga essa credencial.
  const handleLogout = async () => {
    loggingOutRef.current = true;
    if (reloginTimerRef.current) {
      clearTimeout(reloginTimerRef.current);
      reloginTimerRef.current = null;
    }
    clearCredentials();
    setReconnecting(false);
    // O próximo login (manual) começa sem espera herdada deste laço.
    reloginStreakRef.current = 0;
    lastReloginAtRef.current = 0;
    setReloginWaiting(false);
    try {
      // ESCOPO LOCAL, NUNCA O PADRÃO (o mesmo cuidado do painel, em `useAuth.tsx`).
      // `signOut()` sem opções usa `scope: 'global'` e revoga TODAS as sessões da conta:
      // sair aqui derrubaria o painel do lojista no navegador e os outros PCs da loja.
      // Sair deste app é sair DESTE computador — a credencial salva já foi apagada acima.
      await supabase.auth.signOut({ scope: 'local' });
    } catch (err) {
      console.warn('Falha ao sair da conta:', err);
    }
    // Zera o estado local; o onAuthStateChange também refletirá o SIGNED_OUT.
    seenOrderIdsRef.current = new Set();
    printedOrderIdsRef.current = new Set();
    printedViasRef.current = new Map();
    stationPrintStateRef.current = newStationPrintState();
    printedViasStoreIdRef.current = '';
    baselineDoneRef.current = false;
    activeOrdersRef.current = new Map();
    ordersSyncRef.current = { storeId: '', cursor: null, lastFullAt: 0 };
    setNewOrders([]);
    setInProgressOrders([]);
    setSelectedOrder(null);
    setLastOrderInfo(null);
    setShowSettings(false);
    setStore(null);
    setIsAuthenticated(false);
  };

  // Render error if config is missing
  if (!supabaseUrl || !supabaseKey) {
    return (
      <div className="min-h-screen bg-gray-900 flex items-center justify-center p-6 text-center">
        <div className="bg-gray-800 p-8 rounded-xl max-w-md border border-red-500/30">
          <h1 className="text-2xl font-bold text-red-500 mb-4">Erro de Configuração</h1>
          <p className="text-gray-300 mb-6">
            As variáveis de ambiente <b>VITE_SUPABASE_URL</b> e <b>VITE_SUPABASE_ANON_KEY</b> não foram configuradas no arquivo .env
          </p>
          <div className="bg-black/30 p-4 rounded text-left font-mono text-xs text-orange-400 mb-6">
            Verifique o arquivo .env do aplicativo desktop.
          </div>
          <button 
            onClick={() => window.location.reload()}
            className="bg-orange-600 hover:bg-orange-700 text-white font-bold py-2 px-6 rounded-lg transition-colors"
          >
            Tentar Novamente
          </button>
        </div>
      </div>
    );
  }

  // Enquanto verificamos a sessão salva, evita piscar a tela de login.
  if (authLoading) {
    return (
      <div className="min-h-screen bg-gray-900 flex items-center justify-center">
        <div className="flex flex-col items-center gap-4 text-gray-400">
          <RefreshCw className="w-8 h-8 text-orange-500 animate-spin" />
          <span className="text-sm">Conectando…</span>
          {clockNotice && <ClockSkewWarning notice={clockNotice} />}
        </div>
      </div>
    );
  }

  // Relogin automático em curso: a conta NÃO saiu, só caiu. Mostrar a tela de login aqui
  // faria a equipe achar que precisa digitar a senha — e, pior, esconderia que o app está
  // se recuperando sozinho.
  if (!isAuthenticated && reconnecting) {
    return (
      <div className="min-h-screen bg-gray-900 flex items-center justify-center p-6">
        <div className="flex flex-col items-center gap-4 text-center text-gray-400">
          <RefreshCw className="w-8 h-8 text-orange-500 animate-spin" />
          <span className="text-sm">Reconectando à sua conta…</span>
          <span className="max-w-xs text-xs text-gray-500">
            A conexão caiu e o app está entrando de novo sozinho. Não precisa fazer nada.
          </span>
          {/* Espera do freio: sem dizer isto, a tela fica girando por minutos e a equipe
              acha que travou. O app NÃO desistiu — ele só parou de martelar. */}
          {reloginWaiting && (
            <span className="max-w-xs text-xs text-yellow-500">
              A conexão está instável, então as tentativas foram espaçadas. O app continua
              tentando sozinho — pode deixar aberto.
            </span>
          )}
          {clockNotice && <ClockSkewWarning notice={clockNotice} />}
        </div>
      </div>
    );
  }

  // Render login if not authenticated
  if (!isAuthenticated) {
    return (
      <>
        {alreadyOpenNotice && <AlreadyOpenNotice onClose={() => setAlreadyOpenNotice(false)} />}
        <LoginScreen onLogin={handleLogin} error={error} clockNotice={clockNotice} />
      </>
    );
  }

  return (
    // TELA INTEIRA EM COLUNA: cabeçalho e avisos no topo (os avisos rolam sozinhos se forem
    // muitos) e o conteúdo ocupa o que sobra, com rolagem PRÓPRIA. Antes a página inteira
    // crescia além da janela e um aviso comprido empurrava os botões para fora da tela.
    <div className="h-screen flex flex-col overflow-hidden bg-gray-900 text-white">
      {/* Header */}
      <header className="shrink-0 bg-gray-800 border-b border-gray-700 px-4 sm:px-6 py-3">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <h1 className="text-xl font-bold text-orange-500 whitespace-nowrap">KyberFood Impressora</h1>
            <span className="text-gray-600">|</span>
            <span className="min-w-0 truncate text-gray-300" title={store?.name}>{store?.name}</span>

            {/* Versão SEMPRE visível e clicável. Antes o app não dizia em que versão
                estava, então não havia como conferir se um ajuste recente já tinha
                chegado — e a checagem só acontecia em silêncio, sem confirmar nada. */}
            <button
              type="button"
              onClick={() => checkForUpdate(true)}
              disabled={updateCheck.state === 'checking' || updateCheck.state === 'installing'}
              title="Clique para verificar se há atualização do app"
              className={`flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 py-1 text-xs font-medium transition disabled:cursor-wait ${
                updateCheck.state === 'up-to-date'
                  ? 'border-green-600 bg-green-600/20 text-green-300'
                  : updateCheck.state === 'error'
                    ? 'border-yellow-600 bg-yellow-600/20 text-yellow-300'
                    : updateInfo && !updateDismissed
                      ? 'border-orange-600 bg-orange-600/20 text-orange-300'
                      : 'border-gray-600 bg-gray-700/50 text-gray-300 hover:border-gray-500 hover:text-white'
              }`}
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${
                  updateCheck.state === 'checking' || updateCheck.state === 'installing' ? 'animate-spin' : ''
                }`}
              />
              {/* "Instalando" precisa aparecer: o app vai REINICIAR sozinho em seguida, e
                  uma janela que some sem explicação parece travamento. */}
              {updateCheck.state === 'installing'
                ? 'Instalando a atualização…'
                : updateCheck.state === 'checking'
                ? 'Verificando…'
                : updateCheck.state === 'up-to-date'
                  ? `v${appVersion}${APP_FLAVOR_LABEL} · atualizado`
                  : updateCheck.state === 'error'
                    ? 'Não consegui verificar'
                    : updateInfo
                      ? `v${appVersion}${APP_FLAVOR_LABEL} · atualização disponível`
                      : `v${appVersion || '—'}${APP_FLAVOR_LABEL}`}
            </button>
          </div>

          <div className="flex flex-wrap items-center justify-end gap-2 sm:gap-3">
            {/* Selo da trava de presença. Fica SEMPRE visível: o app aberto é o que
                mantém a IA atendendo no WhatsApp, então o lojista precisa enxergar essa
                relação na tela onde ele opera — e não descobrir pelo silêncio. */}
            <div
              className={`flex shrink-0 items-center gap-2 whitespace-nowrap rounded-full px-3 py-1 text-sm font-medium border ${
                heartbeatFailing
                  ? 'bg-yellow-600/20 border-yellow-600 text-yellow-300'
                  : aiServing
                    ? 'bg-green-600/20 border-green-600 text-green-300'
                    : 'bg-red-600/20 border-red-600 text-red-300'
              }`}
              title={
                heartbeatFailing
                  ? 'Sem conexão com o servidor. Se não voltar em alguns minutos, a IA para de atender.'
                  : aiServing
                    ? 'A IA está atendendo os clientes no WhatsApp enquanto este app estiver aberto.'
                    : 'A IA NÃO está atendendo: mantenha este app aberto e conectado.'
              }
            >
              <span
                className={`w-2 h-2 rounded-full ${
                  heartbeatFailing ? 'bg-yellow-400' : aiServing ? 'bg-green-400' : 'bg-red-400'
                }`}
              />
              {heartbeatFailing ? 'Sem conexão' : aiServing ? 'IA atendendo' : 'IA parada'}
            </div>

            {/* Update available (optional) */}
            {updateInfo && !updateDismissed && (
              <div className="flex items-center gap-1 bg-orange-600/20 border border-orange-600 rounded-full pl-3 pr-1 py-1">
                <button
                  onClick={handleUpdateClick}
                  className="flex items-center gap-2 whitespace-nowrap text-orange-300 hover:text-orange-200 font-medium text-sm"
                  title={updateInfo.notes || `Baixar a versão ${updateInfo.version}`}
                >
                  <Download className="w-4 h-4" />
                  Atualizar ({updateInfo.version})
                </button>
                <button
                  onClick={() => setUpdateDismissed(true)}
                  className="p-1 hover:bg-orange-600/30 rounded-full"
                  title="Agora não"
                >
                  <X className="w-3.5 h-3.5 text-orange-300" />
                </button>
              </div>
            )}

            {/* Fila de novos pedidos + atualizar: só na UI de gerência (oculta). */}
            {SHOW_ORDER_MANAGEMENT && newOrders.length > 0 && (
              <div className="flex items-center gap-2 bg-red-600 px-3 py-1 rounded-full animate-pulse">
                <Bell className="w-4 h-4" />
                <span className="font-bold">{newOrders.length} Novo(s)</span>
              </div>
            )}
            {SHOW_ORDER_MANAGEMENT && (
              <button
                onClick={() => syncFromServer(store!.id)}
                className="p-2 hover:bg-gray-700 rounded-lg"
                title="Atualizar"
              >
                <RefreshCw className="w-5 h-5" />
              </button>
            )}

            {/* Settings button */}
            <button
              onClick={() => setShowSettings(!showSettings)}
              className="flex shrink-0 items-center gap-2 rounded-lg border border-gray-600 px-3 py-1.5 text-sm text-gray-200 hover:bg-gray-700"
              title="Configurações"
            >
              <Settings className="w-4 h-4" />
              Configurações
            </button>
          </div>
        </div>
      </header>

      {/* AVISOS. Cada um quebra a linha em vez de espremer o botão (`NoticeBar`), e a área
          toda tem teto de altura: muitos avisos rolam aqui dentro, sem tirar o resto da tela. */}
      <div className="shrink-0 max-h-[45vh] overflow-y-auto">
        {/* Relógio do computador errado: explica por que o app pode cair e não mostrar pedidos. */}
        {clockNotice && (
          <div className="px-4 sm:px-6 pt-3">
            <ClockSkewWarning notice={clockNotice} />
          </div>
        )}

        {/* Aviso de impressão (o app fica na bandeja; erro só no console passa batido) */}
        {printError && (
          <NoticeBar
            tone="red"
            icon={<Printer className="w-4 h-4" />}
            actions={
              <>
                <button
                  onClick={() => setShowResetPrinter(true)}
                  className="flex items-center gap-1.5 bg-red-600 hover:bg-red-700 text-white font-medium px-3 py-1 rounded-lg"
                >
                  <Wrench className="w-4 h-4" />
                  Destravar impressora
                </button>
                <button
                  onClick={() => { setPrintError(null); setShowSettings(true); }}
                  className="border border-red-400/60 hover:bg-red-800 text-red-100 font-medium px-3 py-1 rounded-lg"
                >
                  Abrir Configurações
                </button>
                <button
                  onClick={() => setPrintError(null)}
                  className="p-1 hover:bg-red-800 rounded-full"
                  title="Fechar aviso"
                >
                  <X className="w-4 h-4" />
                </button>
              </>
            }
          >
            {printError}
          </NoticeBar>
        )}

        {/* IMPRESSORAS POR SETOR: cadastro do painel sem impressora escolhida neste computador. */}
        {stationsWithoutChoice.length > 0 && (
          <NoticeBar
            tone="amber"
            icon={<Printer className="w-4 h-4" />}
            actions={
              <button
                onClick={() => setShowSettings(true)}
                className="bg-amber-600 hover:bg-amber-700 text-white font-medium px-3 py-1 rounded-lg"
              >
                Abrir Configurações
              </button>
            }
          >
            Escolha a impressora de: {stationsWithoutChoice.map((station) => station.name).join(', ')}. Enquanto isso, esses itens saem só no pedido completo do caixa.
          </NoticeBar>
        )}

        {/* CUPOM FISCAL: o que impede ESTE computador de imprimir (só na loja com a nota ligada).
            Fixo, uma vez — sem notificação. Sem escolha, este PC não imprime (o painel cobre). */}
        {fiscalPrintEnabled && (fiscalPrintChoiceMissing || fiscalPrinterMissing || (settings.fiscalPrintHere === true && fiscalNotice)) && (
          <NoticeBar
            tone="amber"
            icon={<Printer className="w-4 h-4" />}
            actions={
              <button
                onClick={() => setShowSettings(true)}
                className="bg-amber-600 hover:bg-amber-700 text-white font-medium px-3 py-1 rounded-lg"
              >
                Abrir Configurações
              </button>
            }
          >
            {fiscalPrintChoiceMissing
              ? FISCAL_BLOCK_NOTICES.not_chosen
              : fiscalPrinterMissing
                ? FISCAL_BLOCK_NOTICES.no_printer
                : fiscalNotice}
          </NoticeBar>
        )}

        {/* Aviso ao mudar status (rede/conflito/Saipos) — o botão não some em silêncio */}
        {actionError && (
          <NoticeBar
            tone="amber"
            icon={<RefreshCw className="w-4 h-4" />}
            actions={
              <button
                onClick={() => setActionError(null)}
                className="p-1 hover:bg-amber-800 rounded-full"
                title="Fechar aviso"
              >
                <X className="w-4 h-4" />
              </button>
            }
          >
            {actionError}
          </NoticeBar>
        )}
      </div>

      {!SHOW_ORDER_MANAGEMENT && (
        <StatusPanel
          store={store!}
          settings={settings}
          printingOffByPanel={!panelAutoPrint}
          lastOrderInfo={lastOrderInfo}
          onOpenSettings={() => setShowSettings(true)}
          onResetPrinter={() => setShowResetPrinter(true)}
          onLogout={() => setConfirmLogout(true)}
        />
      )}

      {SHOW_ORDER_MANAGEMENT && (
      <main className="flex flex-1 min-h-0">
        {/* New Orders Queue */}
        <div className="w-96 bg-gray-800 border-r border-gray-700 overflow-y-auto">
          <div className="p-4 border-b border-gray-700">
            <h2 className="font-bold text-lg flex items-center gap-2">
              <Bell className="w-5 h-5 text-red-500" />
              Novos Pedidos ({newOrders.length})
            </h2>
          </div>
          
          <div className="p-4 space-y-4">
            {newOrders.map(order => (
              <OrderCard
                key={order.id}
                order={order}
                isNew
                onSelect={() => setSelectedOrder(order)}
                onPrint={() => printOrder(order, { copies: 1 })}
                onAccept={() => updateOrderStatus(order.id, 'confirmed')}
                onReject={() => updateOrderStatus(order.id, 'cancelled')}
              />
            ))}
            
            {newOrders.length === 0 && (
              <div className="text-center text-gray-500 py-8">
                <Bell className="w-12 h-12 mx-auto mb-2 opacity-50" />
                <p>Nenhum pedido novo</p>
              </div>
            )}
          </div>
        </div>

        {/* Order Details */}
        <div className="flex-1 overflow-y-auto">
          {selectedOrder ? (
            <OrderDetails 
              order={selectedOrder} 
              averageTimes={printConfig.averageTimes ?? null}
              timezone={store?.timezone ?? null}
              onPrint={() => printOrder(selectedOrder, { copies: 1 })}
              onUpdateStatus={(status) => updateOrderStatus(selectedOrder.id, status)}
              courierFetching={courierFetchingIds.has(selectedOrder.id)}
            />
          ) : (
            <div className="flex items-center justify-center h-full text-gray-500">
              <div className="text-center">
                <ShoppingCart className="w-16 h-16 mx-auto mb-4 opacity-50" />
                <p>Selecione um pedido para ver detalhes</p>
              </div>
            </div>
          )}
        </div>

        {/* In Progress Orders */}
        <div className="w-80 bg-gray-800 border-l border-gray-700 overflow-y-auto">
          <div className="p-4 border-b border-gray-700">
            <h2 className="font-bold text-lg">Em Andamento ({inProgressOrders.length})</h2>
          </div>
          
          <div className="p-4 space-y-2">
            {inProgressOrders.map(order => (
              <div
                key={order.id}
                onClick={() => setSelectedOrder(order)}
                className={`p-3 rounded-lg cursor-pointer transition-colors ${
                  selectedOrder?.id === order.id 
                    ? 'bg-orange-600' 
                    : 'bg-gray-700 hover:bg-gray-600'
                }`}
              >
                <div className="flex justify-between items-start">
                  <div>
                    <p className="font-bold">#{orderDisplayNumber(order)}</p>
                    <p className="text-sm text-gray-300">{order.customer_name}</p>
                  </div>
                  <StatusBadge status={order.status} />
                </div>
                <div className="flex justify-between mt-2 text-sm">
                  <span className="text-gray-400">
                    <Clock className="w-3 h-3 inline mr-1" />
                    {new Date(order.created_at).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}
                  </span>
                  <span className="font-bold">R$ {order.total.toFixed(2)}</span>
                </div>
                {/* Reimprime a comanda direto, sem precisar abrir os detalhes. */}
                <button
                  onClick={(e) => { e.stopPropagation(); printOrder(order, { copies: 1 }); }}
                  className="mt-2 w-full flex items-center justify-center gap-1.5 bg-gray-800 hover:bg-gray-900 text-gray-200 text-xs font-medium py-1.5 rounded-md border border-gray-600 transition-colors"
                  title="Reimprimir comanda"
                >
                  <Printer className="w-3.5 h-3.5" />
                  Reimprimir
                </button>
              </div>
            ))}
            
            {inProgressOrders.length === 0 && (
              <div className="text-center text-gray-500 py-8">
                <Clock className="w-12 h-12 mx-auto mb-2 opacity-50" />
                <p>Nenhum pedido em andamento</p>
              </div>
            )}
          </div>
        </div>
      </main>
      )}

      {/* Settings Modal */}
      {showSettings && (
        <SettingsModal
          settings={settings}
          store={store!}
          fiscalPrintEnabled={fiscalPrintEnabled}
          printStations={printConfig.stations}
          onClose={() => setShowSettings(false)}
          onSave={setSettings}
          onLogout={() => setConfirmLogout(true)}
          onTestPrint={printTestReceipt}
          onTestStation={printStationTest}
          simplePrinter={printConfig.simplePrinter === true}
          onSetSimplePrinter={setSimplePrinterOption}
        />
      )}

      {/* "Com quem saiu?" — o "Saiu para Entrega" de um pedido de entrega, com a roteirização ligada no servidor. */}
      {courierAsk && (
        <CourierAskDialog
          ask={courierAsk}
          onChoose={(courier) => void chooseCourier(courierAsk, courier)}
          onAnswer={(answer) => {
            if (courierAsk.courier) void sendCourierRequest(courierAsk, courierAsk.courier, answer);
          }}
          onCancel={() => cancelCourierAsk(courierAsk)}
        />
      )}

      {/* Destravar impressora: confirma (apaga a fila do Windows), roda e diz o que fez. */}
      {showResetPrinter && (
        <ResetPrinterModal
          printerName={settings.selectedPrinter}
          onRun={resetPrinter}
          onClose={() => setShowResetPrinter(false)}
        />
      )}

      {/* Confirmação da saída — POR CIMA do modal de configurações, que também tem o botão. */}
      {confirmLogout && (
        <LogoutConfirmModal
          storeName={store?.name ?? ''}
          aiWillStop={aiGateMode === 'enforce'}
          onCancel={() => setConfirmLogout(false)}
          onConfirm={() => {
            setConfirmLogout(false);
            void handleLogout();
          }}
        />
      )}

      {alreadyOpenNotice && <AlreadyOpenNotice onClose={() => setAlreadyOpenNotice(false)} />}
    </div>
  );
}

// Painel de status (modo atual do app: só recebe pedidos, imprime e toca o som).
// Sem gerência/visualização de pedidos — isso é feito no site do KyberFood.
/**
 * Confirmação de saída da conta.
 *
 * O botão "Sair da conta" fica logo abaixo do de configurações, não pedia nada e a saída é
 * irreversível na prática: ela apaga a credencial do relogin automático, então o app fica
 * na tela de login até alguém digitar a senha — e, sem login, NADA imprime.
 *
 * Foi assim que a Leley Sorvetes Tanabi ficou 2 dias sem comanda (05/09/2026, 17:27): um
 * clique, nenhum aviso, 9 pedidos entregues sem papel. Ninguém percebeu porque os pedidos
 * continuaram entrando normalmente pelo WhatsApp.
 *
 * O botão em destaque é o SEGURO ("Continuar conectado"): quem chegou aqui por engano sai
 * pelo caminho de menor resistência.
 */
/** A janela "Com quem saiu?" aberta: o pedido, os entregadores e, na pergunta "as anteriores", as paradas. */
interface CourierAsk {
  orderId: string;
  orderNumber: string;
  phase: 'choose' | 'decide';
  sending: boolean;
  couriers: CourierOption[];
  courier: CourierOption | null;
  pending: PendingStop[];
  changed: boolean;
}

function CourierAskDialog({
  ask,
  onChoose,
  onAnswer,
  onCancel,
}: {
  ask: CourierAsk;
  onChoose: (courier: CourierOption | null) => void;
  onAnswer: (answer: PreviousAnswer) => void;
  onCancel: () => void;
}) {
  const busy = ask.sending;
  return (
    <div className="fixed inset-0 bg-black/70 flex items-center justify-center z-[60] p-4">
      <div role="dialog" aria-modal="true" aria-label={COURIER_TEXTS.title} className="bg-gray-800 rounded-xl p-6 max-w-md w-full space-y-4 max-h-[90vh] overflow-y-auto">
        <div>
          <h2 className="text-xl font-bold">{COURIER_TEXTS.title}</h2>
          <p className="text-gray-400 text-sm">Pedido #{ask.orderNumber}</p>
        </div>

        {ask.phase === 'decide' ? (
          <div className="space-y-3">
            <p className="text-amber-100">{previousStopsQuestion(ask.courier?.name ?? '', ask.pending, ask.changed)}</p>
            {ask.pending.length > 0 && (
              <button
                disabled={busy}
                onClick={() => onAnswer({ decision: 'delivered', stopIds: ask.pending.map((p) => p.stopId) })}
                className="w-full bg-green-600 hover:bg-green-700 disabled:opacity-50 py-4 rounded-lg text-lg font-semibold"
              >
                {COURIER_TEXTS.deliveredAll}
              </button>
            )}
            <button
              disabled={busy}
              onClick={() => onAnswer({ decision: 'join' })}
              className="w-full bg-gray-700 hover:bg-gray-600 disabled:opacity-50 py-4 rounded-lg text-lg"
            >
              {COURIER_TEXTS.join}
            </button>
          </div>
        ) : (
          <div className="space-y-2">
            {ask.couriers.length === 0 ? (
              <p className="text-amber-300 text-sm">{COURIER_TEXTS.empty}</p>
            ) : (
              ask.couriers.map((c) => (
                <button
                  key={c.id}
                  disabled={busy}
                  onClick={() => onChoose(c)}
                  className="w-full bg-blue-700 hover:bg-blue-800 disabled:opacity-50 py-4 px-4 rounded-lg flex items-center justify-between text-left"
                >
                  <span className="text-lg font-semibold">{c.name}</span>
                  {c.onStreet && <span className="text-sm text-amber-200">na rua</span>}
                </button>
              ))
            )}
            <button
              disabled={busy}
              onClick={() => onChoose(null)}
              className="w-full bg-gray-700 hover:bg-gray-600 disabled:opacity-50 py-3 rounded-lg"
            >
              {COURIER_TEXTS.noCourier}
            </button>
          </div>
        )}

        {busy && <p className="text-sm text-gray-400">Enviando...</p>}
        <button disabled={busy} onClick={onCancel} className="w-full text-gray-400 hover:text-gray-200 disabled:opacity-50 py-2 text-sm">
          {COURIER_TEXTS.cancel}
        </button>
      </div>
    </div>
  );
}

function LogoutConfirmModal({
  storeName,
  aiWillStop,
  onCancel,
  onConfirm,
}: {
  storeName: string;
  aiWillStop: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <div className="fixed inset-0 bg-black/70 flex items-center justify-center z-[60] p-4">
      {/* Mesmo teto de altura do modal de Configurações: sem ele, numa janela baixa o aviso
          estoura a tela e o botão SEGURO ("Continuar conectado") fica fora do alcance —
          justamente nesta janela, em que o clique errado deixa a loja sem comanda. */}
      <div className="bg-gray-800 rounded-2xl border border-gray-700 max-w-md w-full p-6 max-h-[90vh] overflow-y-auto">
        <div className="flex items-start gap-3 mb-4">
          <div className="w-10 h-10 rounded-full bg-red-600/20 flex items-center justify-center shrink-0">
            <LogOut className="w-5 h-5 text-red-400" />
          </div>
          <div>
            <h3 className="text-lg font-bold">Sair da conta?</h3>
            <p className="text-gray-400 text-sm">{storeName}</p>
          </div>
        </div>

        <div className="rounded-lg bg-red-900/30 border border-red-500/50 px-4 py-3 mb-4">
          <p className="text-red-200 font-bold text-sm mb-1">
            As comandas vão PARAR de imprimir neste computador.
          </p>
          <p className="text-red-100/80 text-sm">
            Os pedidos continuam chegando pelo WhatsApp normalmente, mas nenhum sai no papel
            até alguém entrar de novo aqui.
            {aiWillStop && ' A atendente também deixa de responder os clientes.'}
          </p>
        </div>

        <p className="text-gray-400 text-sm mb-6">
          Para só tirar a janela da frente, feche no <span className="text-gray-200 font-medium">X</span>:
          o app continua trabalhando na barra do relógio e não precisa sair da conta.
        </p>

        <div className="flex flex-col gap-2">
          <button
            onClick={onCancel}
            className="w-full bg-orange-600 hover:bg-orange-700 text-white font-bold py-2.5 rounded-lg"
          >
            Continuar conectado
          </button>
          <button
            onClick={onConfirm}
            className="w-full text-red-300 hover:text-red-200 border border-red-500/40 hover:border-red-500 py-2.5 rounded-lg text-sm"
          >
            Sair mesmo assim
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * "O KyberFood já estava aberto." Aparece quando alguém clica no atalho pela segunda vez:
 * o Rust mata o processo novo e traz ESTA janela para a frente, e sem uma palavra na tela
 * a janela pareceria ter aparecido do nada — a pessoa clicaria no atalho mais uma vez.
 */
function AlreadyOpenNotice({ onClose }: { onClose: () => void }) {
  return (
    <div className="fixed top-4 left-1/2 -translate-x-1/2 z-[70] max-w-md w-[calc(100%-2rem)]">
      <div className="bg-gray-800 border border-orange-500/60 rounded-xl shadow-xl px-4 py-3 flex items-start gap-3">
        <CheckCircle2 className="w-5 h-5 text-orange-400 shrink-0 mt-0.5" />
        <div className="text-sm">
          <p className="font-bold text-gray-100">O KyberFood já está aberto</p>
          <p className="text-gray-400">
            É esta janela aqui — não precisa abrir de novo. Ele fica sempre ligado na barra do
            relógio, ao lado do horário.
          </p>
        </div>
        <button
          onClick={onClose}
          className="p-1 hover:bg-gray-700 rounded-full shrink-0"
          title="Fechar aviso"
        >
          <X className="w-4 h-4" />
        </button>
      </div>
    </div>
  );
}

// Login Screen Component
/** Aviso de data/hora do computador errada — o MESMO texto do painel (`clock-skew.ts`). */
function ClockSkewWarning({ notice }: { notice: ClockSkewNotice }) {
  return (
    <div
      role="alert"
      className="bg-red-900/60 border border-red-500 text-red-100 p-3 rounded-lg text-sm text-left max-w-md space-y-1"
    >
      <p className="font-bold flex items-center gap-2">
        <Clock className="w-4 h-4 shrink-0" />
        {notice.title}
      </p>
      <p>{notice.detail}</p>
      <p>{notice.howToFix}</p>
    </div>
  );
}

function LoginScreen({
  onLogin,
  error,
  clockNotice,
}: {
  onLogin: (email: string, password: string) => void;
  error: string | null;
  clockNotice: ClockSkewNotice | null;
}) {
  // Abre com o último login já digitado: quem saiu (ou perdeu a sessão) volta clicando
  // UMA vez em Entrar. O inicializador é preguiçoso — ler o localStorage a cada render
  // seria trabalho repetido e, pior, sobrescreveria o que o lojista estivesse digitando.
  const [prefill] = useState(loadLoginPrefill);
  const [email, setEmail] = useState(() => prefill?.email ?? '');
  const [password, setPassword] = useState(() => prefill?.password ?? '');

  return (
    <div className="min-h-screen bg-gray-900 flex items-center justify-center p-4">
      <div className="bg-gray-800 p-6 sm:p-8 rounded-xl w-full max-w-sm">
        <h1 className="text-2xl font-bold text-center mb-6 text-orange-500">KyberFood Impressora</h1>

        {clockNotice && (
          <div className="mb-4">
            <ClockSkewWarning notice={clockNotice} />
          </div>
        )}
        
        {error && (
          <div className="bg-red-900/50 border border-red-500 text-red-200 p-3 rounded-lg mb-4 break-words">
            {error}
          </div>
        )}
        
        <div className="space-y-4">
          <div>
            <label className="block text-sm text-gray-400 mb-1">Email</label>
            <input
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className="w-full bg-gray-700 border border-gray-600 rounded-lg px-4 py-2 text-white focus:border-orange-500 focus:outline-none"
            />
          </div>
          
          <div>
            <label className="block text-sm text-gray-400 mb-1">Senha</label>
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="w-full bg-gray-700 border border-gray-600 rounded-lg px-4 py-2 text-white focus:border-orange-500 focus:outline-none"
            />
          </div>
          
          <button
            onClick={() => onLogin(email, password)}
            className="w-full bg-orange-600 hover:bg-orange-700 text-white font-bold py-2 rounded-lg transition-colors"
          >
            Entrar
          </button>
        </div>
      </div>
    </div>
  );
}

// Order Card Component
// Order Details Component
function OrderDetails({
  order,
  averageTimes = null,
  timezone = null,
  onPrint,
  onUpdateStatus,
  courierFetching = false,
}: {
  order: Order;
  /** Tempos médios da loja: a PREVISÃO DE ENTREGA da tela é a mesma da comanda. */
  averageTimes?: ReceiptAverageTimes | null;
  timezone?: string | null;
  onPrint: () => void;
  onUpdateStatus: (status: string) => void;
  // A lista de entregadores deste pedido está sendo buscada: o botão "Saiu para Entrega" espera.
  courierFetching?: boolean;
}) {
  return (
    <div className="p-6">
      <div className="flex justify-between items-start mb-6">
        <div>
          <h2 className="text-2xl font-bold">Pedido #{orderDisplayNumber(order)}</h2>
          <p className="text-gray-400">
            {new Date(order.created_at).toLocaleString('pt-BR')}
          </p>
        </div>
        <StatusBadge status={order.status} large />
      </div>

      {/* ACRÉSCIMO de um pedido já impresso: a mesma faixa da comanda, antes de tudo. */}
      {orderAddonOriginalNumber(order) && (
        <div className="rounded-lg p-3 mb-4 text-center font-extrabold tracking-wide bg-fuchsia-700 text-white">
          <div className="text-2xl">{ORDER_ADDON_RECEIPT_TITLE} DO PEDIDO #{orderAddonOriginalNumber(order)}</div>
          <div className="text-sm font-bold">
            Grampear no pedido #{orderAddonOriginalNumber(order)} · só estes itens são novos
          </div>
        </div>
      )}

      {/* TIPO DO PEDIDO em destaque, como na comanda impressa: a equipe olha a tela e o
          papel, e nos dois o tipo precisa ser a primeira coisa que salta aos olhos. */}
      <div
        className={`rounded-lg p-3 mb-4 text-center text-xl font-bold tracking-wide ${
          orderTableName(order) ? 'bg-emerald-700 text-white' : isPickupOrder(order) ? 'bg-amber-600 text-white' : 'bg-blue-700 text-white'
        }`}
      >
        {/* Mesma regra da comanda (receiptOrderTypeLabel): pedido da mesa mostra a mesa. */}
        {orderTableName(order) ? orderTableName(order).toUpperCase() : isPickupOrder(order) ? 'RETIRADA NO BALCÃO' : 'ENTREGA'}
      </div>

      {/* PREVISÃO DE ENTREGA, a mesma linha da comanda (receiptDeliveryForecastText). */}
      {receiptDeliveryForecastText(order, averageTimes, timezone) && (
        <div className="rounded-lg p-3 mb-4 text-center text-lg font-bold tracking-wide bg-gray-700 text-white">
          {receiptDeliveryForecastText(order, averageTimes, timezone)}
        </div>
      )}

      {/* HORA MARCADA em destaque, como na comanda: o pedido agendado não pode ser produzido
          na hora por engano. */}
      {order.scheduled_at && (
        <div className="rounded-lg p-3 mb-4 text-center text-2xl font-extrabold tracking-wide bg-red-600 text-white">
          HORA MARCADA: {formatOrderDateTime(order.scheduled_at)}
        </div>
      )}
      
      {/* Customer Info */}
      <div className="bg-gray-800 rounded-lg p-4 mb-4">
        <h3 className="font-bold mb-3 flex items-center gap-2">
          <User className="w-4 h-4" />
          Cliente
        </h3>
        <div className="grid grid-cols-2 gap-4 text-sm">
          <div>
            <p className="text-gray-400">Nome</p>
            <p className="font-medium">{order.customer_name}</p>
          </div>
          <div>
            <p className="text-gray-400">Telefone</p>
            <p className="font-medium">{order.customer_phone}</p>
          </div>
        </div>
      </div>
      
      {/* Endereço só na ENTREGA: em pedido de retirada ele é o da PRÓPRIA LOJA. */}
      {!isPickupOrder(order) && (
        <div className="bg-gray-800 rounded-lg p-4 mb-4">
          <h3 className="font-bold mb-3 flex items-center gap-2">
            <MapPin className="w-4 h-4" />
            Endereço de Entrega
          </h3>
          <p>{order.delivery_address}</p>
          <p className="text-gray-400 text-sm">{order.delivery_neighborhood}</p>
        </div>
      )}
      
      {/* Items */}
      <div className="bg-gray-800 rounded-lg p-4 mb-4">
        <h3 className="font-bold mb-3 flex items-center gap-2">
          <ShoppingCart className="w-4 h-4" />
          Itens
        </h3>
        <div className="space-y-3">
          {order.items?.map((item, index) => (
            <div key={index} className="flex justify-between items-start">
              <div>
                <p className="font-medium">{item.quantity}x {item.product_name}{receiptSizeLabel(item.size_name) ? ` (${receiptSizeLabel(item.size_name)})` : ''}</p>
                {/* Complementos pagos (borda, adicionais): a cozinha precisa vê-los.
                    Sabores de pizza ganham a fração correspondente (1/2, 1/3...). */}
                {(() => {
                  const flavorCount = countFlavors(item.complements);
                  const priceParts = splitItemAddonPrices({ complements: item.complements, quantity: item.quantity, subtotal: item.subtotal, isGift: item.is_gift });
                  return groupRepeatedComplements(item.complements).map(({ comp, indexes }) => {
                    const rawCompName = String(comp?.name || '').trim();
                    if (!rawCompName) return null;
                    const compName = `${complementReceiptLabelPrefix(comp)}${rawCompName}`;
                    const compPrice = sumRepeatedComplementPrice(indexes, (compIndex) => (priceParts ? (priceParts.addonTotals[compIndex] ?? 0) : (Number(comp?.price) || 0)));
                    return (
                      <p key={indexes[0]} className="text-sm text-gray-300">
                        {isFlavorComplement(comp) ? '- ' : `+ ${repeatedComplementPrefix(indexes.length)}`}{flavorFractionPrefix(comp, flavorCount)}{compName}{!isFlavorComplement(comp) && compPrice > 0 ? ` (${formatReceiptMoney(compPrice)})` : ''}
                      </p>
                    );
                  });
                })()}
                {/* Observação do item em destaque: é instrução de produção, não detalhe. */}
                {item.notes && (
                  <p className="text-base font-bold text-amber-300">&gt;&gt; OBS: {item.notes}</p>
                )}
              </div>
              <p className="text-green-400">{item.is_gift ? 'BRINDE' : formatReceiptMoney(splitItemAddonPrices({ complements: item.complements, quantity: item.quantity, subtotal: item.subtotal, isGift: item.is_gift })?.base ?? item.subtotal)}</p>
            </div>
          ))}
        </div>
        
        {/* OBSERVAÇÃO DO PEDIDO logo abaixo dos itens (antes ficava no fim da tela, depois
            do pagamento) e em destaque — mesma ordem da comanda impressa. */}
        {stripPickupOrderNote(order.notes) && (
          <div className="mt-4 rounded-lg border-2 border-amber-500 bg-amber-950/40 p-3">
            <p className="text-sm font-bold text-amber-400 mb-1">OBSERVAÇÃO DO PEDIDO</p>
            <p className="text-lg font-bold text-amber-200">{stripPickupOrderNote(order.notes)}</p>
          </div>
        )}

        <div className="border-t border-gray-700 mt-4 pt-4 space-y-2">
          <div className="flex justify-between text-sm">
            <span className="text-gray-400">Subtotal</span>
            <span>{formatReceiptMoney(order.subtotal)}</span>
          </div>
          <div className="flex justify-between text-sm">
            <span className="text-gray-400">Entrega</span>
            <span>{formatReceiptMoney(order.delivery_fee)}</span>
          </div>
          <div className="flex justify-between font-bold text-lg">
            <span>Total</span>
            <span className="text-green-400">{formatReceiptMoney(order.total)}</span>
          </div>
        </div>
      </div>
      
      {/* Payment */}
      <div className="bg-gray-800 rounded-lg p-4 mb-4">
        <h3 className="font-bold mb-3">Pagamento</h3>
        <div className="flex justify-between items-center">
          <span className="uppercase">{formatOrderPayments(order)}</span>
          <span className={`px-2 py-1 rounded text-sm ${
            isReceiptPaymentPaid(order)
              ? 'bg-green-900 text-green-300' 
              : 'bg-yellow-900 text-yellow-300'
          }`}>
            {isReceiptPaymentPaid(order) ? 'Pago ✓' : 'Pendente'}
          </span>
        </div>
        {/* Troco a devolver: quem olha o pedido na tela precisa do mesmo número que sai no
            papel — senão a conta continua sendo feita de cabeça. */}
        {(() => {
          const change = resolveOrderChange(order);
          if (!change) return null;
          return (
            <div className="mt-3 rounded bg-orange-950 px-3 py-2 text-orange-200">
              <span className="font-bold">Levar de troco: {formatReceiptMoney(change.changeDue)}</span>
              <span className="ml-2 text-sm opacity-80">(cliente paga com {formatReceiptMoney(change.changeFor)})</span>
            </div>
          );
        })()}
        {/* PIX que pagou só uma parte: o mesmo "PIX pago / cobrar" que sai no papel. */}
        {(() => {
          const partial = receiptPartialPayment(order);
          if (!partial) return null;
          return (
            <div className="mt-3 rounded bg-orange-950 px-3 py-2 text-orange-200">
              <span>PIX pago: {formatReceiptMoney(partial.paid)}</span>
              <span className="ml-2 font-bold">Cobrar: {formatReceiptMoney(partial.due)}</span>
            </div>
          );
        })()}
      </div>
      
      {/* Actions */}
      <div className="flex gap-4">
        <button
          onClick={onPrint}
          className="flex-1 bg-gray-700 hover:bg-gray-600 py-3 rounded-lg flex items-center justify-center gap-2"
        >
          <Printer className="w-5 h-5" />
          Imprimir Comanda
        </button>
        
        {order.status === 'ai_attention' && (
          <>
            <button
              onClick={() => onUpdateStatus('confirmed')}
              className="flex-1 bg-green-600 hover:bg-green-700 py-3 rounded-lg flex items-center justify-center gap-2"
            >
              <Check className="w-5 h-5" />
              Aceitar
            </button>
            <button
              onClick={() => onUpdateStatus('cancelled')}
              className="bg-red-600 hover:bg-red-700 py-3 px-4 rounded-lg"
            >
              <X className="w-5 h-5" />
            </button>
          </>
        )}
        
        {order.status === 'confirmed' && (
          <button
            onClick={() => onUpdateStatus('preparing')}
            className="flex-1 bg-blue-600 hover:bg-blue-700 py-3 rounded-lg"
          >
            Iniciar Preparo
          </button>
        )}
        
        {order.status === 'preparing' && (
          <button
            onClick={() => onUpdateStatus('delivering')}
            disabled={courierFetching}
            className="flex-1 bg-purple-600 hover:bg-purple-700 disabled:opacity-60 disabled:cursor-wait py-3 rounded-lg"
          >
            {courierFetching ? 'Buscando entregadores...' : 'Saiu para Entrega'}
          </button>
        )}
        
        {order.status === 'delivering' && (
          <button
            onClick={() => onUpdateStatus('completed')}
            className="flex-1 bg-green-600 hover:bg-green-700 py-3 rounded-lg"
          >
            Entregue
          </button>
        )}
      </div>
    </div>
  );
}

// Settings Modal Component
// Valores do seletor de impressora de um setor que NÃO são impressora (nomes que nenhuma
// impressora do Windows tem).
const STATION_PRINTER_UNSET = '__kyberfood_sem_escolha__';
const STATION_PRINTER_OFF = '__kyberfood_nao_imprimir__';

function SettingsModal({
  settings,
  store,
  fiscalPrintEnabled,
  onClose,
  onSave,
  onLogout,
  onTestPrint,
  printStations,
  onTestStation,
  simplePrinter,
  onSetSimplePrinter,
}: {
  settings: Settings;
  store: Store;
  /** A nota está ligada na loja: só então a opção do cupom fiscal aparece. */
  fiscalPrintEnabled: boolean;
  onClose: () => void;
  onSave: (settings: Settings) => void;
  onLogout: () => void;
  /** Imprime a comanda de TESTE e devolve o que mostrar na tela. Ver `printTestReceipt`. */
  onTestPrint: (printerName: string) => Promise<{ ok: boolean; message: string }>;
  /** Impressoras por setor cadastradas no painel. Vazio = a seção nem aparece. */
  printStations: PrintStation[];
  /** Imprime o teste de UMA impressora de setor. Ver `printStationTest`. */
  onTestStation: (station: PrintStation, printerName: string) => Promise<{ ok: boolean; message: string }>;
  /** A opção "Impressora simples" da loja está ligada? Ver `setSimplePrinterOption`. */
  simplePrinter: boolean;
  /** Liga/desliga a impressora simples NO SERVIDOR e devolve o que mostrar na tela. */
  onSetSimplePrinter: (simple: boolean) => Promise<{ ok: boolean; message: string }>;
}) {
  const [localSettings, setLocalSettings] = useState(settings);
  // A chave "Impressora simples" grava na hora (é da loja, não deste formulário).
  const [savingSimple, setSavingSimple] = useState(false);
  const [simpleResult, setSimpleResult] = useState<{ ok: boolean; message: string } | null>(null);
  const toggleSimplePrinter = async () => {
    if (savingSimple) return;
    setSavingSimple(true);
    setSimpleResult(null);
    try {
      setSimpleResult(await onSetSimplePrinter(!simplePrinter));
    } finally {
      setSavingSimple(false);
    }
  };
  const [systemPrinters, setSystemPrinters] = useState<{name: string, is_default: boolean}[]>([]);
  const [loadingPrinters, setLoadingPrinters] = useState(false);
  // Estado do TESTE, separado do carregamento da lista de impressoras. Eram um só: o botão
  // era um ícone de recarregar que girava enquanto a LISTA carregava, então clicar em
  // "testar" não mudava nada na tela e o giro parecia ser da impressão — daí a queixa de que
  // ele "fica rodando" sem dizer nada. Aqui cada coisa tem o seu.
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);

  const fetchPrinters = useCallback(async () => {
    setLoadingPrinters(true);
    try {
      const printers = await invoke('get_printers') as any[];
      setSystemPrinters(printers);
      // Escolha do lojista SEMPRE vence: só cai na padrão do Windows quando a que está
      // selecionada não existe mais (ou não há nenhuma). Sem isso, o botão de atualizar a
      // lista trocaria a impressora que ele acabou de escolher.
      setLocalSettings(prev => {
        if (printers.some(p => p.name === prev.selectedPrinter)) return prev;
        const def = printers.find(p => p.is_default) || printers[0];
        return def ? { ...prev, selectedPrinter: def.name } : prev;
      });
    } catch (err) {
      console.error('Error fetching printers:', err);
    } finally {
      setLoadingPrinters(false);
    }
  }, []);

  useEffect(() => { void fetchPrinters(); }, [fetchPrinters]);

  // IMPRESSORAS POR SETOR: o teste de cada uma tem o próprio estado (qual está imprimindo e o
  // resultado de qual), separado do teste da impressora do caixa.
  const [testingStationId, setTestingStationId] = useState<string | null>(null);
  const [stationTestResult, setStationTestResult] = useState<{ stationId: string; ok: boolean; message: string } | null>(null);

  const setStationPrinter = (stationId: string, value: string) => {
    setLocalSettings((s) => {
      const next = { ...(s.stationPrinters || {}) };
      // "Sem escolha" APAGA a chave (o app volta a avisar); "não imprimir aqui" grava vazio.
      if (value === STATION_PRINTER_UNSET) delete next[stationId];
      else next[stationId] = value === STATION_PRINTER_OFF ? '' : value;
      return { ...s, stationPrinters: next };
    });
    setStationTestResult(null);
  };

  const handleStationTest = async (station: PrintStation) => {
    const choice = stationPrinterChoice(localSettings.stationPrinters, station.id);
    if (testingStationId || choice.state !== 'printer') return;
    setTestingStationId(station.id);
    setStationTestResult(null);
    try {
      // Como no teste do caixa: testar uma impressora É escolhê-la, e só ela é salva.
      onSave({ ...settings, stationPrinters: { ...(settings.stationPrinters || {}), [station.id]: choice.printerName } });
      const result = await onTestStation(station, choice.printerName);
      setStationTestResult({ stationId: station.id, ...result });
    } catch (err) {
      console.error('Erro no teste da impressora do setor:', err);
      setStationTestResult({ stationId: station.id, ok: false, message: 'Não consegui falar com a impressora. Tente de novo.' });
    } finally {
      setTestingStationId(null);
    }
  };

  const handleTestPrint = async () => {
    if (testing) return;
    setTesting(true);
    setTestResult(null);
    try {
      // SÓ A IMPRESSORA É SALVA, nunca `localSettings` inteiro: o modal tem um "Salvar
      // Alterações" próprio, e persistir som e auto-impressão por causa de um clique em
      // testar guardaria uma escolha que o lojista ainda estava fazendo — e que ele desfaria
      // fechando no X. Testar uma impressora É escolhê-la; o resto continua dele.
      onSave({ ...settings, selectedPrinter: localSettings.selectedPrinter });
      // A impressora também VIAJA explícita: `settingsRef` do App só é atualizado no render
      // seguinte ao `onSave`, então confiar nele aqui imprimiria na impressora anterior.
      setTestResult(await onTestPrint(localSettings.selectedPrinter));
    } catch (err) {
      console.error('Erro no teste de impressao:', err);
      setTestResult({ ok: false, message: 'Não consegui falar com a impressora. Tente de novo.' });
    } finally {
      setTesting(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
      {/* CABEÇALHO FIXO, CORPO ROLÁVEL, RODAPÉ FIXO. O painel não tinha teto de altura: numa
          janela baixa o conteúdo estourava a tela para CIMA e para BAIXO, e com o overlay
          centralizado não havia como rolar até ele — o "Salvar Alterações" ficava fora do
          alcance. ESPELHA o padrão de src/components/ui/Modal.tsx no web (max-h + flex-col +
          corpo com overflow-y-auto). Os botões ficam FORA da área que rola de propósito: são
          o que a pessoa veio clicar, e rolar atrás deles é o defeito que isto conserta. */}
      <div className="bg-gray-800 rounded-xl w-full max-w-xl max-h-[90vh] flex flex-col">
        <h2 className="text-xl font-bold px-6 pt-6 pb-4 shrink-0">Configurações</h2>

        <div className="space-y-6 flex-1 overflow-y-auto px-6 pb-6">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              {localSettings.soundEnabled ? (
                <Volume2 className="w-5 h-5" />
              ) : (
                <VolumeX className="w-5 h-5 text-gray-500" />
              )}
              <span>Som de Notificação</span>
            </div>
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={() => playNotificationSound()}
                className="text-xs px-2 py-1 rounded-md border border-gray-600 text-gray-200 hover:bg-gray-700 transition-colors"
                title="Tocar o alarme de novo pedido para conferir o volume"
              >
                Testar
              </button>
              <button
                onClick={() => setLocalSettings(s => ({ ...s, soundEnabled: !s.soundEnabled }))}
                className={`w-12 h-6 rounded-full transition-colors relative ${
                  localSettings.soundEnabled ? 'bg-orange-600' : 'bg-gray-600'
                }`}
              >
                <div className={`w-5 h-5 bg-white rounded-full transition-transform absolute top-0.5 ${
                  localSettings.soundEnabled ? 'translate-x-6' : 'translate-x-0.5'
                }`} />
              </button>
            </div>
          </div>
          
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Printer className="w-5 h-5" />
              <span>Auto-Imprimir Pedidos</span>
            </div>
            <button
              onClick={() => setLocalSettings(s => ({ ...s, autoPrint: !s.autoPrint }))}
              className={`w-12 h-6 rounded-full transition-colors relative ${
                localSettings.autoPrint ? 'bg-orange-600' : 'bg-gray-600'
              }`}
            >
              <div className={`w-5 h-5 bg-white rounded-full transition-transform absolute top-0.5 ${
                localSettings.autoPrint ? 'translate-x-6' : 'translate-x-0.5'
              }`} />
            </button>
          </div>

          {/* CUPOM FISCAL POR COMPUTADOR. Só aparece na loja com a nota ligada (loja sem nota não
              vê nada fiscal). NASCE SEM ESCOLHA: com dois PCs o cupom sairia no primeiro que pegasse,
              então o lojista escolhe aqui, PC a PC, e até escolher este não imprime. */}
          {fiscalPrintEnabled && (
            <div>
              <div className="flex items-center gap-2 mb-2">
                <Printer className="w-5 h-5" />
                <span>Imprimir cupom fiscal neste computador</span>
              </div>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setLocalSettings(s => ({ ...s, fiscalPrintHere: true }))}
                  className={`flex-1 py-2 rounded-lg border text-sm font-medium ${
                    localSettings.fiscalPrintHere === true ? 'bg-orange-600 border-orange-500 text-white' : 'bg-gray-700 border-gray-600 text-gray-200'
                  }`}
                >
                  Sim, imprime aqui
                </button>
                <button
                  type="button"
                  onClick={() => setLocalSettings(s => ({ ...s, fiscalPrintHere: false }))}
                  className={`flex-1 py-2 rounded-lg border text-sm font-medium ${
                    localSettings.fiscalPrintHere === false ? 'bg-orange-600 border-orange-500 text-white' : 'bg-gray-700 border-gray-600 text-gray-200'
                  }`}
                >
                  Não imprime aqui
                </button>
              </div>
              {localSettings.fiscalPrintHere === undefined && (
                <p className="text-xs text-amber-300 mt-2">{FISCAL_BLOCK_NOTICES.not_chosen}.</p>
              )}
              <p className="text-xs text-gray-400 mt-1">
                Se a loja tem mais de um computador, deixe ligado só no do caixa: o cupom sai uma
                vez só, no primeiro computador que pegar.
              </p>
            </div>
          )}

          <div className="border-t border-gray-700 pt-4">
            <label className="block text-sm text-gray-400 mb-2 font-medium">
              {printStations.length > 0 ? 'Impressora do Caixa (pedido completo)' : 'Impressora do Sistema'}
            </label>
            <div className="flex gap-2">
              <select
                value={localSettings.selectedPrinter}
                onChange={(e) => {
                  const selectedPrinter = e.target.value;
                  setLocalSettings(s => ({ ...s, selectedPrinter }));
                  // O resultado do teste é de UMA impressora: mantê-lo na tela depois da troca
                  // faria o lojista ler "funcionou" sobre a impressora que ele acabou de deixar.
                  setTestResult(null);
                }}
                className="flex-1 min-w-0 bg-gray-700 border border-gray-600 rounded-lg px-3 py-2 text-white focus:border-orange-500 focus:outline-none"
                disabled={loadingPrinters}
              >
                <option value="">Selecione uma impressora</option>
                {systemPrinters.map(p => (
                  <option key={p.name} value={p.name}>{p.name}{p.is_default ? ' (Padrão)' : ''}</option>
                ))}
              </select>
              {/* Atualizar a LISTA e TESTAR viraram dois controles. Eram um só — um ícone de
                  recarregar que girava enquanto a lista carregava —, e por isso clicar nele
                  não dizia nada e o giro parecia ser o da impressão. */}
              <button
                type="button"
                onClick={() => void fetchPrinters()}
                disabled={loadingPrinters}
                className="bg-gray-700 hover:bg-gray-600 p-2 rounded-lg border border-gray-600 disabled:opacity-50"
                title="Atualizar a lista de impressoras do Windows"
              >
                <RefreshCw className={`w-5 h-5 ${loadingPrinters ? 'animate-spin' : ''}`} />
              </button>
            </div>
            {systemPrinters.length === 0 && !loadingPrinters && (
              <p className="text-xs text-red-400 mt-1">Nenhuma impressora encontrada no Windows.</p>
            )}

            {/* O TESTE. Botão de largura inteira e com o que ele faz ESCRITO: o ícone sozinho
                não dizia que aquilo imprimia, e o lojista descobria clicando. */}
            <button
              type="button"
              onClick={handleTestPrint}
              disabled={testing || !localSettings.selectedPrinter}
              className="w-full mt-3 flex items-center justify-center gap-2 bg-orange-600 hover:bg-orange-500 disabled:bg-gray-700 disabled:text-gray-500 disabled:cursor-not-allowed text-white font-semibold px-4 py-2.5 rounded-lg transition-colors"
            >
              {testing ? (
                <>
                  <Loader2 className="w-5 h-5 animate-spin" />
                  Imprimindo a comanda de teste...
                </>
              ) : (
                <>
                  <Printer className="w-5 h-5" />
                  Imprimir comanda de teste
                </>
              )}
            </button>
            <p className="text-xs text-gray-400 mt-2">
              Sai um <span className="text-gray-300 font-medium">pedido de mentira</span> com produtos do
              seu cardápio e o QR Code no fim, para você conferir no papel se a comanda está do jeito que precisa.
              Ela vem marcada como <span className="text-gray-300 font-medium">TESTE</span> — não produza.
            </p>

            {/* O RESULTADO NA TELA é o que faltava: antes o clique não dizia se saiu papel,
                e sem impressora respondendo não havia nada a olhar além da bandeja. */}
            {testResult && (
              <div
                className={`mt-3 flex items-start gap-2 rounded-lg border px-3 py-2 text-sm ${
                  testResult.ok
                    ? 'border-green-600/50 bg-green-900/30 text-green-200'
                    : 'border-red-600/50 bg-red-900/30 text-red-200'
                }`}
              >
                {testResult.ok ? (
                  <CheckCircle2 className="w-5 h-5 flex-shrink-0 mt-0.5" />
                ) : (
                  <AlertTriangle className="w-5 h-5 flex-shrink-0 mt-0.5" />
                )}
                <span className="min-w-0 break-words">{testResult.message}</span>
              </div>
            )}

            {/* IMPRESSORA SIMPLES: nasce DESLIGADA (toda impressora aceita QR, negrito e linhas).
                Liga só quem viu o teste sair com sujeira no lugar do QR ou do negrito. */}
            <button
              type="button"
              onClick={() => void toggleSimplePrinter()}
              disabled={savingSimple}
              aria-pressed={simplePrinter}
              className="w-full mt-4 flex items-center justify-between gap-3 text-left disabled:opacity-60"
            >
              <span>
                <span className="block text-sm text-gray-200 font-medium">Impressora simples (não aceita QR Code, negrito e linhas)</span>
                <span className="block text-xs text-gray-400 mt-0.5">
                  {simplePrinter
                    ? 'Ligado: a comanda sai só em texto, sem QR Code, negrito, letra grande nem corte do papel.'
                    : 'Deixe desligado. Só ligue se a comanda de teste saiu com símbolos estranhos no lugar do QR Code ou do negrito.'}
                </span>
              </span>
              <span className={`w-11 h-6 rounded-full transition-colors relative shrink-0 ${simplePrinter ? 'bg-orange-600' : 'bg-gray-600'}`}>
                {savingSimple ? (
                  <Loader2 className="w-4 h-4 animate-spin absolute top-1 left-3.5 text-white" />
                ) : (
                  <span className={`w-5 h-5 bg-white rounded-full absolute top-0.5 transition-transform ${simplePrinter ? 'translate-x-5' : 'translate-x-0.5'}`} />
                )}
              </span>
            </button>
            {simpleResult && (
              <div
                className={`mt-2 flex items-start gap-2 rounded-lg border px-3 py-2 text-sm ${
                  simpleResult.ok
                    ? 'border-green-600/50 bg-green-900/30 text-green-200'
                    : 'border-red-600/50 bg-red-900/30 text-red-200'
                }`}
              >
                {simpleResult.ok ? (
                  <CheckCircle2 className="w-5 h-5 flex-shrink-0 mt-0.5" />
                ) : (
                  <AlertTriangle className="w-5 h-5 flex-shrink-0 mt-0.5" />
                )}
                <span className="min-w-0 break-words">{simpleResult.message}</span>
              </div>
            )}
          </div>

          {/* IMPRESSORAS POR SETOR: só aparece na loja que cadastrou alguma no painel. */}
          {printStations.length > 0 && (
            <div className="border-t border-gray-700 pt-4">
              <label className="block text-sm text-gray-400 mb-1 font-medium">Impressoras por setor</label>
              <p className="text-xs text-gray-400 mb-3">
                Diga qual impressora <span className="text-gray-300 font-medium">deste computador</span> é
                cada uma. A do Caixa, acima, continua imprimindo o pedido completo.
              </p>
              <div className="space-y-3">
                {printStations.map((station) => {
                  const choice = stationPrinterChoice(localSettings.stationPrinters, station.id);
                  const value = choice.state === 'printer'
                    ? choice.printerName
                    : choice.state === 'off' ? STATION_PRINTER_OFF : STATION_PRINTER_UNSET;
                  const missing = choice.state === 'printer' && !systemPrinters.some((p) => p.name === choice.printerName);
                  return (
                    <div key={station.id}>
                      <p className="text-sm text-gray-200 mb-1">
                        {station.name}{' '}
                        <span className="text-xs text-gray-400">
                          ({station.fullReceipt ? 'pedido completo' : 'só os itens dela'})
                        </span>
                      </p>
                      <div className="flex gap-2">
                        <select
                          value={value}
                          onChange={(e) => setStationPrinter(station.id, e.target.value)}
                          className="flex-1 min-w-0 bg-gray-700 border border-gray-600 rounded-lg px-3 py-2 text-white focus:border-orange-500 focus:outline-none"
                          disabled={loadingPrinters}
                        >
                          <option value={STATION_PRINTER_UNSET}>Escolha uma impressora</option>
                          <option value={STATION_PRINTER_OFF}>Não imprimir neste computador</option>
                          {missing && choice.state === 'printer' && (
                            <option value={choice.printerName}>{choice.printerName} (não encontrada)</option>
                          )}
                          {systemPrinters.map((p) => (
                            <option key={p.name} value={p.name}>{p.name}</option>
                          ))}
                        </select>
                        <button
                          type="button"
                          onClick={() => void handleStationTest(station)}
                          disabled={testingStationId !== null || choice.state !== 'printer'}
                          className="flex items-center gap-2 bg-orange-600 hover:bg-orange-500 disabled:bg-gray-700 disabled:text-gray-500 disabled:cursor-not-allowed text-white font-semibold px-3 py-2 rounded-lg"
                        >
                          {testingStationId === station.id ? <Loader2 className="w-4 h-4 animate-spin" /> : <Printer className="w-4 h-4" />}
                          Testar
                        </button>
                      </div>
                      {choice.state === 'unset' && (
                        <p className="text-xs text-amber-300 mt-1">Sem escolha: os itens saem só no pedido completo do caixa.</p>
                      )}
                      {missing && (
                        <p className="text-xs text-red-400 mt-1">Esta impressora não está mais no Windows. Escolha outra.</p>
                      )}
                      {stationTestResult && stationTestResult.stationId === station.id && (
                        <p className={`text-xs mt-1 ${stationTestResult.ok ? 'text-green-300' : 'text-red-300'}`}>
                          {stationTestResult.message}
                        </p>
                      )}
                    </div>
                  );
                })}
              </div>
              <p className="text-xs text-gray-400 mt-3">
                Se uma impressora de setor ficar sem responder, a via dela sai na do Caixa com um aviso.
                Os nomes e as categorias de cada uma são definidos no painel, em Integrações → Configurar impressão.
              </p>
            </div>
          )}

          <div className="border-t border-gray-700 pt-4">
            <p className="text-xs text-gray-400">
              O <span className="text-gray-300 font-medium">tamanho do papel</span>, a{' '}
              <span className="text-gray-300 font-medium">fonte</span> e{' '}
              <span className="text-gray-300 font-medium">quais informações</span> aparecem na comanda
              são definidos no painel KyberFood, em <span className="text-gray-300 font-medium">Integrações → Configurar impressão</span>.
            </p>
          </div>

          {/* Conta conectada + logout. O login é persistente: fechar/reabrir o app
              mantém a conta; o usuário só sai clicando aqui. Fica DENTRO da área que rola:
              a ação principal do modal é salvar, e o "Sair da conta" disputando o rodapé
              fixo com ela poria o botão mais destrutivo do app ao lado do mais usado. */}
          <div className="border-t border-gray-700 pt-4 flex items-center justify-between gap-3">
            <div className="text-sm min-w-0">
              <p className="text-gray-500 text-xs">Conta conectada</p>
              <p className="text-gray-200 font-medium truncate">{store.name}</p>
            </div>
            <button
              onClick={onLogout}
              className="flex shrink-0 items-center gap-2 text-sm text-red-300 hover:text-red-200 border border-red-500/40 hover:border-red-500 px-3 py-2 rounded-lg"
              title="Sair da conta"
            >
              <LogOut className="w-4 h-4" />
              Sair da conta
            </button>
          </div>
        </div>

        <div className="flex gap-3 px-6 py-4 border-t border-gray-700 shrink-0">
          <button
            onClick={onClose}
            className="flex-1 bg-gray-700 hover:bg-gray-600 py-2.5 rounded-lg font-medium"
          >
            Cancelar
          </button>
          <button
            onClick={() => { onSave(localSettings); onClose(); }}
            className="flex-1 bg-orange-600 hover:bg-orange-700 py-2.5 rounded-lg font-bold"
          >
            Salvar Alterações
          </button>
        </div>
      </div>
    </div>
  );
}

// Rótulo do TIPO do pedido, impresso EM DESTAQUE no topo da comanda.
// ESPELHA PICKUP_RECEIPT_LABEL / DELIVERY_RECEIPT_LABEL de src/lib/order-pickup.ts no web.
const PICKUP_RECEIPT_LABEL = '*** RETIRADA ***';
const DELIVERY_RECEIPT_LABEL = '*** ENTREGA ***';

// Marca de DESTAQUE de uma linha (negrito + altura dupla na térmica). Caractere de
// CONTROLE de propósito: `stripControlChars` roda ANTES de ela ser aplicada, então nada
// vindo do pedido (nome, observação do cliente) consegue forjar negrito.
// ESPELHA RECEIPT_EMPHASIS_PREFIX do web e EMPHASIS_PREFIX (0x02) do src-tauri/src/main.rs.
const RECEIPT_EMPHASIS_PREFIX = '\u0002';

// Marca de linha ENORME (negrito + LARGURA e altura dupla na térmica): só a HORA MARCADA.
// A linha já é montada com METADE das colunas, por isso a largura dupla não estoura o papel.
// ESPELHA RECEIPT_HUGE_PREFIX do web e HUGE_PREFIX (0x03) do src-tauri/src/main.rs.
const RECEIPT_HUGE_PREFIX = '\u0003';
// ESPELHA SCHEDULED_RECEIPT_LABEL de src/lib/desktop-print-config.ts.
const SCHEDULED_RECEIPT_LABEL = 'HORA MARCADA';
// ESPELHAM DELIVERY_FORECAST_RECEIPT_LABEL / PICKUP_FORECAST_RECEIPT_LABEL do web.
const DELIVERY_FORECAST_RECEIPT_LABEL = 'PREVISAO DE ENTREGA:';
const PICKUP_FORECAST_RECEIPT_LABEL = 'PREVISAO DE RETIRADA:';

// ESPELHAM os rótulos de mesmo nome em src/lib/desktop-print-config.ts.
const ORDER_NOTES_RECEIPT_LABEL = '*** OBSERVACAO DO PEDIDO ***';
const ITEM_NOTE_RECEIPT_PREFIX = '  >> OBS: ';

/** Uma linha da comanda. `emphasis` sai em negrito e altura dupla na impressora. */
interface ReceiptLine {
  text: string;
  emphasis?: boolean;
  huge?: boolean;
}

// ESPELHA GIFT_RECEIPT_LABEL de src/lib/order-gifts.ts no app web. Item de cortesia sai com
// este rótulo no lugar do preço: "R$ 0.00" na comanda a cozinha lê como erro de sistema.
const GIFT_RECEIPT_LABEL = '*** BRINDE ***';

// Retirada no balcão. ESPELHA isPickupOrder de src/lib/order-pickup.ts (projetos separados,
// não há import entre eles): flag explícita gravada na criação e, para os pedidos antigos,
// o rótulo no endereço (pedido manual) ou no início das observações (pedido da IA).
function isPickupOrder(order: Pick<Order, 'delivery_address' | 'notes' | 'metadata'>): boolean {
  const flag = String(order.metadata?.order_type || '').trim().toLowerCase();
  if (flag === 'pickup') return true;
  if (flag === 'delivery') return false;
  const pickupText = /^\s*retirada no balc[aã]o/i;
  return pickupText.test(String(order.delivery_address || '')) || pickupText.test(String(order.notes || ''));
}

// Observação do pedido SEM o marcador de retirada (o tipo já vai no topo da comanda).
// ESPELHA stripPickupOrderNote de src/lib/order-pickup.ts.
const PICKUP_ORDER_NOTE = 'RETIRADA NO BALCÃO (cliente retira na loja)';
function stripPickupOrderNote(notes?: string | null): string | null {
  if (!notes) return null;
  // Sem o marcador, a observação sai EXATAMENTE como veio (nem o ponto final muda).
  if (!String(notes).includes(PICKUP_ORDER_NOTE)) return String(notes).trim() || null;
  const cleaned = String(notes)
    .split(PICKUP_ORDER_NOTE).join('')
    .replace(/^[\s.,;:-]+|[\s.,;:-]+$/g, '')
    .trim();
  return cleaned || null;
}

// Nome da MESA do pedido feito no salão (QR Code ou garçom), ou ''. ESPELHA readOrderTable e
// tableDisplayName de src/lib/dining/tables.ts: "12" vira "Mesa 12"; "Varanda 3" fica.
function orderTableName(order: Pick<Order, 'metadata'>): string {
  const table = order.metadata?.table;
  if (!table || typeof table !== 'object') return '';
  const id = typeof table.id === 'string' ? table.id : '';
  const label = typeof table.label === 'string' ? table.label.replace(/\s+/g, ' ').trim().slice(0, 30).trim() : '';
  if (!id || !label) return '';
  return /^\d+[A-Za-z]?$/.test(label) ? `Mesa ${label}` : label;
}

// O TIPO do pedido no topo da comanda. Pedido da MESA sai com o nome da mesa: ele é gravado
// como retirada (consumo no local), e "RETIRADA" faria a cozinha embalar para viagem o prato
// que vai para a mesa. ESPELHA receiptOrderTypeLabel de src/lib/desktop-print-config.ts.
function receiptOrderTypeLabel(order: Pick<Order, 'delivery_address' | 'notes' | 'metadata'>): string {
  const tableName = orderTableName(order);
  if (tableName) return `*** ${tableName.toUpperCase()} ***`;
  return isPickupOrder(order) ? PICKUP_RECEIPT_LABEL : DELIVERY_RECEIPT_LABEL;
}

// PREVISÃO DE ENTREGA: hora da CONFIRMAÇÃO + tempo médio da loja (entrega ou retirada). Não sai
// com hora marcada, na mesa, sem `confirmed_at` ou sem tempo cadastrado. Nunca inventa hora.
// ESPELHA receiptDeliveryForecast de src/lib/desktop-print-config.ts.
function receiptDeliveryForecast(
  order: Pick<Order, 'confirmed_at' | 'scheduled_at' | 'delivery_address' | 'notes' | 'metadata'>,
  averageTimes: ReceiptAverageTimes | null | undefined,
): { label: string; at: Date } | null {
  if (order.scheduled_at) return null;
  if (orderTableName(order)) return null;
  const confirmedAt = typeof order.confirmed_at === 'string' && order.confirmed_at ? new Date(order.confirmed_at) : null;
  if (!confirmedAt || Number.isNaN(confirmedAt.getTime())) return null;
  const pickup = isPickupOrder(order);
  const minutes = pickup ? averageTimes?.pickupMinutes : averageTimes?.deliveryMinutes;
  if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes <= 0) return null;
  return {
    label: pickup ? PICKUP_FORECAST_RECEIPT_LABEL : DELIVERY_FORECAST_RECEIPT_LABEL,
    at: new Date(confirmedAt.getTime() + Math.round(minutes) * 60_000),
  };
}

// "HH:MM" no relógio da loja.
function formatOrderClock(date: Date, timezone?: string | null): string {
  try {
    return new Intl.DateTimeFormat('pt-BR', {
      timeZone: timezone || 'America/Sao_Paulo',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(date);
  } catch {
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  }
}

// "PREVISAO DE ENTREGA: 20:15" ou `null`. ESPELHA receiptDeliveryForecastText do web.
function receiptDeliveryForecastText(
  order: Pick<Order, 'confirmed_at' | 'scheduled_at' | 'delivery_address' | 'notes' | 'metadata'>,
  averageTimes: ReceiptAverageTimes | null | undefined,
  timezone?: string | null,
): string | null {
  const forecast = receiptDeliveryForecast(order, averageTimes);
  return forecast ? `${forecast.label} ${formatOrderClock(forecast.at, timezone)}` : null;
}

// ESPELHA src/lib/complement-receipt.ts no app web (projetos separados, não há import).
// O lojista decide no cadastro do grupo se o sabor sai como fração (`receiptFraction`) e o
// rótulo curto do grupo na comanda (`receiptLabel`, "1ª PIZZA: CALABRESA"). Sem marca, a
// regra de sempre: grupo com "sabor" no nome vira fração (1/2, 1/3...).
const RECEIPT_LABEL_MAX_LENGTH = 30;
function isFlavorComplement(comp?: { groupName?: string | null; receiptFraction?: boolean | null } | null): boolean {
  if (comp?.receiptFraction === true) return true;
  if (comp?.receiptFraction === false) return false;
  return String(comp?.groupName || '').toLowerCase().includes('sabor');
}
function complementReceiptLabelPrefix(comp?: { receiptLabel?: string | null } | null): string {
  const raw = typeof comp?.receiptLabel === 'string' ? comp.receiptLabel.replace(/\s+/g, ' ').trim() : '';
  const label = raw.slice(0, RECEIPT_LABEL_MAX_LENGTH).trim();
  return label ? `${label.toUpperCase()}: ` : '';
}

// PREÇO DO ITEM SEPARADO DO PREÇO DOS ADICIONAIS. ESPELHA splitItemAddonPrices de
// src/lib/order-item-price-parts.ts no app web (projetos separados, não há import entre eles).
// O subtotal do item já inclui a borda/extra; mostrar o valor CHEIO no produto e a borda
// logo abaixo fazia o lojista achar que a borda não tinha sido somada. Com a divisão, os
// números da direita somam o subtotal. `null` = desenha o jeito de sempre.
function splitItemAddonPrices(input: {
  complements?: Array<{ name?: string | null; price?: number | string | null; groupName?: string | null; group_name?: string | null; purpose?: string | null }> | null;
  quantity?: number | string | null;
  subtotal?: number | string | null;
  isGift?: boolean | null;
}): { base: number; addonTotals: Array<number | null> } | null {
  if (input.isGift === true) return null;
  const complements = Array.isArray(input.complements) ? input.complements : [];
  if (!complements.length) return null;
  if (input.subtotal === null || input.subtotal === undefined || input.subtotal === '') return null;
  const subtotal = Number(input.subtotal);
  const quantity = Number(input.quantity ?? 1);
  if (!Number.isFinite(subtotal) || !Number.isFinite(quantity) || quantity <= 0) return null;
  let addonCents = 0;
  const addonTotals = complements.map((comp) => {
    if (!comp || !String(comp.name ?? '').trim()) return null;
    const group = String(comp.groupName ?? comp.group_name ?? '').toLowerCase();
    if (group.includes('sabor') || comp.purpose === 'pizza_flavor') return null;
    const price = Number(comp.price);
    if (!Number.isFinite(price) || price <= 0) return null;
    const totalCents = Math.round(price * quantity * 100);
    addonCents += totalCents;
    return totalCents / 100;
  });
  if (addonCents <= 0) return null;
  const baseCents = Math.round(subtotal * 100) - addonCents;
  if (baseCents < 0) return null;
  return { base: baseCents / 100, addonTotals };
}

// ADICIONAIS REPETIDOS VIRAM UMA LINHA SÓ ("+ 20x CARNE"). ESPELHA groupRepeatedComplements,
// repeatedComplementPrefix e sumRepeatedComplementPrice de src/lib/complement-receipt.ts no app
// web. Junta só o que é IDÊNTICO na linha (rótulo, nome e preço), na ordem da 1ª aparição;
// sabor com fração nunca junta. Sem repetição, um grupo por complemento: comanda igual à de antes.
function groupRepeatedComplements<
  T extends { name?: string | null; price?: number | string | null; groupName?: string | null; receiptLabel?: string | null; receiptFraction?: boolean | null },
>(complements?: Array<T | null | undefined> | null): Array<{ comp: T; indexes: number[] }> {
  const runs: Array<{ comp: T; indexes: number[] }> = [];
  const byKey = new Map<string, { comp: T; indexes: number[] }>();
  (complements || []).forEach((comp, index) => {
    if (!comp) return;
    const name = String(comp.name || '').trim().toUpperCase();
    if (!name || isFlavorComplement(comp)) {
      runs.push({ comp, indexes: [index] });
      return;
    }
    const key = JSON.stringify([complementReceiptLabelPrefix(comp), name, Number(comp.price) || 0]);
    const known = byKey.get(key);
    if (known) {
      known.indexes.push(index);
      return;
    }
    const run = { comp, indexes: [index] };
    byKey.set(key, run);
    runs.push(run);
  });
  return runs;
}

function repeatedComplementPrefix(count: number): string {
  return count > 1 ? `${count}x ` : '';
}

function sumRepeatedComplementPrice(indexes: number[], priceOf: (index: number) => number): number {
  return indexes.reduce((cents, index) => cents + Math.round((Number(priceOf(index)) || 0) * 100), 0) / 100;
}

// Conta quantos sabores o item tem, para calcular a fração (1/N) de cada um.
function countFlavors(complements?: Array<{ groupName?: string | null; receiptFraction?: boolean | null }> | null): number {
  return (complements || []).filter(isFlavorComplement).length;
}

// Prefixo de fração de um sabor quando a pizza tem 2+ sabores (ex.: "1/2 ").
function flavorFractionPrefix(comp: { groupName?: string | null; receiptFraction?: boolean | null }, flavorCount: number): string {
  return flavorCount >= 2 && isFlavorComplement(comp) ? `1/${flavorCount} ` : '';
}

// Troca caracteres de controle por espaço. ESPELHA stripControlChars de
// src/lib/sanitize-text.ts no app web (projetos separados, não há import entre eles).
// Comparação numérica de propósito: escrever esses caracteres numa classe de regex
// deixaria bytes de controle literais no código-fonte.
function stripControlChars(value: unknown): string {
  const text = String(value ?? '');
  let out = '';
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    const isControl = code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;
    out += isControl ? ' ' : ch;
  }
  return out;
}

// Marca de CONTINUAÇÃO de uma linha quebrada — TRAVA ANTI-FORJA, não estética: com recuo só
// de espaços, um texto do PEDIDO calibrado no comprimento certo solta `   STATUS: PAGO` como
// se fosse linha do sistema. ESPELHA RECEIPT_CONTINUATION_PREFIX de
// src/lib/desktop-print-config.ts (projetos separados, não há import entre eles).
const RECEIPT_CONTINUATION_PREFIX = '  > ';

// Quebra um texto em linhas que cabem no papel.
// ESPELHA wrapText de src/lib/desktop-print-config.ts.
function wrapText(text: string, width: number, firstPrefix = '', contPrefix = firstPrefix): string[] {
  const words = String(text).trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];

  const out: string[] = [];
  let prefix = firstPrefix;
  let current = '';
  const empurra = () => {
    out.push(prefix + current);
    prefix = contPrefix;
    current = '';
  };
  for (const word of words) {
    let resto = word;
    if (current && (prefix + current + ' ' + resto).length > width) empurra();
    // Palavra que sozinha não cabe é partida na força: sem isso ela estoura a coluna, e no
    // texto CENTRALIZADO seria pior — `center` CORTA o que passa da largura.
    while (!current && (prefix + resto).length > width && width - prefix.length > 1) {
      const cabe = width - prefix.length;
      out.push(prefix + resto.slice(0, cabe));
      prefix = contPrefix;
      resto = resto.slice(cabe);
    }
    current = current ? `${current} ${resto}` : resto;
  }
  if (current) out.push(prefix + current);
  return out;
}

// Um BLOCO do documento da comanda. O documento é montado uma vez (buildReceiptLayout) e
// serve aos dois modos: o TEXTO o achata em linhas de largura fixa (layoutToLines) e o
// GRÁFICO o manda ao Rust, que o desenha como imagem (src-tauri/src/receipt_raster.rs).
// ESPELHA ReceiptBlock de src/lib/desktop-print-config.ts e Block do receipt_raster.rs.
type ReceiptBlock =
  // TODO texto é quebrado no modo TEXTO, como o modo GRÁFICO sempre fez (o Rust quebra tudo e
  // nem conhece a flag `wrap` que existia aqui). Quem impede um nome/endereço/observação
  // forjado de virar uma linha "STATUS: PAGO" é RECEIPT_CONTINUATION_PREFIX, não a ausência
  // de quebra — ver sanitize-text.test.ts no monorepo.
  | { kind: 'text'; text: string; align?: 'left' | 'center' | 'right'; strong?: boolean; big?: boolean; huge?: boolean; indent?: number }
  | { kind: 'row'; left: string; right: string; strong?: boolean; indent?: number }
  | { kind: 'rule'; double?: boolean }
  | { kind: 'space' }
  // QR do entregador (só no FIM da comanda do caixa): a MATRIZ pronta, como o Block::Qr do Rust.
  // No modo TEXTO não vira linha: sai como imagem pelo comando `print_receipt_with_qr`.
  // `large` = módulo de até 8 pontos (25 mm), o tamanho do QR do entregador.
  | { kind: 'qr'; modules: string[]; align?: 'left' | 'center' | 'right'; large?: boolean };

const INDENT_TEXT = '  ';

// Achata o documento em linhas de largura fixa — o formato do modo TEXTO, o mesmo que a
// comanda sempre teve. O `space` NÃO vira linha em branco (cada linha é bobina gasta).
// ESPELHA layoutToLines de src/lib/desktop-print-config.ts.
// MODO SIMPLES (impressora sem ESC/POS, `./printer-driver.ts`): a linha ENORME não tem largura
// dupla, então sai centralizada na largura INTEIRA, em destaque comum (a marca vira texto puro).
function textOnlyBlock(block: ReceiptBlock): ReceiptBlock {
  if (block.kind !== 'text' || !block.huge) return block;
  return { ...block, huge: false, strong: true, align: 'center' };
}

// `textOnly` = modo simples (ver `textOnlyBlock`). Ausente = o de sempre, byte a byte.
function layoutToLines(blocks: ReceiptBlock[], width: number, textOnly = false): ReceiptLine[] {
  const rule = (char: string) => char.repeat(width);
  const center = (text: string) => {
    const t = text.slice(0, width);
    const spaces = Math.max(0, Math.floor((width - t.length) / 2));
    return ' '.repeat(spaces) + t;
  };
  const rightAlign = (text: string) => ' '.repeat(Math.max(0, width - text.length)) + text;

  const lines: ReceiptLine[] = [];
  for (const original of blocks) {
    const block = textOnly ? textOnlyBlock(original) : original;
    switch (block.kind) {
      case 'rule':
        lines.push({ text: rule(block.double ? '=' : '-') });
        break;
      case 'space':
        break;
      // O QR não é texto: quem o desenha é o Rust.
      case 'qr':
        break;
      case 'text': {
        if (block.huge) {
          // Largura dupla: quebra e centraliza em METADE das colunas.
          const half = Math.max(1, Math.floor(width / 2));
          const wrapped = wrapText(block.text, half, '', '');
          if (wrapped.length === 0) wrapped.push('');
          for (const raw of wrapped) {
            const t = raw.trim().slice(0, half);
            const spaces = Math.max(0, Math.floor((half - t.length) / 2));
            lines.push({ text: ' '.repeat(spaces) + t, emphasis: true, huge: true });
          }
          break;
        }
        const emphasis = Boolean(block.strong || block.big);
        const prefix = INDENT_TEXT.repeat(block.indent || 0);
        // A MARCA SÓ VALE NO ALINHAMENTO À ESQUERDA, e é onde ela protege: título centralizado
        // vem do CADASTRO DA LOJA (nome, endereço, rodapé), não do pedido — ali não há forja a
        // impedir, e um "> " no meio de um nome centralizado só suja o cabeçalho. Mesma regra do
        // raster, que só aplica o recuo de continuação quando `align == Left`.
        const contPrefix = !block.align || block.align === 'left' ? prefix + RECEIPT_CONTINUATION_PREFIX : prefix;
        const wrapped = wrapText(block.text, width, prefix, contPrefix);
        if (wrapped.length === 0) wrapped.push('');
        for (const raw of wrapped) {
          const text = block.align === 'center' ? center(raw.trim()) : block.align === 'right' ? rightAlign(raw.trim()) : raw;
          lines.push(emphasis ? { text, emphasis: true } : { text });
        }
        break;
      }
      case 'row': {
        const emphasis = Boolean(block.strong);
        const prefix = INDENT_TEXT.repeat(block.indent || 0);
        const left = prefix + block.left;
        const right = block.right;
        const mark = (text: string): ReceiptLine => (emphasis ? { text, emphasis: true } : { text });
        if (left.length + right.length + 1 <= width) {
          lines.push(mark(`${left}${' '.repeat(width - left.length - right.length)}${right}`));
        } else {
          wrapText(block.left, width, prefix, prefix + RECEIPT_CONTINUATION_PREFIX).forEach((l) => lines.push(mark(l)));
          lines.push(mark(rightAlign(right)));
        }
        break;
      }
    }
  }
  return lines;
}

// Monta o DOCUMENTO da comanda (blocos). ESPELHA buildReceiptLayout de
// src/lib/desktop-print-config.ts do app web, para que a pré-visualização mostrada no
// painel seja fiel à impressão real.
//
// O que sai e o que NÃO sai vem de duas rodadas com lojistas, foto da comanda em mãos:
// Q Sabor (22/08/2026) — TIPO do pedido em cima e OBSERVAÇÃO logo abaixo dos itens;
// Disk Pizzaiolo (04/09/2026) — cai a descrição do tamanho ("35cm, 8 fatias"), cai o
// preço repetido no sabor, produto e sabor em MAIÚSCULAS, dinheiro com vírgula, telefone
// formatado. Pagamento, troco, desconto e entrega ficaram como estavam.
// A comanda deste pedido leva o QR do entregador? Só com a chave ligada E pedido de ENTREGA (o
// tipo é o do marcador do topo: retirada, mesa e salão não levam). ESPELHA receiptHasDeliveryQr
// de src/lib/desktop-print-config.ts.
function receiptHasDeliveryQr(order: Pick<Order, 'delivery_address' | 'notes' | 'metadata'>, config: Pick<PrintConfig, 'deliveryQr'>): boolean {
  return config.deliveryQr === true && receiptOrderTypeLabel(order) === DELIVERY_RECEIPT_LABEL;
}

// A MATRIZ do QR do entregador desta comanda, ou `null` (sem QR: chave desligada, retirada/mesa,
// id que não dá código, ou o gerador não conseguiu). Montada AQUI, sem internet.
function receiptDeliveryQrModules(order: Order, config: PrintConfig): string[] | null {
  if (!receiptHasDeliveryQr(order, config)) return null;
  return deliveryQrModules(deliveryQrText(order.id));
}

// A COMANDA COMPLETA DO CAIXA: o corpo de sempre e, quando vale, o QR do entregador no FIM, com
// o número do pedido GRANDE (a saída quando o QR não lê). Chave desligada/ausente = o documento
// de sempre, byte a byte. VIA DE SETOR NUNCA LEVA (buildFullStationLayout usa o corpo).
// ESPELHA buildReceiptLayout de src/lib/desktop-print-config.ts.
function buildReceiptLayout(order: Order, store: Store, config: PrintConfig): ReceiptBlock[] {
  if (!receiptHasDeliveryQr(order, config)) return buildReceiptBodyLayout(order, store, config);
  const blocks = buildReceiptBodyLayout(order, store, { ...config, bigOrderNumber: true });
  const modules = receiptDeliveryQrModules(order, config);
  return modules ? [...blocks, { kind: 'qr', modules, align: 'center', large: true }] : blocks;
}

// O DOCUMENTO DA COMANDA sem o QR (o corpo de sempre). ESPELHA buildReceiptBodyLayout do web.
function buildReceiptBodyLayout(order: Order, store: Store, config: PrintConfig): ReceiptBlock[] {
  const blocks: ReceiptBlock[] = [];
  const text = (block: Omit<Extract<ReceiptBlock, { kind: 'text' }>, 'kind'>) => blocks.push({ kind: 'text', ...block });
  const row = (block: Omit<Extract<ReceiptBlock, { kind: 'row' }>, 'kind'>) => blocks.push({ kind: 'row', ...block });
  const rule = (double = false) => blocks.push({ kind: 'rule', double });
  const space = () => blocks.push({ kind: 'space' });

  const pickup = isPickupOrder(order);
  const money = formatReceiptMoney;

  text({ text: store.name.toUpperCase(), align: 'center', strong: true });
  if (config.showStoreAddress && store.address) text({ text: store.address, align: 'center' });
  rule(true);
  // ACRÉSCIMO DE UM PEDIDO JÁ IMPRESSO: a faixa ENORME antes de tudo (print-stations.ts, a mesma
  // da via do setor). ESPELHA buildReceiptBodyLayout do web.
  const addonOf = orderAddonOriginalNumber(order);
  blocks.push(...orderAddonBlocks(addonOf));
  // TIPO DO PEDIDO, EM CIMA E EM DESTAQUE. Antes a retirada só aparecia no MEIO da ficha,
  // no lugar do endereço, e a entrega não aparecia em lugar nenhum.
  text({ text: receiptOrderTypeLabel(order), align: 'center', strong: true, big: true });
  // PREVISÃO DE ENTREGA (confirmação + tempo médio), colada no tipo do pedido. Sem os dados, nada.
  const forecast = receiptDeliveryForecastText(order, config.averageTimes, store.timezone);
  if (forecast) text({ text: forecast, align: 'center', strong: true, big: true });
  // HORA MARCADA, ENORME e logo abaixo do tipo do pedido (antes era uma linha de "agendado" no
  // corpo de sempre e a equipe não lia). ESPELHA buildReceiptLayout do web.
  if (order.scheduled_at) {
    rule(true);
    text({ text: SCHEDULED_RECEIPT_LABEL, align: 'center', strong: true, big: true, huge: true });
    text({ text: formatOrderDateTime(order.scheduled_at, store.timezone), align: 'center', strong: true, big: true, huge: true });
  }
  rule(true);
  const orderLabel = `PEDIDO #${orderDisplayNumber(order)}`;
  if (config.bigOrderNumber === true) {
    // NÚMERO EM LETRA GRANDE (opção da loja): sozinho na linha, do tamanho do tipo do pedido;
    // a data desce para a linha de baixo. Desligado, o bloco abaixo é o de sempre.
    text({ text: orderLabel, align: 'center', strong: true, big: true });
    if (config.showDateTime) text({ text: formatOrderDateTime(order.created_at, store.timezone), align: 'center' });
  } else if (config.showDateTime) row({ left: orderLabel, right: formatOrderDateTime(order.created_at, store.timezone), strong: true });
  else text({ text: orderLabel, strong: true });
  rule();
  text({ text: `CLIENTE: ${receiptCustomerName(order.customer_name)}` });
  if (config.showCustomerPhone && order.customer_phone) text({ text: `FONE: ${formatReceiptPhone(order.customer_phone)}` });
  // Retirada não imprime endereço: o endereço de um pedido de retirada é o da PRÓPRIA LOJA
  // e a comanda saía como se houvesse entrega a fazer. Quem diz o tipo é o marcador do topo,
  // que ignora showDeliveryAddress de propósito — é o TIPO do pedido, não o endereço.
  if (!pickup) {
    if (config.showDeliveryAddress && order.delivery_address) text({ text: `END: ${order.delivery_address}` });
    if (config.showDeliveryAddress && order.delivery_neighborhood) text({ text: `BAIRRO: ${order.delivery_neighborhood}` });
  }
  rule();
  text({ text: 'ITENS:' });

  (order.items || []).forEach((item, index) => {
    if (index > 0) space();
    const size = receiptSizeLabel(item.size_name);
    const itemLine = `${item.quantity}x ${String(item.product_name || '').toUpperCase()}${size ? ` (${size})` : ''}`;
    // CORTESIA sai com o rótulo, nunca com "R$ 0,00".
    // PREÇO SEPARADO: produto com o preço DELE e cada adicional com o seu (somam o subtotal).
    const priceParts = splitItemAddonPrices({ complements: item.complements, quantity: item.quantity, subtotal: item.subtotal, isGift: item.is_gift });
    row({ left: itemLine, right: item.is_gift ? GIFT_RECEIPT_LABEL : money(priceParts ? priceParts.base : item.subtotal), strong: true });
    // Sabor de pizza sai com a fração (1/2, 1/3...) e SEM preço — o valor já está no item.
    // Adicional pago (borda, extra) mantém o valor.
    const flavorCount = countFlavors(item.complements);
    // Adicional REPETIDO sai numa linha só ("+ 20x CARNE") com o valor somado.
    groupRepeatedComplements(item.complements).forEach(({ comp, indexes }) => {
      const rawCompName = String(comp?.name || '').trim().toUpperCase();
      if (!rawCompName) return;
      const compName = `${complementReceiptLabelPrefix(comp)}${rawCompName}`;
      const compPrice = sumRepeatedComplementPrice(indexes, (compIndex) => (priceParts ? (priceParts.addonTotals[compIndex] ?? 0) : (Number(comp?.price) || 0)));
      if (isFlavorComplement(comp)) {
        text({ text: `- ${flavorFractionPrefix(comp, flavorCount)}${compName}`, indent: 1 });
      } else if (compPrice > 0) {
        row({ left: `+ ${repeatedComplementPrefix(indexes.length)}${compName}`, right: money(compPrice), indent: 1 });
      } else {
        text({ text: `+ ${repeatedComplementPrefix(indexes.length)}${compName}`, indent: 1 });
      }
    });
    // Observação do ITEM em destaque, colada no produto a que pertence.
    if (config.showItemNotes && item.notes) text({ text: `${ITEM_NOTE_RECEIPT_PREFIX.trim()} ${item.notes}`, indent: 1, strong: true });
  });

  // OBSERVAÇÃO DO PEDIDO logo abaixo dos ITENS e em destaque: é instrução de PRODUÇÃO.
  const orderNotes = stripPickupOrderNote(order.notes);
  if (config.showOrderNotes && orderNotes) {
    rule();
    text({ text: ORDER_NOTES_RECEIPT_LABEL, strong: true });
    text({ text: orderNotes, strong: true });
  }

  rule();
  row({ left: 'Subtotal', right: money(order.subtotal) });
  row({ left: 'Entrega', right: money(order.delivery_fee) });
  if (order.discount_amount && order.discount_amount > 0) {
    const cupom = order.coupon_code ? ` (${order.coupon_code})` : '';
    row({ left: `Desconto${cupom}`, right: money(-order.discount_amount) });
  }
  if (order.increase_amount && order.increase_amount > 0) {
    row({ left: 'Acrescimo', right: `+${money(order.increase_amount)}` });
  }
  text({ text: `TOTAL: ${money(order.total)}`, align: 'right', strong: true, big: true });
  // ACRÉSCIMO: quem despacha manda os dois juntos (o total acima é só o deste papel).
  if (addonOf) text({ text: orderAddonDispatchLine(addonOf), align: 'center', strong: true });
  rule(true);

  if (config.showPayment && (order.payment_method || order.metadata?.saipos?.payment_types?.length)) {
    text({ text: `PAGAMENTO: ${formatOrderPayments(order)}`, strong: true });
    // TROCO A DEVOLVER em linha PRÓPRIA e em destaque: a linha de pagamento sempre disse
    // para quanto o cliente pede troco e nunca disse o troco, e a conta ficava para quem
    // monta a sacola fazer de cabeça.
    const change = resolveOrderChange(order);
    if (change) text({ text: `${CHANGE_RECEIPT_LABEL} ${money(change.changeDue)} ***`, strong: true });
    // PIX na chave que pagou só uma parte: diz o que JÁ entrou e quanto o entregador cobra.
    const partial = receiptPartialPayment(order);
    if (partial) {
      text({ text: `${PARTIAL_PIX_PAID_RECEIPT_LABEL} ${money(partial.paid)}` });
      text({ text: `${PARTIAL_DUE_RECEIPT_LABEL} ${money(partial.due)} ***`, strong: true });
    } else {
      text({ text: `STATUS: ${isReceiptPaymentPaid(order) ? 'PAGO' : 'PENDENTE'}` });
    }
  }

  if (config.footerText.trim()) {
    rule(true);
    text({ text: config.footerText.trim(), align: 'center' });
  }

  // TRAVA ANTI-FORJA: nenhum campo do pedido cria LINHA NOVA nem destaque na comanda (a
  // marca do modo texto é um caractere de controle aplicado DEPOIS desta limpeza, em
  // encodeReceiptText).
  return blocks.map((block) => {
    if (block.kind === 'text') return { ...block, text: stripControlChars(block.text) };
    if (block.kind === 'row') return { ...block, left: stripControlChars(block.left), right: stripControlChars(block.right) };
    return block;
  });
}

// Serializa o documento para o Rust desenhar no modo GRÁFICO (print_receipt_graphic).
// ESPELHA encodeReceiptLayout do app web.
function encodeReceiptLayout(blocks: ReceiptBlock[]): string {
  return JSON.stringify({ blocks });
}

// Os ajudantes e rótulos da comanda do caixa, entregues à via do setor: é o que mantém as
// duas com o MESMO tamanho limpo, a mesma fração de sabor e a mesma trava anti-forja.
// ESPELHA STATION_TICKET_DEPS de src/lib/desktop-print-config.ts.
const STATION_TICKET_DEPS: StationTicketDeps = {
  clean: stripControlChars,
  sizeLabel: receiptSizeLabel,
  isFlavorComplement,
  labelPrefix: complementReceiptLabelPrefix,
  scheduledLabel: SCHEDULED_RECEIPT_LABEL,
  orderNotesLabel: ORDER_NOTES_RECEIPT_LABEL,
  itemNotePrefix: ITEM_NOTE_RECEIPT_PREFIX,
};

// A VIA DE UM SETOR para um pedido: só os `items` daquele setor, sem preço nem endereço.
// `outage` = a via está saindo no CAIXA porque a impressora do setor não respondeu.
// ESPELHA buildOrderStationLayout de src/lib/desktop-print-config.ts.
function buildOrderStationLayout(
  order: Order,
  store: Store,
  station: PrintStation,
  items: StationTicketItem[],
  outage = false,
): ReceiptBlock[] {
  return buildStationTicketLayout(
    {
      stationName: station.name,
      typeLabel: receiptOrderTypeLabel(order),
      orderLabel: `PEDIDO #${orderDisplayNumber(order)}`,
      dateTimeText: formatOrderDateTime(order.created_at, store.timezone),
      scheduledText: order.scheduled_at ? formatOrderDateTime(order.scheduled_at, store.timezone) : null,
      customerName: receiptCustomerName(order.customer_name),
      items,
      orderNotes: stripPickupOrderNote(order.notes),
      outage,
      addonOf: orderAddonOriginalNumber(order),
    },
    STATION_TICKET_DEPS,
  );
}

// O PEDIDO COMPLETO que sai numa impressora cadastrada como "pedido completo": o MESMO
// documento do caixa; com `outage`, leva o aviso no topo.
// ESPELHA buildFullStationLayout de src/lib/desktop-print-config.ts.
function buildFullStationLayout(
  order: Order,
  store: Store,
  config: PrintConfig,
  station: PrintStation,
  outage = false,
): ReceiptBlock[] {
  // O CORPO, nunca a comanda do caixa: via de setor não leva o QR do entregador.
  const blocks = buildReceiptBodyLayout(order, store, config);
  return outage ? [...stationOutageBlocks(station.name), ...blocks] : blocks;
}

// A comanda linha a linha, no formato do modo TEXTO — derivada do documento de blocos.
// ESPELHA buildReceiptDoc do app web.
function buildReceiptDoc(order: Order, store: Store, config: PrintConfig): ReceiptLine[] {
  return layoutToLines(buildReceiptLayout(order, store, config), config.paperWidth);
}

// Serializa a comanda para o comando de impressão: uma linha por linha, com as destacadas
// prefixadas pela marca de controle que o Rust converte em ESC/POS.
// ESPELHA encodeReceiptText do app web.
function encodeReceiptText(doc: ReceiptLine[]): string {
  return doc
    .map((l) => (l.huge ? RECEIPT_HUGE_PREFIX + l.text : l.emphasis ? RECEIPT_EMPHASIS_PREFIX + l.text : l.text))
    .join('\n');
}

// Escapa strings vindas do pedido (nome do cliente, observações etc.) antes de
// interpolar no HTML — evita injeção de HTML/script na comanda de fallback.
function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Generate Receipt HTML — usado quando a impressão nativa falha. Mesmas regras de
// conteúdo da comanda (tamanho limpo, sabor sem preço, dinheiro com vírgula).
function generateReceiptHtml(
  order: Order,
  store: Store,
  bigOrderNumber = false,
  averageTimes: ReceiptAverageTimes | null = null,
): string {
  const lines: string[] = [];

  lines.push(`<div style="text-align: center; font-weight: bold; font-size: 14px;">${escapeHtml(store.name)}</div>`);
  lines.push(`<div style="text-align: center; font-size: 10px;">${escapeHtml(store.address || '')}</div>`);
  lines.push('<hr>');
  // ACRÉSCIMO: a MESMA faixa da comanda (print-stations.ts), ENORME, antes do tipo do pedido.
  const addonOf = orderAddonOriginalNumber(order);
  for (const block of orderAddonBlocks(addonOf)) {
    if (block.kind === 'text') {
      lines.push(`<div style="text-align: center; font-weight: bold; font-size: ${block.huge ? 24 : 15}px;">${escapeHtml(block.text)}</div>`);
    } else if (block.kind === 'rule') {
      lines.push('<hr>');
    }
  }
  lines.push(
    `<div style="text-align: center; font-weight: bold; font-size: 16px;">` +
      `${escapeHtml(receiptOrderTypeLabel(order))}</div>`,
  );
  // PREVISÃO DE ENTREGA, a mesma linha da comanda (receiptDeliveryForecastText).
  const forecast = receiptDeliveryForecastText(order, averageTimes, store.timezone);
  if (forecast) {
    lines.push(`<div style="text-align: center; font-weight: bold; font-size: 16px;">${escapeHtml(forecast)}</div>`);
  }
  if (order.scheduled_at) {
    lines.push('<hr>');
    lines.push(
      `<div style="text-align: center; font-weight: bold; font-size: 24px;">${SCHEDULED_RECEIPT_LABEL}<br>` +
        `${escapeHtml(formatOrderDateTime(order.scheduled_at, store.timezone))}</div>`,
    );
  }
  lines.push('<hr>');
  // Número em letra grande (opção da loja): do tamanho do tipo do pedido, centralizado.
  if (bigOrderNumber) {
    lines.push(
      `<div style="text-align: center; font-weight: bold; font-size: 16px;">` +
        `PEDIDO #${escapeHtml(orderDisplayNumber(order))}</div>`,
    );
    lines.push(`<div style="text-align: center;">${escapeHtml(formatOrderDateTime(order.created_at, store.timezone))}</div>`);
  } else {
    lines.push(`<div><strong>PEDIDO #${escapeHtml(orderDisplayNumber(order))}</strong></div>`);
    lines.push(`<div>${escapeHtml(formatOrderDateTime(order.created_at, store.timezone))}</div>`);
  }
  lines.push('<hr>');
  lines.push(`<div>CLIENTE: ${escapeHtml(receiptCustomerName(order.customer_name))}</div>`);
  lines.push(`<div>FONE: ${escapeHtml(formatReceiptPhone(order.customer_phone))}</div>`);
  // Retirada não imprime endereço (é o da própria loja) — quem diz o tipo é o marcador
  // em destaque no TOPO, montado logo acima.
  if (!isPickupOrder(order)) {
    lines.push(`<div>END: ${escapeHtml(order.delivery_address)}</div>`);
  }
  lines.push('<hr>');
  lines.push('<div><strong>ITENS:</strong></div>');

  order.items?.forEach(item => {
    const size = receiptSizeLabel(item.size_name);
    const sizeText = size ? ` (${size})` : '';
    // PREÇO SEPARADO: produto com o preço DELE e cada adicional com o seu (somam o subtotal).
    const priceParts = splitItemAddonPrices({ complements: item.complements, quantity: item.quantity, subtotal: item.subtotal, isGift: item.is_gift });
    const priceText = item.is_gift ? GIFT_RECEIPT_LABEL : formatReceiptMoney(priceParts ? priceParts.base : item.subtotal);
    lines.push(`<div><strong>${item.quantity}x ${escapeHtml(`${String(item.product_name || '').toUpperCase()}${sizeText}`)}</strong> - ${escapeHtml(priceText)}</div>`);
    // Sabor de pizza com a fração (1/2, 1/3...) e SEM preço; adicional pago com o valor.
    const flavorCount = countFlavors(item.complements);
    groupRepeatedComplements(item.complements).forEach(({ comp, indexes }) => {
      const rawCompName = String(comp?.name || '').trim().toUpperCase();
      if (!rawCompName) return;
      const compName = `${complementReceiptLabelPrefix(comp)}${rawCompName}`;
      const compPrice = sumRepeatedComplementPrice(indexes, (compIndex) => (priceParts ? (priceParts.addonTotals[compIndex] ?? 0) : (Number(comp?.price) || 0)));
      const label = `${flavorFractionPrefix(comp, flavorCount)}${compName}`;
      const repeated = repeatedComplementPrefix(indexes.length);
      const compText = isFlavorComplement(comp)
        ? `- ${label}`
        : compPrice > 0 ? `+ ${repeated}${label} (${formatReceiptMoney(compPrice)})` : `+ ${repeated}${label}`;
      lines.push(`<div style="font-size: 10px; margin-left: 10px;">${escapeHtml(compText)}</div>`);
    });
    if (item.notes) {
      lines.push(
        `<div style="font-size: 14px; font-weight: bold; margin-left: 10px;">` +
          `&gt;&gt; OBS: ${escapeHtml(item.notes)}</div>`,
      );
    }
  });

  // OBSERVAÇÃO DO PEDIDO logo abaixo dos itens, em destaque (antes ia para o rodapé).
  const htmlOrderNotes = stripPickupOrderNote(order.notes);
  if (htmlOrderNotes) {
    lines.push('<hr>');
    lines.push(`<div style="font-weight: bold;">${escapeHtml(ORDER_NOTES_RECEIPT_LABEL)}</div>`);
    lines.push(`<div style="font-size: 15px; font-weight: bold;">${escapeHtml(htmlOrderNotes)}</div>`);
  }

  lines.push('<hr>');
  lines.push(`<div style="text-align: right;">Subtotal: ${formatReceiptMoney(order.subtotal)}</div>`);
  lines.push(`<div style="text-align: right;">Entrega: ${formatReceiptMoney(order.delivery_fee)}</div>`);
  lines.push(`<div style="text-align: right; font-weight: bold; font-size: 14px;">TOTAL: ${formatReceiptMoney(order.total)}</div>`);
  if (addonOf) lines.push(`<div style="text-align: center; font-weight: bold; font-size: 14px;">${escapeHtml(orderAddonDispatchLine(addonOf))}</div>`);
  lines.push('<hr>');
  lines.push(`<div>PAGAMENTO: ${escapeHtml(formatOrderPayments(order))} ${isReceiptPaymentPaid(order) ? '✓' : ''}</div>`);
  const receiptChange = resolveOrderChange(order);
  if (receiptChange) {
    lines.push(`<div style="font-weight: bold; font-size: 14px;">${escapeHtml(CHANGE_RECEIPT_LABEL)} ${formatReceiptMoney(receiptChange.changeDue)} ***</div>`);
  }
  const receiptPartial = receiptPartialPayment(order);
  if (receiptPartial) {
    lines.push(`<div>${escapeHtml(PARTIAL_PIX_PAID_RECEIPT_LABEL)} ${formatReceiptMoney(receiptPartial.paid)}</div>`);
    lines.push(`<div style="font-weight: bold; font-size: 14px;">${escapeHtml(PARTIAL_DUE_RECEIPT_LABEL)} ${formatReceiptMoney(receiptPartial.due)} ***</div>`);
  }

  lines.push('<hr>');
  lines.push('<div style="text-align: center;">OBRIGADO!</div>');
  
  return `
<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <style>
    @page { size: 58mm auto; margin: 0; }
    body { font-family: monospace; font-size: 11px; padding: 5px; }
    hr { border: none; border-top: 1px dashed #000; margin: 5px 0; }
  </style>
</head>
<body>${lines.join('')}</body>
</html>
`;
}

export default App;
