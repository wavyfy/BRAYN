import Link from 'next/link';
import { PageBody, PageHeader } from '@/components/ui/page-header';
import { WorkspaceAnalystForm } from './workspace-analyst-form';

/** Workspace-level entry to the Merchant Business Analyst. Open to every role, like the backend endpoint (Doc28 matrix). */
export default async function AnalystPage({
  params,
}: {
  params: Promise<{ workspaceId: string }>;
}) {
  const { workspaceId } = await params;
  return (
    <main>
      <PageHeader
        title="Ask BRAYN"
        description="Merchant Business Analyst — ask questions answered from your Knowledge & Policies."
      />
      <PageBody>
        <div className="max-w-3xl">
          <WorkspaceAnalystForm workspaceId={workspaceId} />
          <p className="mt-3 text-xs text-muted-foreground">
            Answers draw on your{' '}
            <Link
              href={`/workspace/${workspaceId}/knowledge`}
              className="underline underline-offset-2 hover:text-foreground"
            >
              Knowledge &amp; Policies
            </Link>
            . For questions about one customer, open that customer and use Ask BRAYN there (owners
            and admins).
          </p>
        </div>
      </PageBody>
    </main>
  );
}
