import { ErrorText } from '@/components/ui/alert';
import { RetryButton } from '@/components/retry-button';

/** Inline failure for one section of Customer 360: names what failed and offers a re-fetch, so one bad endpoint never blanks the page. */
export function SectionError({ what, message, boxed = true }: { what: string; message: string; boxed?: boolean }) {
  return (
    <div className={boxed ? 'flex flex-wrap items-center justify-between gap-3 rounded-xl border border-danger/20 bg-danger/[0.03] px-4 py-3' : 'mb-3 flex flex-wrap items-center justify-between gap-3'}>
      <ErrorText>
        {what} could not be loaded: {message}
      </ErrorText>
      <RetryButton />
    </div>
  );
}
