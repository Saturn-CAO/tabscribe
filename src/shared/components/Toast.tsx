import { useCallback, useEffect, useRef, useState } from 'react';

/** 短 toast：2 秒自动消失，不抢焦点。 */
export function useToast(duration = 2000): { toast: string | null; showToast: (text: string) => void } {
  const [toast, setToast] = useState<string | null>(null);
  const timerRef = useRef<number | null>(null);

  const showToast = useCallback(
    (text: string) => {
      setToast(text);
      if (timerRef.current) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setToast(null), duration);
    },
    [duration],
  );

  useEffect(() => {
    return () => {
      if (timerRef.current) window.clearTimeout(timerRef.current);
    };
  }, []);

  return { toast, showToast };
}

export function Toast({ text }: { text: string | null }) {
  if (!text) return null;
  return (
    <div className="ts-toast" role="status" aria-live="polite">
      {text}
    </div>
  );
}
