'use client';

import { useRef, useState } from 'react';
import { askMerchantBusinessAnalyst, type AnalystSource } from '@/app/actions';
import { AnswerSources } from '../../analyst/workspace-analyst-form';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { ErrorText } from '@/components/ui/alert';
import { Skeleton } from '@/components/ui/skeleton';
import { AnswerMarkdown } from './answer-markdown';

/**
 * What the Merchant Business Analyst always receives for a customer-scoped
 * question (MerchantBusinessAnalystService.ask). Order/spend facts are only
 * added for owners/admins, so they're deliberately not listed here.
 */
export type AskBraynContext = {
  customerName: string;
  healthCalculated: boolean;
  /** null when that section failed to load on this page — shown as unknown, never guessed. */
  openOpportunities: number | null;
  activeRecommendations: number | null;
};

/** Static examples that only fill the question box — each maps to context the analyst is always given (opportunities, recommendations, risk & engagement). */
const EXAMPLE_QUESTIONS = [
  'Which opportunity should I act on first, and why?',
  'What is driving this customer’s risk & engagement state?',
  'What should I offer this customer next?',
];

function countLabel(count: number | null, singular: string, plural: string): string {
  if (count === null) return `${plural} (couldn’t load)`;
  return `${count} ${count === 1 ? singular : plural}`;
}

/**
 * BRAYN's commerce amounts carry no currency code (a data-model limitation,
 * not decided here), so the UI never adds a symbol. If the model's own wording
 * includes one, say plainly that it isn't from BRAYN's data — the answer text
 * itself is left untouched.
 */
const CURRENCY_SYMBOL = /[$€£¥₹]/;

/**
 * doc11 Customer Intelligence View — "Request AI assistance". Customer-scoped:
 * passes the current canonicalCustomerId to the existing (unchanged) Merchant
 * Business Analyst `ask` endpoint, and renders its `{ answer }` as returned —
 * no streaming, citations or confidence are shown because the API has none.
 */
export function AskBraynCard({
  workspaceId,
  canonicalCustomerId,
  context,
}: {
  workspaceId: string;
  canonicalCustomerId: string;
  context: AskBraynContext;
}) {
  const [question, setQuestion] = useState('');
  const [asked, setAsked] = useState<string | null>(null);
  const [answer, setAnswer] = useState<string | null>(null);
  const [sources, setSources] = useState<AnalystSource[]>([]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const questionRef = useRef<HTMLTextAreaElement>(null);

  const contextItems = [
    `Risk & engagement state${context.healthCalculated ? '' : ' (not calculated yet)'}`,
    countLabel(context.openOpportunities, 'open revenue opportunity', 'open revenue opportunities'),
    countLabel(context.activeRecommendations, 'active recommendation', 'active recommendations'),
    'Your Merchant Knowledge & Policy Store',
  ];

  const submit = async () => {
    const submitted = question.trim();
    if (!submitted || pending) return;
    setPending(true);
    setError(null);
    setAnswer(null);
    setAsked(submitted);
    try {
      const result = await askMerchantBusinessAnalyst(workspaceId, submitted, canonicalCustomerId);
      setAnswer(result.answer);
      setSources(result.sources ?? []);
    } catch {
      setError('BRAYN couldn’t answer this question right now. Your question is still in the box — try again in a moment.');
    } finally {
      setPending(false);
    }
  };

  return (
    <div className="bg-surface">
      <div className="flex items-start justify-between gap-3 bg-accent px-4 py-3 text-accent-foreground">
        <div className="min-w-0">
          <h2 id="ask-brayn-heading" className="text-base font-semibold">
            Ask BRAYN
          </h2>
          <p className="text-[13px]">
            <span>Answering about</span> <span className="font-semibold">{context.customerName}</span>
          </p>
        </div>
        <button
          type="button"
          popoverTarget="ask-brayn"
          popoverTargetAction="hide"
          aria-label="Close Ask BRAYN"
          className="-mr-1 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-xl leading-none hover:bg-accent-foreground/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-foreground"
        >
          ×
        </button>
      </div>

      <div className="px-4 py-4">
        <form
          ref={formRef}
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <Label htmlFor="ask-brayn-question" className="sr-only">
            Ask a question about this customer
          </Label>
          <div className="rounded-xl border border-control bg-surface transition-colors focus-within:border-focus focus-within:ring-2 focus-within:ring-focus hover:border-muted-foreground">
            <Textarea
              ref={questionRef}
              id="ask-brayn-question"
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault();
                  formRef.current?.requestSubmit();
                }
              }}
              placeholder="Ask about this customer, e.g. which opportunity should I act on first, and why?"
              rows={2}
              maxLength={2000}
              required
              disabled={pending}
              className="resize-none border-0 bg-transparent px-3.5 pt-3 text-[14px] shadow-none hover:border-0 focus-visible:ring-0"
            />
            <div className="flex justify-end px-3 pb-2.5">
              <Button type="submit" size="sm" loading={pending}>
                {pending ? 'Analyzing…' : 'Ask BRAYN'}
              </Button>
            </div>
          </div>
        </form>

        {!asked && (
          <div className="mt-3 space-y-1.5">
            {EXAMPLE_QUESTIONS.map((example) => (
              <button
                key={example}
                type="button"
                onClick={() => {
                  setQuestion(example);
                  questionRef.current?.focus();
                }}
                className="block w-full cursor-pointer rounded-lg bg-subtle px-3 py-2 text-left text-[13px] text-foreground transition duration-150 hover:bg-accent-soft active:translate-y-px focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus max-md:min-h-11"
              >
                {example}
              </button>
            ))}
          </div>
        )}

        <div aria-live="polite">
          {asked && (
            <div className="mt-5">
              <p className="text-xs text-muted-foreground">Your question</p>
              <p className="mt-0.5 text-[13px] font-medium text-foreground">{asked}</p>

              <div className="mt-4 border-l-2 border-accent pl-4">
                <p className="text-xs font-medium text-accent">BRAYN analysis</p>
                <div className="mt-2">
                  {pending && (
                    <div role="status" aria-label="BRAYN is analyzing this customer" className="space-y-2.5">
                      <p className="text-[13px] text-muted-foreground">Analyzing {context.customerName}’s intelligence record…</p>
                      <Skeleton className="h-3.5 w-full" />
                      <Skeleton className="h-3.5 w-11/12" />
                      <Skeleton className="h-3.5 w-2/3" />
                    </div>
                  )}
                  {error && <ErrorText>{error}</ErrorText>}
                  {answer && (
                    <>
                      <AnswerMarkdown source={answer} />
                      <AnswerSources workspaceId={workspaceId} sources={sources} />
                      {CURRENCY_SYMBOL.test(answer) && (
                        <p className="mt-3 text-xs text-muted-foreground">
                          BRAYN doesn’t record a currency for these amounts yet — any currency symbol above is the analyst’s wording.
                        </p>
                      )}
                    </>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>

        <details className="mt-3 text-xs text-muted-foreground">
          <summary className="cursor-pointer select-none font-medium">What BRAYN draws on</summary>
          <ul className="mt-1.5 list-disc space-y-0.5 pl-4">
            {contextItems.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </details>
      </div>
    </div>
  );
}
