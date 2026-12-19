import type { ReactNode } from 'react';

/**
 * Uma faixa de aviso do topo. O TEXTO QUEBRA A LINHA e os botões nunca encolhem: com texto
 * comprido (nome de impressora, vários setores) os botões descem para a linha de baixo em vez
 * de serem espremidos ou cortados para fora da janela.
 */
export function NoticeBar({
  tone,
  icon,
  actions,
  children,
}: {
  tone: 'red' | 'amber';
  icon: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div
      className={`border-b px-4 sm:px-6 py-2 flex flex-wrap items-center gap-x-4 gap-y-2 text-sm ${
        tone === 'red' ? 'bg-red-900/60 border-red-500 text-red-200' : 'bg-amber-900/60 border-amber-500 text-amber-100'
      }`}
    >
      <span className="flex min-w-0 flex-1 basis-72 items-start gap-2">
        <span className="mt-0.5 shrink-0">{icon}</span>
        <span className="min-w-0 break-words">{children}</span>
      </span>
      {actions && <div className="ml-auto flex shrink-0 flex-wrap items-center justify-end gap-2">{actions}</div>}
    </div>
  );
}
