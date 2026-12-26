import { useEffect, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { User } from 'lucide-react';
import { userAvatarsApi } from '@/api/user-avatars.api';

interface UserAvatarProps {
  /** Null or undefined for an entry without an account. */
  userId: number | null | undefined;
  /** The user's `avatarVersion`: null or undefined without a picture. */
  version: number | null | undefined;
  /** Edge length in pixels. */
  size: number;
  /** Stands in its place without a picture and while it loads; it should be of the same size. */
  fallback?: ReactNode;
  /** The user's name, unless it is written next to the picture. */
  alt?: string;
}

/** The profile picture of a web interface user: round, cut to its middle. */
export function UserAvatar({ userId, version, size, fallback = <DefaultAvatar size={size} />, alt = '' }: UserAvatarProps) {
  // The version changes with the picture, so what was fetched for one never needs asking again.
  const { data: blob } = useQuery({
    queryKey: ['user-avatar', userId, version],
    queryFn: () => userAvatarsApi.image(userId!, version!),
    enabled: userId != null && version != null,
    staleTime: Infinity,
    gcTime: 30 * 60 * 1000,
  });
  const [picture, setPicture] = useState<{ blob: Blob; url: string } | null>(null);

  useEffect(() => {
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    setPicture({ blob, url });
    return () => URL.revokeObjectURL(url);
  }, [blob]);

  // Never the previous picture while the next one is on its way
  if (!blob || picture?.blob !== blob) return fallback;
  return (
    <img
      src={picture.url}
      alt={alt}
      style={{ width: size, height: size }}
      className="shrink-0 rounded-full object-cover"
      onError={() => setPicture(null)}
    />
  );
}

function DefaultAvatar({ size }: { size: number }) {
  return (
    <span style={{ width: size, height: size }} className="flex shrink-0 items-center justify-center rounded-full bg-primary/20">
      <User size={size / 2} className="text-primary" />
    </span>
  );
}
