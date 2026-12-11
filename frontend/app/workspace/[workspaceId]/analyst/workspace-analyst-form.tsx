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

/** Workspace-level Merchant Business Analyst: a session-only transcript with a docked composer. Calls the existing `ask` endpoint with no customerId. */
export function WorkspaceAnalystForm({
  workspaceId,
  suggestions = FALLBACK_SUGGESTIONS,
  counts = null,
}: {
  workspaceId: string;
  /** Questions built from the workspace's own entry titles (server-side), so the chips are about real content. */
  suggestions?: string[];
  counts?: KnowledgeCounts | null;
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

  return (
    <div className="flex flex-col gap-6">
      <div aria-live="polite" className="space-y-6">
        {turns.length === 0 && (
          <section className="rounded-2xl border border-border bg-surface p-6 shadow-panel">
            <h2 className="font-display text-[22px] font-normal leading-8 text-foreground">What would you like to know?</h2>
            <p className="mt-2 text-[13px] leading-5 text-muted-foreground">
              Ask BRAYN answers from your knowledge entries, policies, uploaded documents and workspace counts (customers, orders, opportunities), and cites what it used. It does not see individual customer details from this page, and it does not total order amounts because the store currency is not recorded.
            </p>
            {counts && (
              <p className="mt-3 text-xs tabular-nums text-muted-foreground">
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
            <div className="mt-5 flex flex-wrap items-center gap-2">
              <span className="mr-1 text-[11px] font-medium uppercase tracking-[0.08em] text-muted-foreground">Try</span>
              {suggestions.map((suggestion) => (
                <button
                  key={suggestion}
                  type="button"
                  onClick={() => {
                    setQuestion(suggestion);
                    composerRef.current?.focus();
                  }}
                  className="min-h-9 cursor-pointer rounded-lg border border-border bg-surface px-3 py-1.5 text-left text-[13px] text-foreground/80 transition duration-150 hover:border-accent/40 hover:bg-accent-soft hover:text-foreground active:translate-y-px focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus max-md:min-h-11"
                >
                  {suggestion}
                </button>
              ))}
            </div>
          </section>
        )}

        {turns.map((turn, index) => (
          <div key={turn.id} ref={index === turns.length - 1 ? lastTurnRef : undefined} className="space-y-4">
            <div className="flex justify-end">
              <p className="max-w-[85%] rounded-2xl rounded-br-md bg-subtle px-4 py-2.5 text-[14px] leading-6 text-foreground [overflow-wrap:anywhere]">{turn.question}</p>
            </div>
            <div className="border-l-2 border-accent pl-4">
              <p className="text-[11px] font-medium uppercase tracking-[0.08em] text-accent">BRAYN analysis</p>
              <div className="mt-2">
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
        ))}
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
        className="sticky bottom-4 z-10 rounded-2xl border border-border bg-surface p-3 shadow-raised"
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
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              submit();
            }
          }}
          placeholder="Ask about your business, policies, documents or workspace numbers…"
          rows={2}
          maxLength={2000}
          disabled={pending}
          className="resize-none border-0 bg-transparent px-1 shadow-none focus-visible:ring-0"
        />
        <div className="mt-1 flex items-center justify-between gap-3">
          <p className="text-xs text-muted-foreground">
            <span className="tabular-nums">{question.length}/2000</span>
            <span className="max-sm:hidden"> · Ctrl/⌘ + Enter to send</span>
          </p>
          <Button type="submit" size="sm" disabled={pending || !question.trim()}>
            {pending ? 'Analyzing…' : 'Ask BRAYN'}
          </Button>
        </div>
      </form>
    </div>
  );
}
