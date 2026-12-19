/**
 * Tela principal do app quando a gestão de pedidos está desligada (o normal em produção):
 * mostra que o app está recebendo pedidos, a impressora escolhida e os atalhos de
 * configuração e saída. Separada de `App.tsx` só para o arquivo principal ficar menor.
 */
import { Printer, Settings as SettingsIcon, Volume2, VolumeX, LogOut, CheckCircle2, Wrench } from 'lucide-react';
import type { Settings, Store } from '../App';

export function StatusPanel({
  store,
  settings,
  printingOffByPanel,
  lastOrderInfo,
  onOpenSettings,
  onResetPrinter,
  onLogout,
}: {
  store: Store;
  settings: Settings;
  /** A impressão automática foi desligada pelo painel (a comanda sai por outro sistema). */
  printingOffByPanel: boolean;
  lastOrderInfo: { number: string; at: number; printed: boolean } | null;
  onOpenSettings: () => void;
  /** Abre a janela "Destravar impressora" (limpa a fila do Windows e reimprime o que ficou preso). */
  onResetPrinter: () => void;
  onLogout: () => void;
}) {
  const hasPrinter = !!settings.selectedPrinter;
  const autoOn = settings.autoPrint && !printingOffByPanel;
  return (
    // Ocupa o que sobra da janela e ROLA sozinho: com a janela baixa (ou muitos avisos no
    // topo) nada fica cortado. O conteúdo fica no centro quando sobra espaço (tela cheia).
    <main className="flex-1 min-h-0 overflow-y-auto">
      <div className="mx-auto flex min-h-full w-full max-w-5xl flex-col justify-center gap-4 p-4 sm:p-6 lg:p-8">
        {/* O estado, em destaque: é a primeira coisa que o balcão precisa ler. */}
        <section className="flex flex-wrap items-center gap-4 rounded-2xl border border-gray-700 bg-gray-800 p-5 sm:p-6">
          <div className="flex h-16 w-16 shrink-0 items-center justify-center rounded-full bg-green-600/20">
            <CheckCircle2 className="h-9 w-9 text-green-400" />
          </div>
          <div className="min-w-0 flex-1 basis-64">
            <h2 className="text-2xl font-bold">Recebendo pedidos</h2>
            <p className="truncate text-gray-300" title={store.name}>{store.name}</p>
            <p className="mt-1 text-sm text-gray-400">
              {printingOffByPanel
                ? 'Novos pedidos tocam o som de notificação.'
                : 'Novos pedidos são impressos automaticamente e tocam o som de notificação.'}
              {' '}Pode minimizar: o app continua ativo na bandeja. A gestão dos pedidos é feita no site.
            </p>
          </div>
          {/* Última atividade (confirma que o app está recebendo/imprimindo) */}
          {lastOrderInfo && (
            <div className="shrink-0 rounded-xl border border-gray-700 bg-gray-900/60 px-4 py-3 text-sm">
              <p className="text-xs text-gray-500">Último pedido</p>
              <p className="text-lg font-bold text-gray-100">
                #{lastOrderInfo.number}{' '}
                <span className="text-sm font-normal text-gray-400">
                  às {new Date(lastOrderInfo.at).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}
                </span>
              </p>
              <p className={`text-xs ${lastOrderInfo.printed ? 'text-green-400' : 'text-yellow-300'}`}>
                {lastOrderInfo.printed
                  ? 'impresso'
                  : printingOffByPanel
                    ? 'impressão desligada pelo painel'
                    : 'auto-impressão desligada'}
              </p>
            </div>
          )}
        </section>

        {/* Sem este aviso, quem está no balcão vê pedido entrando e papel nenhum saindo, e
            conclui que o app quebrou — e o "conserto" dele é religar o que foi desligado de
            propósito. Ele diz POR QUÊ e ONDE se religa. */}
        {printingOffByPanel && (
          <div className="rounded-xl px-4 py-3 text-left text-sm bg-yellow-900/40 border border-yellow-500/50 text-yellow-100">
            <p className="font-semibold flex items-center gap-2">
              <Printer className="w-4 h-4 shrink-0" /> Impressão desligada pelo painel
            </p>
            <p className="text-xs text-yellow-200/80 mt-1">
              As comandas desta loja saem por outro sistema, então este app não imprime os
              pedidos. Para voltar a imprimir: no site, Integrações → Configurar impressão.
            </p>
          </div>
        )}

        {/* Resumo: impressora + som + auto-impressão */}
        <section className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div
            className={`rounded-xl border px-4 py-3 ${
              hasPrinter ? 'border-gray-700 bg-gray-800' : 'border-red-500/50 bg-red-900/40'
            }`}
          >
            <p className="flex items-center gap-2 text-xs text-gray-400">
              <Printer className="h-4 w-4 shrink-0" />
              {hasPrinter ? 'Impressora' : 'Selecione uma impressora'}
            </p>
            <p className={`mt-1 break-words font-medium ${hasPrinter ? 'text-gray-100' : 'text-red-300'}`}>
              {hasPrinter ? settings.selectedPrinter : 'Nenhuma escolhida'}
            </p>
          </div>
          <div className="rounded-xl border border-gray-700 bg-gray-800 px-4 py-3">
            <p className="flex items-center gap-2 text-xs text-gray-400">
              {settings.soundEnabled ? (
                <Volume2 className="h-4 w-4 shrink-0 text-green-400" />
              ) : (
                <VolumeX className="h-4 w-4 shrink-0 text-gray-500" />
              )}
              Som de novo pedido
            </p>
            <p className="mt-1 font-medium text-gray-100">Som {settings.soundEnabled ? 'ligado' : 'desligado'}</p>
          </div>
          <div className="rounded-xl border border-gray-700 bg-gray-800 px-4 py-3">
            <p className="flex items-center gap-2 text-xs text-gray-400">
              <Printer className={`h-4 w-4 shrink-0 ${autoOn ? 'text-green-400' : 'text-gray-500'}`} />
              Impressão automática
            </p>
            <p className="mt-1 font-medium text-gray-100">Auto {autoOn ? 'ligado' : 'desligado'}</p>
          </div>
        </section>

        {/* Ações. "Sair da conta" fica separado e discreto: é o botão que para a comanda. */}
        <section className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <button
            onClick={onOpenSettings}
            className="flex items-center justify-center gap-2 rounded-xl bg-orange-600 px-4 py-3 font-bold text-white hover:bg-orange-700"
          >
            <SettingsIcon className="h-5 w-5 shrink-0" />
            Impressão e Som
          </button>
          <button
            onClick={onResetPrinter}
            className="flex items-center justify-center gap-2 rounded-xl border border-gray-600 bg-gray-800 px-4 py-3 font-bold text-gray-100 hover:bg-gray-700"
            title="Limpa a fila de impressão do Windows e manda de novo as comandas que ficaram presas"
          >
            <Wrench className="h-5 w-5 shrink-0" />
            Destravar impressora
          </button>
        </section>
        <p className="text-center text-xs text-gray-500">
          A comanda parou de sair? Confira se a impressora está ligada e com papel e clique em{' '}
          <span className="font-medium text-gray-300">Destravar impressora</span>.
        </p>

        <div className="flex justify-center">
          <button
            onClick={onLogout}
            className="flex items-center justify-center gap-2 rounded-lg px-4 py-2 text-sm text-gray-400 hover:bg-gray-800 hover:text-gray-200"
          >
            <LogOut className="h-4 w-4" />
            Sair da conta
          </button>
        </div>
      </div>
    </main>
  );
}
