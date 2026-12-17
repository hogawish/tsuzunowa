import { useEffect, useState, type ReactNode } from 'react';
import { useInView } from 'react-intersection-observer';

type Preview = { source: string; url: string | null };

export const MermaidBlock = ({
  source,
  children,
}: {
  source: string;
  children: ReactNode;
}) => {
  const [showCode, setShowCode] = useState(false);
  const [preview, setPreview] = useState<Preview>();
  const { ref, inView } = useInView({ triggerOnce: true, fallbackInView: true });

  useEffect(() => {
    if (!inView || showCode || !source.trim()) return;
    setPreview(undefined);

    let worker: Worker | undefined;
    let stopAfter: number | undefined;
    let imageUrl: string | undefined;
    const finish = (svg?: string) => {
      window.clearTimeout(stopAfter);
      worker?.terminate();
      if (svg) {
        imageUrl = URL.createObjectURL(
          new Blob([svg], { type: 'image/svg+xml' })
        );
      }
      setPreview({ source, url: imageUrl ?? null });
    };
    const startAfter = window.setTimeout(() => {
      try {
        worker = new Worker(new URL('./mermaid.worker.ts', import.meta.url), {
          type: 'module',
        });
        worker.onmessage = ({ data }: MessageEvent<string | null>) =>
          finish(data ?? undefined);
        worker.onerror = () => finish();
        stopAfter = window.setTimeout(() => finish(), 5000);
        worker.postMessage(source);
      } catch {
        finish();
      }
    }, 180);

    return () => {
      window.clearTimeout(startAfter);
      window.clearTimeout(stopAfter);
      worker?.terminate();
      if (imageUrl) URL.revokeObjectURL(imageUrl);
    };
  }, [source, showCode, inView]);

  const current = preview?.source === source ? preview : undefined;
  const showPreview = !showCode && !!source.trim();

  return (
    <div ref={ref}>
      <div className="my-2 flex items-center gap-2" contentEditable={false}>
        <button
          type="button"
          className="rounded-sm px-2 py-1 text-xs hover:bg-background focus-visible:outline"
          onClick={() => {
            setPreview(undefined);
            setShowCode(!showCode);
          }}
        >
          {showCode ? 'Show diagram' : 'Show code'}
        </button>
        {showPreview && current?.url === null && (
          <span className="text-xs text-muted-foreground" role="status">
            Could not render the Mermaid diagram.
          </span>
        )}
      </div>
      {showPreview && current?.url && (
        <img
          src={current.url}
          alt="Mermaid diagram"
          className="max-h-[70vh] max-w-full bg-white object-contain"
          contentEditable={false}
        />
      )}
      {showPreview && !current && (
        <div
          className="min-h-12 px-2 py-3 text-xs text-muted-foreground"
          contentEditable={false}
        >
          Rendering diagram…
        </div>
      )}
      <div hidden={showPreview && current?.url !== null}>{children}</div>
    </div>
  );
};
