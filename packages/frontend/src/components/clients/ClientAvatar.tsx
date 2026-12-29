import { useQuery } from '@tanstack/react-query';
import { useAvatars } from '@/hooks/use-avatars';
import { useObjectUrl } from '@/hooks/use-object-url';
import { limitImageFetch } from '@/lib/concurrency-limiter';
import { avatarsApi } from '@/api/avatars.api';
import { useServerStore } from '@/stores/server.store';

/** A client's TeamSpeak avatar, or the first letter of the name in its place. */
export function ClientAvatar({ uid, name, size = 24, alt = '' }: { uid: string; name: string; size?: number; alt?: string }) {
  const { selectedConfigId: c, selectedSid: s } = useServerStore();
  const avatar = useAvatars()?.get(uid);
  const { data: blob } = useQuery({
    queryKey: ['avatar-image', c, s, avatar?.hash, avatar?.modified],
    queryFn: () => limitImageFetch(() => avatarsApi.image(c!, s!, avatar!)),
    enabled: !!avatar,
    staleTime: Infinity,
    gcTime: 30 * 60 * 1000,
    // One retry: the server's few transfer slots are shared with every other transfer
    retry: 1,
    retryDelay: 800,
  });
  const url = useObjectUrl(blob);
  const box = { width: size, height: size };
  // max-w-none: the default max-width of an <img> would let a narrow table column forget the picture's width
  if (url) return <img src={url} alt={alt} style={box} className="max-w-none shrink-0 rounded-full object-cover" />;
  return (
    <span aria-hidden style={{ ...box, fontSize: size * 0.42 }} className="flex shrink-0 items-center justify-center rounded-full bg-primary/10 font-mono-data text-primary-text">
      {name[0]?.toUpperCase() || '?'}
    </span>
  );
}
