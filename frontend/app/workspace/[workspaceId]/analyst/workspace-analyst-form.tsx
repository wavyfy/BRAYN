'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { askMerchantBusinessAnalyst, type AnalystSource } from '@/app/actions';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { ErrorText } from '@/components/ui/alert';
import { Skeleton } from '@/components/ui/skeleton';
import { AnswerMarkdown } from '../customers/[canonicalCustomerId]/answer-markdown';
import { SparkIcon } from '@/components/ui/icons';

function Key({ children }: { children: string }) {
  return <kbd className="rounded border border-b-2 border-border-strong bg-subtle px-1.5 font-sans text-[11px] font-medium text-foreground">{children}</kbd>;
}

/** Used when the workspace has no entries yet: they map to what the analyst is always given without a customer, the Knowledge & Policy Store. */
const FALLBACK_SUGGESTIONS = [
  'What is our return policy?',
  'Summarise the policies BRAYN knows about.',
  'Which of our policies mention shipping?',
];

/** BRAYN stores no currency code, so say so if the model's own wording includes a symbol. */
const CURRENCY_SYMBOL = /[$€£¥₹]/;

type Turn = { id: number; question: string; status: 'pending' | 'done' | 'error'; answer?: string; sources?: AnalystSource[] };

function sourceHref(workspaceId: string, source: AnalystSource): string {
  if (source.kind === 'knowledge_entry') return `/workspace/${workspaceId}/knowledge/${source.entryId}`;
  if (source.kind === 'document') return `/workspace/${workspaceId}/knowledge`;
  return `/workspace/${workspaceId}`;
}

