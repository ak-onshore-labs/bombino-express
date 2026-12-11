import { useRef } from 'react';
import { Share2 } from 'lucide-react';
import { useToast } from '@/hooks/use-toast';
import { shareLink } from '@/lib/nativeShare';
import { trackingShareUrl } from '@/lib/publicSite';
import { cn } from '@/lib/utils';

/** Shares the public tracking page for `awb`. Styling comes from the screen it sits on. */
export function ShareTrackingButton({
  awb,
  variant = 'icon',
  className,
  iconClassName,
  testId = 'button-share-tracking',
}: {
  awb: string;
  variant?: 'icon' | 'label';
  className?: string;
  iconClassName?: string;
  testId?: string;
}) {
  const { toast } = useToast();
  const busy = useRef(false);

  const share = async (): Promise<void> => {
    if (busy.current) return;
    busy.current = true;
    const url = trackingShareUrl(awb);
    try {
      const result = await shareLink({
        title: 'Bombino Express tracking',
        text: `Track Bombino Express shipment ${awb}`,
        url,
      });
      if (result === 'copied') toast({ title: 'Link copied', description: url });
      else if (result === 'failed') toast({ title: 'Could not share', variant: 'destructive' });
    } finally {
      busy.current = false;
    }
  };

  return (
    <button
      type="button"
      onClick={() => void share()}
      className={cn('inline-flex items-center justify-center gap-1.5', className)}
      aria-label={variant === 'icon' ? 'Share tracking link' : undefined}
      data-testid={testId}
    >
      <Share2 className={cn('w-4 h-4', iconClassName)} aria-hidden />
      {variant === 'label' && 'Share tracking'}
    </button>
  );
}
