import { useRef } from 'react';
import { Share2 } from 'lucide-react';
import { useToast } from '@/hooks/use-toast';
import { shareLink } from '@/lib/nativeShare';
import { trackingShareUrl } from '@/lib/publicSite';
import { cn } from '@/lib/utils';

/** "NEW YORK, USA" as "New York, USA": title case, but short letter codes stay capitals. */
function placeCase(place: string): string {
  return place
    .trim()
    .split(/(\s+|,)/)
    .map((word) =>
      /^[A-Za-z]{1,3}$/.test(word) && word === word.toUpperCase()
        ? word
        : word.replace(/[A-Za-z]+/g, (w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    )
    .join('');
}

function shareMessage({
  awb,
  url,
  status,
  from,
  to,
}: {
  awb: string;
  url: string;
  status?: string;
  from?: string;
  to?: string;
}): string {
  const lines = ['Bombino Express | Shipment Tracking', `AWB: ${awb}`];
  if (status?.trim()) lines.push(`Status: ${status.trim()}`);
  if (from?.trim()) lines.push(`From: ${placeCase(from)}`);
  if (to?.trim()) lines.push(`To: ${placeCase(to)}`);
  lines.push('', 'Track your shipment live:', url);
  return lines.join('\n');
}

/**
 * Shares the public tracking page for `awb`. `pill` brings its own styling so
 * every screen's AWB row matches; `icon` and `label` take it from the screen.
 */
export function ShareTrackingButton({
  awb,
  status,
  from,
  to,
  variant = 'icon',
  className,
  iconClassName,
  testId = 'button-share-tracking',
}: {
  awb: string;
  status?: string;
  from?: string;
  to?: string;
  variant?: 'icon' | 'label' | 'pill';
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
        title: `Bombino Express shipment ${awb}`,
        text: shareMessage({ awb, url, status, from, to }),
      });
      if (result === 'copied') toast({ title: 'Tracking details copied', description: url });
      else if (result === 'failed') toast({ title: 'Could not share', variant: 'destructive' });
    } finally {
      busy.current = false;
    }
  };

  return (
    <button
      type="button"
      onClick={() => void share()}
      className={cn(
        'inline-flex items-center justify-center gap-1.5',
        variant === 'pill' &&
          'h-7 px-2.5 rounded-full bg-[#14567C]/10 text-[#14567C] text-xs font-semibold hover:bg-[#14567C]/15 transition-colors',
        className
      )}
      aria-label={variant === 'icon' ? 'Share tracking link' : undefined}
      data-testid={testId}
    >
      <Share2 className={cn(variant === 'pill' ? 'w-3.5 h-3.5' : 'w-4 h-4', iconClassName)} aria-hidden />
      {variant === 'label' && 'Share tracking'}
      {variant === 'pill' && 'Share'}
    </button>
  );
}
