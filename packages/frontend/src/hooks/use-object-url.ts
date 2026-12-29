import { useEffect, useState } from 'react';

/** An address an <img> can show the blob under; null without one. */
export function useObjectUrl(blob: Blob | undefined): string | null {
  const [shown, setShown] = useState<{ blob: Blob; url: string } | null>(null);
  useEffect(() => {
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    setShown({ blob, url });
    return () => URL.revokeObjectURL(url);
  }, [blob]);
  // Never the previous picture while the next one is on its way
  return shown && shown.blob === blob ? shown.url : null;
}
