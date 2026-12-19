import { useState } from 'react';
import { AlertTriangle, CheckCircle2, Loader2, Wrench } from 'lucide-react';

/**
 * DESTRAVAR A IMPRESSORA: confirma antes (apaga TUDO o que está parado na fila do Windows da
 * impressora, inclusive de outros programas), roda e mostra o que foi feito. A ação em si é
 * `resetPrinter` no `App.tsx`; a regra do que reimprimir, `./printer-reset.ts`.
 */
export function ResetPrinterModal({
  printerName,
  onRun,
  onClose,
}: {
  printerName: string;
  /** `purgeAll` = a segunda tentativa: apaga também os documentos de outros programas. */
  onRun: (purgeAll: boolean) => Promise<{ ok: boolean; message: string; canPurgeAll?: boolean }>;
  onClose: () => void;
}) {
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; message: string; canPurgeAll?: boolean } | null>(null);
  const run = async (purgeAll: boolean) => {
    setRunning(true);
    try {
      setResult(await onRun(purgeAll));
    } catch (err) {
      console.error('Erro ao destravar a impressora:', err);
      setResult({ ok: false, message: 'Não consegui destravar a impressora. Desligue e ligue a impressora e tente de novo.' });
    } finally {
      setRunning(false);
    }
  };
  return (
    <div className="fixed inset-0 bg-black/70 flex items-center justify-center z-[60] p-4">
      <div role="dialog" aria-modal="true" aria-label="Destravar impressora" className="bg-gray-800 rounded-2xl border border-gray-700 max-w-md w-full max-h-[90vh] flex flex-col">
        <div className="flex items-start gap-3 px-6 pt-6 pb-4 shrink-0">
          <div className="w-10 h-10 rounded-full bg-orange-600/20 flex items-center justify-center shrink-0">
            <Wrench className="w-5 h-5 text-orange-400" />
          </div>
          <div className="min-w-0">
            <h3 className="text-lg font-bold">Destravar impressora</h3>
            <p className="text-gray-400 text-sm break-words">{printerName || 'Nenhuma impressora escolhida'}</p>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto px-6 pb-4 space-y-3 text-sm">
          {!result && (
            <>
              <p className="text-gray-200">
                Use quando a comanda parou de sair e a impressora está ligada e com papel.
              </p>
              <ul className="list-disc pl-5 space-y-1 text-gray-300">
                <li>Apaga da fila de impressão do Windows as comandas do KyberFood que ficaram presas e manda todas de novo, na hora.</li>
                <li>Documentos de outros programas (iFood, outro sistema) não são apagados: o Windows imprime de novo.</li>
              </ul>
              <p className="text-gray-400">
                Se mesmo assim a impressora continuar parada, aparece a opção de apagar tudo da fila.
              </p>
            </>
          )}
          {result && (
            <div
              className={`flex items-start gap-2 rounded-lg border px-3 py-2 ${
                result.ok
                  ? 'border-green-600/50 bg-green-900/30 text-green-200'
                  : 'border-red-600/50 bg-red-900/30 text-red-200'
              }`}
            >
              {result.ok ? (
                <CheckCircle2 className="w-5 h-5 flex-shrink-0 mt-0.5" />
              ) : (
                <AlertTriangle className="w-5 h-5 flex-shrink-0 mt-0.5" />
              )}
              <span className="min-w-0 break-words">{result.message}</span>
            </div>
          )}
        </div>

        <div className="flex gap-3 px-6 py-4 border-t border-gray-700 shrink-0">
          {result ? (
            <>
              {/* SEGUNDA TENTATIVA, só quando sobrou documento na fila: apaga também os de outros
                  programas, que NÃO voltam sozinhos — por isso não é o botão em destaque. */}
              {result.canPurgeAll === true && (
                <button
                  onClick={() => void run(true)}
                  disabled={running}
                  title="Apaga também os documentos de outros programas. Eles não voltam sozinhos."
                  className="flex-1 flex items-center justify-center gap-2 border border-red-500/50 text-red-200 hover:bg-red-900/40 disabled:cursor-wait disabled:opacity-70 py-2.5 rounded-lg font-medium"
                >
                  {running && <Loader2 className="w-5 h-5 animate-spin" />}
                  Apagar tudo da fila
                </button>
              )}
              <button onClick={onClose} disabled={running} className="flex-1 bg-orange-600 hover:bg-orange-700 disabled:opacity-50 py-2.5 rounded-lg font-bold">
                Fechar
              </button>
            </>
          ) : (
            <>
              <button
                onClick={onClose}
                disabled={running}
                className="flex-1 bg-gray-700 hover:bg-gray-600 disabled:opacity-50 py-2.5 rounded-lg font-medium"
              >
                Cancelar
              </button>
              <button
                onClick={() => void run(false)}
                disabled={running}
                className="flex-1 flex items-center justify-center gap-2 bg-orange-600 hover:bg-orange-700 disabled:cursor-wait disabled:opacity-70 py-2.5 rounded-lg font-bold"
              >
                {running ? <Loader2 className="w-5 h-5 animate-spin" /> : <Wrench className="w-5 h-5" />}
                {running ? 'Destravando…' : 'Destravar agora'}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
