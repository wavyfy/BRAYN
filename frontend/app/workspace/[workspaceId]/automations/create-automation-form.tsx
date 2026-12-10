'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { createAutomation } from '@/app/actions';
import { Button } from '@/components/ui/button';
import { PlusIcon } from '@/components/ui/icons';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Checkbox } from '@/components/ui/checkbox';
import { Select } from '@/components/ui/select';
import { ErrorText } from '@/components/ui/alert';

const PRIORITIES = ['critical', 'high', 'medium', 'low'] as const;
/** Every revenue opportunity type the backend detects and accepts in `typeIn` (createAutomationSchema). */
const TYPES = ['reorder', 'win_back', 'vip_recognition', 'cross_sell', 'upsell', 'bundle'] as const;

/** The only two trigger types wired on the backend today (createAutomationSchema). */
const TRIGGER_TYPES = [
  { value: 'revenue_opportunity.created', label: 'Revenue opportunity created' },
  { value: 'customer_health.recalculated', label: 'Customer health recalculated' },
] as const;
type AutomationTriggerType = (typeof TRIGGER_TYPES)[number]['value'];

/** Actions the backend accepts (createAutomationSchema); an internal notification needs the revenue-opportunity trigger. */
const ACTION_TYPES = [
  { value: 'generate_recommendations', label: 'Generate recommendations' },
  { value: 'internal_notification.create', label: 'Create internal notification' },
] as const;
type AutomationActionType = (typeof ACTION_TYPES)[number]['value'];

function toggle<T extends string>(list: T[], value: T): T[] {
  return list.includes(value) ? list.filter((v) => v !== value) : [...list, value];
}

export function CreateAutomationForm({ workspaceId }: { workspaceId: string }) {
  const [name, setName] = useState('');
  const [triggerType, setTriggerType] = useState<AutomationTriggerType>('revenue_opportunity.created');
  const [actionType, setActionType] = useState<AutomationActionType>('generate_recommendations');
  const [priorityIn, setPriorityIn] = useState<string[]>([]);
  const [typeIn, setTypeIn] = useState<string[]>([]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const router = useRouter();
  const isRevenueOpportunityTrigger = triggerType === 'revenue_opportunity.created';

  return (
    <form
      className="space-y-3"
      onSubmit={async (e) => {
        e.preventDefault();
        setPending(true);
        setError(null);
        try {
          await createAutomation(
            workspaceId,
            name,
            triggerType,
            // Revenue-opportunity condition fields are meaningless for a health-triggered
            // automation (matchesHealthConditions() doesn't evaluate them) — never sent for one.
            isRevenueOpportunityTrigger
              ? { priorityIn: priorityIn.length > 0 ? priorityIn : undefined, typeIn: typeIn.length > 0 ? typeIn : undefined }
              : undefined,
            actionType,
          );
          setName('');
          setTriggerType('revenue_opportunity.created');
          setActionType('generate_recommendations');
          setPriorityIn([]);
          setTypeIn([]);
          router.refresh();
        } catch {
          setError('Could not create this automation. Please try again.');
        } finally {
          setPending(false);
        }
      }}
    >
      <div className="space-y-3">
        <div className="space-y-1.5">
          <Label htmlFor="automation-name">Name</Label>
          <Input
            id="automation-name"
            type="text"
            placeholder="e.g. Recommend on new opportunity"
            value={name}
            onChange={(e) => setName(e.target.value)}
            required
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="automation-trigger-type">Trigger</Label>
          <Select
            id="automation-trigger-type"
            className="w-full"
            value={triggerType}
            onChange={(e) => setTriggerType(e.target.value as AutomationTriggerType)}
          >
            {TRIGGER_TYPES.map(({ value, label }) => (
              <option key={value} value={value} disabled={actionType === 'internal_notification.create' && value !== 'revenue_opportunity.created'}>
                {label}
              </option>
            ))}
          </Select>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="automation-action-type">Action</Label>
          <Select
            id="automation-action-type"
            className="w-full"
            value={actionType}
            onChange={(e) => setActionType(e.target.value as AutomationActionType)}
          >
            {ACTION_TYPES.map(({ value, label }) => (
              <option key={value} value={value} disabled={value === 'internal_notification.create' && !isRevenueOpportunityTrigger}>
                {label}
              </option>
            ))}
          </Select>
          {actionType === 'internal_notification.create' && (
            <p className="text-xs text-muted-foreground">Adds the opportunity to Important pending actions on the dashboard. One notification per opportunity.</p>
          )}
        </div>
      </div>

      {isRevenueOpportunityTrigger ? (
        <>
          <p className="text-xs text-muted-foreground">Runs when a revenue opportunity is created. Leave a filter empty to match every value.</p>

          <div className="flex flex-wrap gap-6">
            <div className="space-y-1.5">
              <Label id="automation-priority-label">Priority</Label>
              <div role="group" aria-labelledby="automation-priority-label" className="flex flex-wrap gap-x-3 gap-y-1">
                {PRIORITIES.map((priority) => (
                  <label key={priority} className="flex cursor-pointer items-center gap-1.5 text-sm capitalize text-foreground/80 max-md:min-h-11">
                    <Checkbox checked={priorityIn.includes(priority)} onChange={() => setPriorityIn((prev) => toggle(prev, priority))} />
                    {priority}
                  </label>
                ))}
              </div>
            </div>
            <div className="space-y-1.5">
              <Label id="automation-type-label">Opportunity type</Label>
              <div role="group" aria-labelledby="automation-type-label" className="flex flex-wrap gap-x-3 gap-y-1">
                {TYPES.map((type) => (
                  <label key={type} className="flex cursor-pointer items-center gap-1.5 text-sm capitalize text-foreground/80 max-md:min-h-11">
                    <Checkbox checked={typeIn.includes(type)} onChange={() => setTypeIn((prev) => toggle(prev, type))} />
                    {type.replace('_', ' ')}
                  </label>
                ))}
              </div>
            </div>
          </div>
        </>
      ) : (
        <p className="text-xs text-muted-foreground">
          Runs every time a customer&apos;s health score is recalculated. Health filters will come with health-specific actions.
        </p>
      )}

      <Button type="submit" loading={pending}>
        {!pending && <PlusIcon />}
        {pending ? 'Adding…' : 'Add automation'}
      </Button>
      {error && <ErrorText>{error}</ErrorText>}
    </form>
  );
}
