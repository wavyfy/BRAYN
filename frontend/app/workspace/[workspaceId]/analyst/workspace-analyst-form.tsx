'use client';

import { useRef, useState } from 'react';
import { askMerchantBusinessAnalyst } from '@/app/actions';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { ErrorText } from '@/components/ui/alert';
import { Skeleton } from '@/components/ui/skeleton';
import { AnswerMarkdown } from '../customers/[canonicalCustomerId]/answer-markdown';

/** Examples that only fill the box. They map to what the analyst is always given without a customer: the Knowledge & Policy Store. */
const EXAMPLE_QUESTIONS = [
  'What is our return policy?',
  'Summarise the policies BRAYN knows about.',
  'Which of our policies mention shipping?',
];

/** BRAYN stores no currency code, so say so if the model's own wording includes a symbol. */
const CURRENCY_SYMBOL = /[$€£¥₹]/;

/** Workspace-level Merchant Business Analyst question box. Calls the existing `ask` endpoint with no customerId. */
export function WorkspaceAnalystForm({ workspaceId }: { workspaceId: string }) {
  const [question, setQuestion] = useState('');
  const [asked, setAsked] = useState<string | null>(null);
  const [answer, setAnswer] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const questionRef = useRef<HTMLTextAreaElement>(null);

  const submit = async (retryOf?: string) => {
    const submitted = (retryOf ?? question).trim();
    if (!submitted || pending) return;
    setPending(true);
    setError(null);
    setAnswer(null);
    setAsked(submitted);
    try {
      setAnswer((await askMerchantBusinessAnalyst(workspaceId, submitted)).answer);
    } catch {
      setError(
        'BRAYN couldn’t answer this question right now. Your question is still in the box — try again in a moment.',
      );
    } finally {
      setPending(false);
    }
  };

  return (
    <div className="overflow-hidden rounded-xl border border-border bg-surface shadow-panel">
      <div className="px-4 py-4">
        <p className="mb-3 text-[13px] text-muted-foreground">
          Ask BRAYN answers only from the knowledge entries and policies you have added. It does not look at customer, order or revenue data from this page.
        </p>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <Label htmlFor="analyst-question">Your question</Label>
          <Textarea
            ref={questionRef}
            id="analyst-question"
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            placeholder="Ask about your business policies and knowledge…"
            rows={3}
            maxLength={2000}
            required
            disabled={pending}
            className="mt-1.5 resize-none"
          />
          <div className="mt-2 flex items-center justify-between gap-3">
            <p className="text-xs text-muted-foreground">{question.length}/2000</p>
            <Button type="submit" size="sm" disabled={pending}>
              {pending ? 'Analyzing…' : 'Ask BRAYN'}
            </Button>
          </div>
        </form>

        {!asked && (
          <div className="mt-3 flex flex-wrap items-center gap-1.5">
            <span className="mr-1 text-xs text-muted-foreground">Try</span>
            {EXAMPLE_QUESTIONS.map((example) => (
              <button
                key={example}
                type="button"
                onClick={() => {
                  setQuestion(example);
                  questionRef.current?.focus();
                }}
                className="min-h-9 cursor-pointer rounded-lg border border-border px-2.5 py-1 text-left text-xs text-foreground/75 transition-colors hover:border-border-strong hover:bg-subtle hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
              >
                {example}
              </button>
            ))}
          </div>
        )}

        <div aria-live="polite">
          {asked && (
            <div className="mt-5">
              <p className="text-xs text-muted-foreground">You asked</p>
              <p className="mt-0.5 text-[13px] font-medium text-foreground [overflow-wrap:anywhere]">
                {asked}
              </p>
              <div className="mt-4 border-l-2 border-accent pl-4">
                <p className="text-xs font-medium text-accent">BRAYN analysis</p>
                <div className="mt-2">
                  {pending && (
                    <div
                      role="status"
                      aria-label="BRAYN is analyzing your question"
                      className="space-y-2.5"
                    >
                      <Skeleton className="h-3.5 w-full" />
                      <Skeleton className="h-3.5 w-11/12" />
                      <Skeleton className="h-3.5 w-2/3" />
                    </div>
                  )}
                  {error && (
                    <div className="flex flex-wrap items-center gap-3">
                      <ErrorText>{error}</ErrorText>
                      <Button size="sm" variant="secondary" onClick={() => void submit(asked)}>
                        Try again
                      </Button>
                    </div>
                  )}
                  {answer && (
                    <>
                      <AnswerMarkdown source={answer} />
                      {CURRENCY_SYMBOL.test(answer) && (
                        <p className="mt-3 text-xs text-muted-foreground">
                          BRAYN doesn’t record a currency for amounts yet — any currency symbol
                          above is the analyst’s wording.
                        </p>
                      )}
                    </>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
