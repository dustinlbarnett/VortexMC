import { useCallback, useEffect, useRef, useState } from 'react';

interface TruncatedTextProps {
  text: string;
  className?: string;
}

export function TruncatedText({ text, className = '' }: TruncatedTextProps) {
  const textRef = useRef<HTMLDivElement | null>(null);
  const [isTruncated, setIsTruncated] = useState(false);

  const checkTruncation = useCallback(() => {
    const el = textRef.current;
    if (!el) return;
    setIsTruncated(el.scrollWidth > el.clientWidth + 1);
  }, []);

  useEffect(() => {
    checkTruncation();
  }, [text, checkTruncation]);

  return (
    <div className="relative group/tip min-w-0 max-w-full" onMouseEnter={checkTruncation}>
      <div ref={textRef} title={text} className={`truncate ${className}`}>
        {text}
      </div>
      {isTruncated && (
        <div
          role="tooltip"
          className="hidden group-hover/tip:block absolute left-0 bottom-full mb-1.5 z-40 w-72 max-w-[calc(100vw-3rem)] px-2.5 py-1.5 text-xs font-normal leading-snug whitespace-pre-line break-words pointer-events-none bg-slate-900 text-slate-100 dark:bg-slate-800 dark:text-slate-100 border border-slate-700/80 shadow-md"
        >
          {text}
        </div>
      )}
    </div>
  );
}
