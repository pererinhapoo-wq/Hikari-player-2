import { useEffect, useState } from 'react';

export function HikariPurpleReveal() {
  const [isVisible, setIsVisible] = useState(true);

  useEffect(() => {
    if (
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    ) {
      setIsVisible(false);
    }
  }, []);

  if (!isVisible) {
    return null;
  }

  return (
    <div
      className="hikari-reveal-overlay pointer-events-none fixed inset-0 z-50 flex items-center justify-center"
      aria-hidden="true"
      onAnimationEnd={(event) => {
        if (event.target === event.currentTarget) {
          setIsVisible(false);
        }
      }}
    >
      <div className="hikari-reveal-aura" />

      <div className="hikari-reveal-emblem relative overflow-hidden rounded-2xl border border-violet-300/30 bg-black w-20 h-20 sm:w-24 sm:h-24 shadow-[0_0_36px_-4px_rgba(139,92,246,0.42),inset_0_1px_0_rgba(255,255,255,0.22)]">
        <img
          src="/icon-192.png"
          alt=""
          width={96}
          height={96}
          decoding="async"
          fetchPriority="low"
          draggable={false}
          className="h-full w-full object-contain select-none"
        />
        <div className="pointer-events-none absolute inset-0 rounded-2xl bg-gradient-to-br from-violet-200/18 via-transparent to-fuchsia-400/14" />
        <div className="hikari-reveal-sheen pointer-events-none absolute inset-0" />
      </div>
    </div>
  );
}