/** The context items the answer cited — returned by the API from retrieved rows, never parsed from free text here. */
export function AnswerSources({ workspaceId, sources }: { workspaceId: string; sources: AnalystSource[] }) {
  if (sources.length === 0) return null;
  return (
    <div className="mt-4">
      <p className="text-[11px] font-medium uppercase tracking-[0.08em] text-muted-foreground">Sources</p>
      <ul className="mt-2 flex flex-wrap gap-2">
        {sources.map((source) => (
          <li key={source.ref}>
            <Link
              href={sourceHref(workspaceId, source)}
              className="inline-flex min-h-8 items-center gap-1.5 rounded-lg border border-border bg-surface px-2.5 py-1 text-[12px] text-foreground/80 transition duration-150 hover:border-accent/40 hover:bg-accent-soft hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus max-md:min-h-11"
            >
              <span className="font-medium tabular-nums text-accent">[{source.ref}]</span>
              <span className="[overflow-wrap:anywhere]">
                {source.title}
                {source.kind === 'document' && ` · section ${source.chunk}`}
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}

export type KnowledgeCounts = { knowledge: number; policies: number };

/** Workspace-level Merchant Business Analyst as a chat: welcome with starter prompts, a session-only transcript, a composer docked to the bottom. Calls the existing `ask` endpoint with no customerId. */
export function WorkspaceAnalystForm({
  workspaceId,
  suggestions = FALLBACK_SUGGESTIONS,
  counts = null,
  uploads = false,
}: {
  workspaceId: string;
  /** Questions built from the workspace's own entry titles (server-side), so the chips are about real content. */
  suggestions?: string[];
  counts?: KnowledgeCounts | null;
  /** True once the backend with documents and cited sources is enabled; picks the matching copy. */
  uploads?: boolean;
}) {
  const [question, setQuestion] = useState('');
  const [turns, setTurns] = useState<Turn[]>([]);
  const nextId = useRef(1);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const lastTurnRef = useRef<HTMLDivElement>(null);
  const pending = turns.some((turn) => turn.status === 'pending');

  useEffect(() => {
    lastTurnRef.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
  }, [turns]);

  const run = async (id: number, text: string) => {
    try {
      const { answer, sources = [] } = await askMerchantBusinessAnalyst(workspaceId, text);
      setTurns((all) => all.map((turn) => (turn.id === id ? { ...turn, status: 'done', answer, sources } : turn)));
    } catch {
      setTurns((all) => all.map((turn) => (turn.id === id ? { ...turn, status: 'error' } : turn)));
    }
  };

  const submit = () => {
    const text = question.trim();
    if (!text || pending) return;
    const id = nextId.current++;
    setTurns((all) => [...all, { id, question: text, status: 'pending' }]);
    setQuestion('');
    void run(id, text);
  };

  const retry = (turn: Turn) => {
    if (pending) return;
    setTurns((all) => all.map((t) => (t.id === turn.id ? { ...t, status: 'pending' } : t)));
    void run(turn.id, turn.question);
  };

  const total = counts ? counts.knowledge + counts.policies : null;
  const started = turns.length > 0;

  return (
    <div className="mx-auto flex min-h-[calc(100dvh-9rem)] w-full max-w-3xl flex-col">
      {started && (
        <div className="flex justify-end pb-2">
          <Button type="button" size="sm" variant="secondary" onClick={() => setTurns([])} disabled={pending}>
            New chat
          </Button>
        </div>
      )}

      <div aria-live="polite" className="flex flex-1 flex-col">
        {!started && (
          <section className="flex flex-1 flex-col items-center justify-center py-8 text-center">
            <span aria-hidden className="mb-4 inline-flex h-14 w-14 items-center justify-center rounded-full bg-accent text-accent-foreground ring-8 ring-accent/15">
              <SparkIcon className="h-7 w-7" />
            </span>
            <h2 className="font-display text-[28px] font-medium leading-9 tracking-[-0.01em] text-foreground">What would you like to know?</h2>
            <p className="mt-2 max-w-xl text-[14px] leading-6 text-muted-foreground">
              {uploads
                ? 'Ask BRAYN answers from your knowledge entries, policies, uploaded documents and workspace counts (customers, orders, opportunities), and cites what it used. It does not see individual customer details from this page, and it does not total order amounts because the store currency is not recorded.'
                : 'Ask BRAYN answers only from the knowledge entries and policies you have added. It does not look at customer, order or revenue data from this page.'}
            </p>
            {counts && (
              <p className="mt-2 text-xs tabular-nums text-muted-foreground">
                {total === 0 ? (
                  <>
                    Nothing added yet.{' '}
                    <Link href={`/workspace/${workspaceId}/knowledge`} className="underline underline-offset-2 hover:text-foreground">
                      Add knowledge or a policy
                    </Link>{' '}
                    so answers have something to draw on.
                  </>
                ) : (
                  <>
                    Drawing on {counts.knowledge} knowledge {counts.knowledge === 1 ? 'entry' : 'entries'} · {counts.policies} {counts.policies === 1 ? 'policy' : 'policies'}
                  </>
                )}
              </p>
            )}
            <div className="mt-8 grid w-full gap-2 sm:grid-cols-2">
              {suggestions.map((suggestion) => (
                <button
                  key={suggestion}
                  type="button"
                  onClick={() => {
                    setQuestion(suggestion);
                    composerRef.current?.focus();
                  }}
                  className="min-h-14 cursor-pointer rounded-xl border border-border bg-surface px-4 py-3 text-left text-[13px] leading-5 text-foreground shadow-panel transition duration-150 hover:-translate-y-px hover:border-accent/50 hover:bg-accent-soft active:translate-y-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus max-md:min-h-14"
                >
                  {suggestion}
                </button>
              ))}
            </div>
          </section>
        )}

        {started && (
          <div className="flex-1 space-y-8 pb-6 pt-2">
            {turns.map((turn, index) => (
              <div key={turn.id} ref={index === turns.length - 1 ? lastTurnRef : undefined} className="space-y-5">
                <div className="flex justify-end">
                  <p className="max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-br-md bg-accent-soft px-4 py-2.5 text-[14px] leading-6 text-foreground [overflow-wrap:anywhere]">{turn.question}</p>
                </div>
                <div className="flex gap-3">
                  <span aria-hidden className="mt-0.5 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-accent text-accent-foreground">
                    <SparkIcon />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="text-xs font-medium text-muted-foreground">BRAYN analysis</p>
                    <div className="mt-1.5">
                      {turn.status === 'pending' && (
                        <div role="status" aria-label="BRAYN is analyzing your question" className="space-y-2.5">
                          <Skeleton className="h-3.5 w-full" />
                          <Skeleton className="h-3.5 w-11/12" />
                          <Skeleton className="h-3.5 w-2/3" />
                        </div>
                      )}
                      {turn.status === 'error' && (
                        <div className="flex flex-wrap items-center gap-3">
                          <ErrorText>BRAYN couldn’t answer this question right now. Try again in a moment.</ErrorText>
                          <Button size="sm" variant="secondary" onClick={() => retry(turn)} disabled={pending}>
                            Try again
                          </Button>
                        </div>
                      )}
                      {turn.status === 'done' && turn.answer && (
                        <>
                          <AnswerMarkdown source={turn.answer} />
                          <AnswerSources workspaceId={workspaceId} sources={turn.sources ?? []} />
                          {CURRENCY_SYMBOL.test(turn.answer) && (
                            <p className="mt-3 text-xs text-muted-foreground">
                              BRAYN doesn’t record a currency for amounts yet — any currency symbol above is the analyst’s wording.
                            </p>
                          )}
                        </>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
        className="sticky bottom-3 z-10 rounded-3xl border border-border-strong bg-surface-elevated p-2 shadow-raised transition-colors focus-within:border-accent"
      >
        <Label htmlFor="analyst-question" className="sr-only">
          Your question
        </Label>
        <Textarea
          ref={composerRef}
          id="analyst-question"
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
          onKeyDown={(e) => {
            // Enter sends; Shift+Enter adds a line (as in other chat apps). Ctrl/⌘+Enter also sends.
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              submit();
            }
          }}
          placeholder={uploads ? 'Ask about your business, policies, documents or workspace numbers…' : 'Ask about your business policies and knowledge…'}
          rows={2}
          maxLength={2000}
          disabled={pending}
          className="resize-none border-0 bg-transparent px-3 shadow-none focus-visible:ring-0"
        />
        <div className="flex items-center justify-between gap-3 px-2 pb-1">
          <p className="text-xs text-muted-foreground">
            <span className="tabular-nums">{question.length}/2000</span>
            <span className="max-sm:hidden">
              {' · '}
              <Key>Enter</Key> to send · <Key>Shift</Key> + <Key>Enter</Key> for a new line
            </span>
          </p>
          <Button type="submit" size="sm" className="rounded-full px-4" disabled={pending || !question.trim()} aria-label="Ask BRAYN">
            {pending ? 'Analyzing…' : 'Ask BRAYN ↑'}
          </Button>
        </div>
      </form>
    </div>
  );
}
